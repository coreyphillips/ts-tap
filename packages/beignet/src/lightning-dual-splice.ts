import {
	asset,
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden
} from 'ts-tap';
import {
	scripts,
	type AssetOpenPair,
	type IAssetOpenFunding,
	type IAssetOpenPlan
} from './lightning-engine';
import type {
	AssetLightningWallet,
	AssetLightningStartOptions
} from './lightning-service';
import {
	bytes,
	encodeFundingEvidence,
	encodeSpliceFundingEvidence,
	hex,
	normalized,
	ownedScript,
	pack,
	point,
	unbytes,
	unhex,
	unpack,
	type FundingEvidence,
	type Side
} from './lightning-dual-funding-data';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import { spliceOwnKey } from './lightning-dual-splice-store';
import {
	retainSplice,
	spliceEvidence,
	checkCurrent,
	localSplice,
	spliceContext,
	spliceKey,
	spliceOwner,
	type LocalSplice,
	type SpliceProposal,
	type WalletSpliceContext
} from './lightning-dual-splice-proposal';
export {
	abandonWalletSplice,
	proposeWalletSplice,
	type SelectWalletSplice,
	type WalletSpliceContext
} from './lightning-dual-splice-proposal';

export interface WalletSpliceBitcoin {
	maxAcceptedHtlcs?: AssetOpenPair<number>;
	fundingKeys: AssetOpenPair<Buffer>;
	lockTime: number;
	minimumDepth: number;
}
export interface WalletSplicePlan extends IAssetOpenPlan {
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetOpenFunding & { layoutDigest: Buffer }>;
}
const serialOrder = (
	a: { serialId: bigint },
	b: { serialId: bigint }
): number => (a.serialId < b.serialId ? -1 : a.serialId > b.serialId ? 1 : 0);
/** One holder's commitment record limit, as the engine reads it. */
export interface RecordLimit {
	type: bigint;
	maxBytes: number;
}
/**
 * Each holder's commitment record limits: the HTLC signatures record at
 * its largest, `maximums` HTLCs of `width` issuances each. The splice and
 * the conversion (#2151 T2b) declare the same rule, so both call this.
 */
export const htlcRecordLimits = (
	maximums: readonly number[],
	width: number
): readonly [RecordLimit[], RecordLimit[]] => {
	const maximumRecord = tapchannelmsg.encodeHtlcPartialSigs(
		Array.from({ length: maximums[0] + maximums[1] }, () =>
			Array.from({ length: width }, () => ({
				assetId: Buffer.alloc(32),
				signature: Buffer.alloc(64),
				sigHashType: 0x83
			}))
		)
	).length;
	const record = (): RecordLimit[] => [
		{ type: tapchannelmsg.ChannelRecordType.HtlcSigs, maxBytes: maximumRecord }
	];
	return [record(), record()] as const;
};
function integer(s: string, signed = false): bigint {
	if (
		typeof s !== 'string' ||
		!(signed ? /^(0|-?[1-9][0-9]{0,19})$/ : /^(0|[1-9][0-9]{0,19})$/).test(s)
	)
		throw Error('Invalid splice integer');
	return BigInt(s);
}
function checkedPair(
	ctx: WalletSpliceContext,
	raws: AssetOpenPair<Buffer>,
	local: LocalSplice
): AssetOpenPair<SpliceProposal> {
	if (
		raws.length !== 2 ||
		!pack(local.proposal).equals(
			raws[local.proposal.owner === 'initiator' ? 0 : 1]
		)
	)
		throw Error(
			'Splice proposals disagree with locally approved inputs, movements or recipients'
		);
	const parse = (raw: Buffer, owner: Side): SpliceProposal => {
		const p = unpack<SpliceProposal>(raw);
		if (
			p.version !== 1 ||
			p.owner !== owner ||
			p.channelId !== ctx.channelId ||
			p.oldOutpoint !== point(ctx.oldOutpoint) ||
			p.attempt !== hex(ctx.attempt) ||
			p.priorDigest !== (ctx.priorDigest && hex(ctx.priorDigest)) ||
			p.stateNumber !== (ctx.priorDigest && String(ctx.stateNumber)) ||
			!Array.isArray(p.deltas) ||
			p.deltas.length > 6 ||
			!Array.isArray(p.inputs) ||
			p.inputs.length > 251 ||
			!Array.isArray(p.outputs) ||
			p.outputs.length > 251
		)
			throw Error('Unexpected splice proposal');
		unhex(p.jointKey, 32);
		integer(p.relativeSatoshis, true);
		integer(p.maximumFeeSats);
		for (const d of p.deltas) {
			unhex(d.id, 32);
			integer(d.delta, true);
		}
		if (new Set(p.deltas.map((d) => d.id)).size !== p.deltas.length)
			throw Error('Duplicate splice issuance');
		return p;
	};
	return [parse(raws[0], 'initiator'), parse(raws[1], 'acceptor')];
}

