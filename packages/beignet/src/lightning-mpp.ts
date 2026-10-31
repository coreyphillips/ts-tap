import * as native from 'beignet/lightning';
import { encoding, lightning } from 'ts-tap';

const digest = (data: Buffer): string => encoding.sha256(data).toString('hex');
type BlindedRoute = NonNullable<
	ReturnType<native.node.LightningNode['queryAuxiliaryBlindedRoute']>
>;
export interface CompulsoryAssetMppPlan {
	blinded: BlindedRoute;
	path: string;
	binding: string;
	assignments: Record<string, string>;
	failedPaths: string[];
}

/** Bind distinct advertised paths to the native persist-before-send circuit journal. */
export function planCompulsoryAssetMpp(params: {
	node: native.node.LightningNode;
	quotes: lightning.QuoteBook;
	channelId: Buffer;
	paymentHash: Buffer;
	invoice: string;
	paths: readonly native.onion.IBlindedPaymentPath[];
	total: bigint;
	amount: bigint;
	fee: bigint;
	finalCltv: number;
}): CompulsoryAssetMppPlan {
	const { node, paymentHash, paths, total, amount } = params;
	const binding = digest(
		Buffer.from(
			native.offer.encodeBolt12Invoice(
				native.offer.decodeBolt12Invoice(params.invoice)
			)
		)
	);
	const payment = node.getPayment(paymentHash);
	const view = node.getOutgoingHtlcs(paymentHash);
	if (view.preimage || payment?.status === native.node.PaymentStatus.COMPLETED)
		throw new Error('BOLT 12 asset invoice is already paid');
	if (
		payment?.metadata?._assetBlindedInvoice &&
		payment.metadata._assetBlindedInvoice !== binding
	)
		throw new Error('BOLT 12 asset invoice changed during payment');
	const assignments: Record<string, string> = {};
	const saved: unknown = JSON.parse(
		payment?.metadata?._assetBlindedPaths ?? '{}'
	);
	const amounts: unknown = JSON.parse(
		payment?.metadata?._auxiliaryPartAmounts ?? '{}'
	);
	if (
		!saved ||
		typeof saved !== 'object' ||
		Array.isArray(saved) ||
		!amounts ||
		typeof amounts !== 'object' ||
		Array.isArray(amounts)
	)
		throw new Error('Invalid BOLT 12 asset path journal');
	const entries = Object.entries(saved);
	if (entries.length > 483)
		throw new Error('BOLT 12 asset path journal exceeds its bound');
	const circuits = new Map(
		view.htlcs.map((part) => [
			`${part.channelId.toString('hex')}:offered-${part.htlcId}`,
			part
		])
	);
	const reservations = params.quotes
		.list()
		.flatMap((quote) => quote.reservations)
		.filter((part) => part.paymentHash === paymentHash.toString('hex'));
	const failedRaw: unknown = JSON.parse(
		payment?.metadata?._assetBlindedFailedPaths ?? '[]'
	);
	if (
		!Array.isArray(failedRaw) ||
		failedRaw.length > 64 ||
		failedRaw.some(
			(path) => typeof path !== 'string' || !/^[0-9a-f]{64}$/.test(path)
		)
	)
		throw new Error('Invalid BOLT 12 failed path journal');
	const failed = new Set<string>(failedRaw);
	const used = new Set<string>();
	let outstanding = 0n;
	for (const [key, path] of entries) {
		const match = /^([0-9a-f]{64}):offered-(0|[1-9][0-9]*)$/.exec(key);
		if (!match || typeof path !== 'string' || !/^[0-9a-f]{64}$/.test(path))
			throw new Error('Invalid BOLT 12 asset path assignment');
		const part = circuits.get(key);
		if (part?.terminal && part.state === 'failed') {
			failed.add(path);
			continue;
		}
		if (!part) {
			const records = reservations.filter(
				(record) => record.circuit === `${match[1]}:OFFERED:${match[2]}`
			);
			if (
				records.length &&
				records.every((record) => record.state === 'failed')
			) {
				failed.add(path);
				continue;
			}
			if (!records.some((record) => record.state === 'reserved')) {
				const channel = node.getRawChannel(Buffer.from(match[1], 'hex'));
				if (
					channel?.getState() === native.channel.ChannelState.NORMAL &&
					channel.getFullState().localHtlcCounter <= BigInt(match[2])
				)
					continue;
				throw new Error('BOLT 12 asset path circuit evidence is unavailable');
			}
		}
		const logical = (amounts as Record<string, unknown>)[key];
		if (
			typeof logical !== 'string' ||
			!/^[1-9][0-9]*$/.test(logical) ||
			BigInt(logical) > 0xffffffffffffffffn ||
			used.has(path)
		)
			throw new Error('Invalid or reused BOLT 12 asset path circuit');
		assignments[key] = path;
		used.add(path);
		outstanding += BigInt(logical);
	}
	for (const [key, part] of circuits)
		if (!(part.terminal && part.state === 'failed') && !assignments[key])
			throw new Error('A live BOLT 12 asset shard has no durable path binding');
	if (amount <= 0n || outstanding + amount > total)
		throw new Error('BOLT 12 asset shards exceed the signed invoice amount');
	const unique = new Map(
		paths.map((path) => [
			digest(native.onion.encodeBlindedPath(path.path)),
			path
		])
	);
	if (unique.size < 2 || paths.length > 64)
		throw new Error(
			'Compulsory BOLT 12 MPP requires distinct advertised blinded paths'
		);
	for (const path of [...used, ...failed])
		if (!unique.has(path))
			throw new Error(
				'Persisted BOLT 12 path is absent from the signed invoice'
			);
	const available = [...unique].filter(
		([id]) => !used.has(id) && !failed.has(id)
	);
	const remaining = total - outstanding - amount;
	let probes = 0;
	const query = (
		path: native.onion.IBlindedPaymentPath,
		value: bigint
	): BlindedRoute | null => {
		if (++probes > 4096)
			throw new Error('Compulsory BOLT 12 route search exceeds its bound');
		return node.queryAuxiliaryBlindedRoute(
			params.channelId,
			[path],
			value,
			params.fee,
			paymentHash,
			params.finalCltv
		);
	};
	const capacities = new Map<string, bigint>();
	for (const [id, path] of available) {
		const blinded = query(path, amount);
		if (!blinded) continue;
		if (!remaining) {
			if (!used.size) continue;
			return {
				blinded,
				path: id,
				binding,
				assignments,
				failedPaths: [...failed]
			};
		}
		let ranges: Array<[bigint, bigint]> = [[0n, 0n]];
		for (const [otherId, other] of available) {
			if (otherId === id) continue;
			const minimum =
				other.payInfo.htlcMinimumMsat > 0n ? other.payInfo.htlcMinimumMsat : 1n;
			let maximum =
				other.payInfo.htlcMaximumMsat < remaining
					? other.payInfo.htlcMaximumMsat
					: remaining;
			if (minimum > maximum) continue;
			const cached = capacities.get(otherId);
			if (cached !== undefined) maximum = cached;
			else if (!query(other, minimum)) {
				capacities.set(otherId, 0n);
				continue;
			} else if (!query(other, maximum)) {
				let lower = minimum,
					upper = maximum;
				while (lower < upper) {
					const middle = (lower + upper + 1n) / 2n;
					if (query(other, middle)) lower = middle;
					else upper = middle - 1n;
				}
				maximum = lower;
			}
			capacities.set(otherId, maximum);
			if (maximum < minimum) continue;
			const expanded = [
				...ranges,
				...ranges.map(([low, high]): [bigint, bigint] => [
					low + minimum,
					high + maximum
				])
			]
				.filter(([low]) => low <= remaining)
				.sort((left, right) =>
					left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
				);
			ranges = [];
			for (const [low, high] of expanded) {
				const end = high > remaining ? remaining : high;
				const previous = ranges[ranges.length - 1];
				if (previous && low <= previous[1] + 1n) {
					if (end > previous[1]) previous[1] = end;
				} else ranges.push([low, end]);
			}
			if (ranges.some(([low, high]) => low <= remaining && remaining <= high))
				return {
					blinded,
					path: id,
					binding,
					assignments,
					failedPaths: [...failed]
				};
			if (ranges.length > 4096)
				throw new Error(
					'Compulsory BOLT 12 path capacity search exceeds its bound'
				);
		}
	}
	throw new Error(
		'Insufficient distinct blinded path capacity for compulsory BOLT 12 MPP'
	);
}