async function spliceRequest(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceContext,
	raws: AssetOpenPair<Buffer>,
	bitcoin: WalletSpliceBitcoin,
	digest: Buffer
) {
	const ctx = spliceContext(source);
	checkCurrent(store, ctx);
	const local = localSplice(store, ctx);
	if (!local) throw Error('Missing local splice proposal');
	const pair = checkedPair(ctx, raws, local);
	if (
		!Buffer.isBuffer(digest) ||
		digest.length !== 32 ||
		!Number.isSafeInteger(bitcoin.minimumDepth) ||
		bitcoin.minimumDepth < 1 ||
		bitcoin.minimumDepth > 6 ||
		!Number.isSafeInteger(bitcoin.lockTime) ||
		bitcoin.lockTime < 0 ||
		bitcoin.lockTime > 0xffffffff ||
		bitcoin.fundingKeys.length !== 2 ||
		!bitcoin.fundingKeys.every(
			(key) => Buffer.isBuffer(key) && key.length === 33
		)
	)
		throw Error('Invalid negotiated Bitcoin splice terms');
	const termsDigest = Buffer.from(digest);
	const keys = bitcoin.fundingKeys.map((k) => Buffer.from(k));
	if (keys[0].subarray(1).equals(keys[1].subarray(1)))
		throw Error('Duplicate candidate Bitcoin funding keys');
	const fundingKey = normalized(
		scripts().createTaprootFundingScript(
			keys[0],
			keys[1],
			undefined,
			Buffer.alloc(32)
		).internalKey
	);
	const { minimumDepth, lockTime } = bitcoin;
	const origin = await loadWalletSpliceParent(wallet, store, ctx);
	const old = origin.parent;
	const owner = spliceOwner(ctx, origin.localOwner);
	if (
		local.proposal.owner !== owner ||
		hex(ownedScript(local.joint).subarray(1)) !== local.proposal.jointKey ||
		!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(local.joint)))
	)
		throw Error('Splice proposal does not belong to the original device');
	if (owner !== origin.localOwner) {
		[old.initiatorKey, old.acceptorKey] = [old.acceptorKey, old.initiatorKey];
		old.balances = old.balances.map((b) => ({
			...b,
			initiator: b.acceptor,
			acceptor: b.initiator
		}));
	}
	const previous = proof.fileLastProof(old.histories[0]).anchorTx;
	const inputs: lightning.DualFundingInput[] = [
		{
			owner: 'initiator',
			serialId: 0n,
			prevTx: previous,
			outputIndex: old.oldOutpoint.index,
			sequence: 0xfffffffd
		}
	];
	const capacity = pair.reduce(
		(n, p) => n + integer(p.relativeSatoshis, true),
		previous.txOut[old.oldOutpoint.index].value
	);
	const outputs: lightning.DualFundingOutput[] = [
		{ role: 'funding', internalKey: fundingKey, serialId: 2n, value: capacity }
	];
	const rows = new Map(old.balances.map((b) => [hex(b.assetId), b]));
	for (const p of pair) {
		let fee = -integer(p.relativeSatoshis, true);
		for (const d of p.deltas) {
			const b = rows.get(d.id) ?? {
				assetId: unhex(d.id, 32),
				initiator: 0n,
				acceptor: 0n,
				encumbered: 0n,
				initiatorDelta: 0n,
				acceptorDelta: 0n
			};
			b[p.owner === 'initiator' ? 'initiatorDelta' : 'acceptorDelta'] = integer(
				d.delta,
				true
			);
			rows.set(d.id, b);
		}
		for (const i of p.inputs) {
			if (!Array.isArray(i.assets) || i.assets.length > 3)
				throw Error('Invalid splice input proof count');
			const prevTx = proof.decodeTx(unbytes(i.prevTx));
			const prev = prevTx.txOut[i.vout];
			if (!prev || !Number.isSafeInteger(i.vout))
				throw Error('Unknown proposed splice input');
			fee += prev.value;
			inputs.push({
				owner: p.owner,
				serialId: integer(i.serial),
				prevTx,
				outputIndex: i.vout,
				sequence: 0xfffffffd,
				bip86InternalKey: (i.bip86 && unhex(i.bip86, 33)) || undefined,
				assets: i.assets.map((a) => ({
					ownership: proof.decodeProof(unbytes(a.proof)),
					provenance: proof.decodeFile(unbytes(a.history))
				}))
			});
		}
		for (const o of p.outputs) {
			const common = {
				owner: p.owner,
				serialId: integer(o.serial),
				value: integer(o.sats)
			};
			fee -= common.value;
			switch (o.role) {
				case 'bitcoin':
					outputs.push({
						...common,
						role: 'bitcoin',
						script: unhex(o.script),
						bip86InternalKey: (o.key && unhex(o.key, 33)) || undefined
					});
					break;
				case 'asset-change':
					outputs.push({
						...common,
						role: 'asset-change',
						internalKey: unhex(o.key, 33),
						scriptKey: unhex(o.script, 33)
					});
					break;
				case 'withdrawal':
					if (
						!Array.isArray(o.amounts) ||
						!o.amounts.length ||
						o.amounts.length > 3
					)
						throw Error('Invalid splice withdrawals');
					outputs.push({
						...common,
						role: 'withdrawal',
						internalKey: unhex(o.key, 33),
						scriptKey: unhex(o.script, 33),
						amounts: o.amounts.map((a) => ({
							assetId: unhex(a.id, 32),
							amount: integer(a.amount)
						}))
					});
					break;
				default:
					throw Error('Unknown splice output');
			}
		}
		if (fee < 0n || fee > integer(p.maximumFeeSats))
			throw Error('Splice exceeds the approved participant fee budget');
	}
	old.balances = [...rows.values()];
	const balances = old.balances
		.filter(
			(b) =>
				b.initiator +
					b.initiatorDelta +
					b.acceptor +
					b.acceptorDelta +
					b.encumbered >
				0n
		)
		.map((b) => ({
			assetId: b.assetId,
			initiator: b.initiator + b.initiatorDelta,
			acceptor: b.acceptor + b.acceptorDelta
		}));
	const req: lightning.DualFundingRequest = {
		chainParamsHrp: 'taprt',
		attemptId: ctx.attempt,
		termsDigest,
		version: 2,
		lockTime,
		stxo: true,
		spender: true,
		initiatorKey: unhex(pair[0].jointKey, 32),
		acceptorKey: unhex(pair[1].jointKey, 32),
		groupKey: origin.groupKey,
		balances,
		inputs: inputs.sort(serialOrder),
		outputs: outputs.sort(serialOrder),
		splice: old
	};
	checkCurrent(store, ctx);
	return { ctx, local, pair, req, origin, minimumDepth };
}

export async function describeWalletSplice(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	raws: AssetOpenPair<Buffer>,
	bitcoin: WalletSpliceBitcoin
) {
	const maximums = [...(bitcoin.maxAcceptedHtlcs ?? [483, 483])];
	if (
		maximums.length !== 2 ||
		maximums.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 483)
	)
		throw Error('Invalid negotiated maximum HTLC counts');
	const { req, pair, origin, local } = await spliceRequest(
		wallet,
		store,
		ctx,
		raws,
		bitcoin,
		Buffer.alloc(32)
	);
	const issuances = req
		.splice!.balances.filter(
			(b) => b.initiator + b.acceptor + b.encumbered > 0n
		)
		.map((b) => ({
			assetId: hex(b.assetId),
			funding: b.initiator + b.acceptor + b.encumbered,
			initiator: b.initiator,
			acceptor: b.acceptor
		}));
	const movements = req.splice!.balances.flatMap((b) =>
		(['initiator', 'acceptor'] as const).map((owner) => {
			const inputs = req.inputs
				.filter((i) => i.owner === owner)
				.flatMap((i) => i.assets ?? [])
				.reduce(
					(total, a) =>
						total +
						(asset.assetId(a.ownership.asset).equals(b.assetId)
							? a.ownership.asset.amount
							: 0n),
					0n
				);
			const withdrawals = req.outputs
				.filter((o) => o.role === 'withdrawal' && o.owner === owner)
				.reduce(
					(total, o) =>
						total +
						(o.role === 'withdrawal'
							? o.amounts
									.filter((a) => a.assetId.equals(b.assetId))
									.reduce((sum, a) => sum + a.amount, 0n)
							: 0n),
					0n
				);
			const delta = owner === 'initiator' ? b.initiatorDelta : b.acceptorDelta;
			return {
				assetId: hex(b.assetId),
				owner,
				inputs,
				change: inputs - withdrawals - delta,
				withdrawals,
				delta
			};
		})
	);
	const width = Math.max(issuances.length, req.balances.length);
	return {
		inputs: req.inputs.map((i) => ({
			serialId: i.serialId,
			txid: proof.txid(i.prevTx),
			vout: i.outputIndex,
			sequence: i.sequence,
			isShared: i.serialId === 0n,
			prevTx: i.serialId === 0n ? undefined : proof.encodeTx(i.prevTx, false)
		})),
		outputs: req.outputs.map((o) => {
			const fields =
				o.role === 'funding'
					? [hex(o.internalKey)]
					: o.role === 'bitcoin'
						? [hex(o.script), o.bip86InternalKey && hex(o.bip86InternalKey)]
						: [
								hex(o.internalKey),
								hex(o.scriptKey),
								...(o.role === 'withdrawal'
									? o.amounts.map((a) => [hex(a.assetId), String(a.amount)])
									: [])
							];
			return {
				serialId: o.serialId,
				kind:
					o.role === 'funding' || o.role === 'withdrawal'
						? o.role
						: ('change' as const),
				valueSats: o.value,
				descriptorHash: encoding.taggedHash(
					'TaprootAssets/Splice/Output/v1',
					pack([o.role, ...fields])
				)
			};
		}),
		parentBalances: {
			issuances,
			htlcs:
				origin.secured?.ledger.htlcs.map((h) => ({
					...h,
					id: BigInt(h.id),
					amountMsat: BigInt(h.amountMsat),
					offeredBy:
						h.offeredBy === 'local'
							? local.proposal.owner
							: local.proposal.owner === 'initiator'
								? ('acceptor' as const)
								: ('initiator' as const),
					allocations: h.allocations.map((a) => ({
						assetId: a.assetId,
						units: BigInt(a.units)
					}))
				})) ?? []
		},
		movements,
		commitmentRecordLimits: htlcRecordLimits(maximums, width),
		feeBudgets: pair.map((p) => BigInt(p.maximumFeeSats)),
		relativeSatoshis: pair.map((p) => BigInt(p.relativeSatoshis))
	};
}

export async function prepareWalletSplice(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	options: AssetLightningStartOptions,
	source: WalletSpliceContext,
	raws: AssetOpenPair<Buffer>,
	bitcoin: WalletSpliceBitcoin,
	digest: Buffer
): Promise<WalletSplicePlan> {
	const { ctx, local, pair, req, origin, minimumDepth } = await spliceRequest(
		wallet,
		store,
		source,
		raws,
		bitcoin,
		digest
	);
	const plan = await lightning.prepareDualFunding(req, {
		context: wallet.freighter.verifierContext(),
		fetchProvenance: options.fetchProvenance,
		resolveGroupProof: options.groupProofResolver
			? async (k) => proof.decodeFile(await options.groupProofResolver!(hex(k)))
			: undefined,
		isAnchorUnspent: wallet.chain.isAnchorUnspent.bind(wallet.chain)
	});
	const prefix = spliceKey(ctx.attempt),
		id = hex(ctx.attempt);
	const parent = origin.parent;
	const oldLocked = (assetId: Buffer): bigint =>
		parent.balances.find((b) => b.assetId.equals(assetId))?.encumbered ?? 0n;
	retainSplice(
		store,
		prefix + 'inventory',
		pack({
			groupKey: req.groupKey && hex(req.groupKey),
			keys: [hex(req.initiatorKey), hex(req.acceptorKey)],
			balances: req.balances.map((b) => ({
				assetId: hex(b.assetId),
				initiator: String(b.initiator),
				acceptor: String(b.acceptor),
				...(ctx.priorDigest && { encumbered: String(oldLocked(b.assetId)) })
			}))
		})
	);
	const oldScript = tapchannel.jointFundingScript(
		parent.initiatorKey,
		parent.acceptorKey
	).scriptKey;
	const owner = local.proposal.owner;
	const parentLocation = point(parent.oldOutpoint);
	const fundingIndex = req.outputs.findIndex((o) => o.role === 'funding');
	const confirmed = proof.fileLastProof(parent.histories[0]);
	checkCurrent(store, ctx);
	retainSplice(
		store,
		prefix + 'binding',
		pack({
			pair,
			engineLayout: hex(req.termsDigest),
			walletLayout: hex(plan.layoutDigest),
			minimumDepth
		})
	);
	const signable = async (): Promise<void> => {
		checkCurrent(store, ctx);
		await wallet.chain.verifyHeader(
			confirmed.blockHeader,
			confirmed.blockHeight
		);
		if (
			(await wallet.chain.currentHeight()) - confirmed.blockHeight + 1 <
			origin.minimumDepth
		)
			throw Error('Original splice input is below its confirmed opening depth');
		for (const input of req.inputs.filter(
			(i) => i.serialId === 0n || i.owner === owner
		)) {
			const outpoint = {
				hash: proof.txid(input.prevTx),
				index: input.outputIndex
			};
			if (
				!(await wallet.chain.isAnchorUnspent(
					outpoint,
					input.prevTx.txOut[input.outputIndex].pkScript
				))
			)
				throw Error('Approved splice funding input was spent');
		}
		const inventory = local.selected.length
			? await wallet.stores.assets.listAssets()
			: [];
		for (const r of local.selected) {
			const live = inventory.find(
				(record) =>
					record.assetId === r.assetId &&
					record.scriptKey === r.scriptKey &&
					record.anchorOutPoint === r.anchorOutPoint
			);
			if (
				!live ||
				live.spent ||
				live.spentExternally ||
				live.watchOnly ||
				live.asset !== r.asset ||
				live.reservedBy !== prefix
			)
				throw Error('Reserved splice input is no longer available');
		}
		checkCurrent(store, ctx);
	};
	const once = async (
		field: string,
		action: () => Promise<Buffer>
	): Promise<Buffer> =>
		wallet.lock('wallet', async () => {
			await signable();
			// A parent may have only one partially signed transfer. The original evidence is retained separately.
			retainSplice(
				store,
				'splice-parent/' + ctx.channelId + '/' + parentLocation,
				ctx.attempt
			);
			const raw = spliceEvidence(store, prefix + field);
			if (raw !== undefined) return unbytes(raw);
			const result = await action();
			await signable();
			retainSplice(store, prefix + field, result);
			return result;
		});
	const sign = async (input: lightning.DualFundingSpend): Promise<Buffer> => {
		if (input.owner !== owner)
			throw Error('Requested signing input belongs to the other participant');
		if (point(input.outpoint) === parentLocation) {
			if (
				!oldScript.equals(input.scriptKey) ||
				!parent.balances.some(
					(b) =>
						b.assetId.equals(input.assetId) &&
						b.initiator + b.acceptor + b.encumbered > 0n
				)
			)
				throw Error('Unexpected old joint signing input');
			return wallet.keys.signVirtualTx({
				key: tapgarden.keyFromRecord(origin.localJointKey),
				sigHash: input.sigHash
			});
		}
		const record = local.selected.find(
			(r) =>
				r.anchorOutPoint === point(input.outpoint) &&
				r.assetId === hex(input.assetId) &&
				r.scriptKey === hex(input.scriptKey)
		);
		if (!record?.scriptKeyDescriptor)
			throw Error('Requested splice input was not locally approved');
		return wallet.keys.signVirtualTx({
			key: tapgarden.keyFromRecord(record.scriptKeyDescriptor),
			sigHash: input.sigHash,
			tapscriptRoot: record.scriptKeyTweak
				? unhex(record.scriptKeyTweak)
				: undefined
		});
	};
	const acks = (p: AssetOpenPair<Buffer>): lightning.DualFundingConsent => ({
		initiator: Buffer.from(p[0]),
		acceptor: Buffer.from(p[1])
	});
	return {
		digest: Buffer.from(plan.layoutDigest),
		consent: () =>
			once('consent', () =>
				wallet.keys.signVirtualTx({
					key: tapgarden.keyFromRecord(local.joint),
					sigHash: plan.layoutDigest
				})
			),
		authorize: async (consents) => {
			const inputs = lightning
				.authorizeDualFunding(plan, acks(consents))
				.filter((i) => i.owner === owner);
			return once('auth', async () =>
				pack(await Promise.all(inputs.map(async (i) => hex(await sign(i)))))
			);
		},
		finalize: async (consents, authorizations) => {
			const ack = acks(consents),
				inputs = lightning.authorizeDualFunding(plan, ack);
			const lists = authorizations.map((raw) => unpack<string[]>(raw)),
				counts = [0, 0];
			if (lists.length !== 2 || lists.some((list) => !Array.isArray(list)))
				throw Error('Invalid splice input authorizations');
			const witnesses = inputs.map((i) => {
				const index = i.owner === 'initiator' ? 0 : 1;
				return { ...i, signature: unhex(lists[index][counts[index]++], 64) };
			});
			if (lists.some((list, i) => list.length !== counts[i]))
				throw Error('Unexpected splice input authorizations');
			const complete = lightning.completeDualFunding(plan, ack, witnesses);
			const transaction = proof.encodeTx(complete.transaction);
			const receipts = complete.prove();
			// The form follows the attempt (#245): a kept final row's, version 1
			// included, else the plan's. Version 2 keeps the funding output's
			// files alone, and this side's own change and withdrawal files by
			// its proposal's output serials, each its own row; the peer keeps
			// its own. The final digest, equal at both sides, binds every file.
			const kept = spliceEvidence(store, prefix + 'final');
			const version = kept
				? unpack<FundingEvidence>(
						unbytes(unpack<{ proofs: string }>(unbytes(kept)).proofs)
					).version
				: local.bundleVersion === 2
					? 2
					: 1;
			const serials = local.proposal.outputs
				.filter((o) => o.role !== 'bitcoin')
				.map((o) => BigInt(o.serial));
			const own =
				version === 2
					? receipts.filter((r) =>
							serials.includes(req.outputs[r.outputIndex].serialId)
						)
					: [];
			const fundingProofs =
				version === 2
					? encodeSpliceFundingEvidence(
							id,
							receipts
								.filter((r) => r.outputIndex === fundingIndex)
								.map((r) => r.provenance)
						)
					: encodeFundingEvidence(
							id,
							receipts.map((r) => r.provenance),
							'splice'
						);
			const result = pack({
				transaction: bytes(transaction),
				root: hex(complete.fundingRoot),
				proofDigest: hex(complete.finalDigest),
				proofs: bytes(fundingProofs),
				fundingIndex,
				minimumDepth,
				layoutDigest: hex(req.termsDigest)
			});
			await signable();
			for (const r of own)
				retainSplice(
					store,
					spliceOwnKey(prefix, r.outputIndex, hex(r.assetId)),
					proof.encodeFile(r.provenance)
				);
			retainSplice(store, prefix + 'final', result);
			return {
				transaction,
				fundingProofs,
				fundingRoot: complete.fundingRoot,
				proofDigest: complete.finalDigest,
				layoutDigest: Buffer.from(req.termsDigest)
			};
		}
	};
}
