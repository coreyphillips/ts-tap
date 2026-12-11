import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { lightning, rfq } from 'ts-tap';
import {
	bytes as base64,
	hex,
	keep,
	pack,
	save,
	type Proposal
} from '../src/lightning-dual-funding-data';
import { retainSplice } from '../src/lightning-dual-splice-store';
import type { StoredHtlc } from '../src/lightning-dual-update-state';
import type { IProfileChannelInfo } from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	fakeProfileChannel,
	FUNDED_ASSET,
	GROUP,
	innards,
	KEY,
	payable,
	quotingPeer,
	routesThrough,
	startedService,
	type FakeChannel,
	type Started
} from './lightning-fakes';

/** A channel of the private splice profile beside the overlay's: no raw `Channel`. */
export const PROFILE = Buffer.alloc(32, 0x77);
/** A second one, whose peer is not connected: an overlay reader of it would say so. */
export const PROFILE_AWAY = Buffer.alloc(32, 0x79);
const ROWS = 'tap/ln/tap/channel/v1/';
/** The payee of the payment in parts: its key is twice the generator point. */
const PAYEE_KEY = Buffer.from('00'.repeat(31) + '02', 'hex');
const AWAY = '03' + KEY.subarray(1).toString('hex');

/**
 * The engine's info of a channel of the profile, as it answers a host that
 * declares the payments version: no channel data and no unit balances.
 */
export const profileInfo = (
	channelId = PROFILE,
	peerPubkey = KEY.toString('hex')
): IProfileChannelInfo => ({
	kind: 'profile',
	channelId: Buffer.from(channelId),
	temporaryChannelId: Buffer.from(channelId),
	peerPubkey,
	state: native.channel.ChannelState.NORMAL,
	channelData: Buffer.alloc(0),
	nextLocalHtlcId: 0n,
	localBalanceMsat: 10_000_000n,
	remoteBalanceMsat: 10_000_000n,
	dustLimitSatoshis: 354n,
	shortChannelId: Buffer.alloc(8, 0x77),
	htlcs: []
});

/**
 * Lists `PROFILE` and `PROFILE_AWAY` on the fake node and answers their
 * infos: the profile's (`info`'s for `PROFILE` when given), or undefined,
 * as an engine answers a host that declares no payments version. The node
 * has no raw `Channel` for either.
 */
export const withProfileChannel = (
	started: Started,
	answered: boolean,
	info: () => unknown = (): unknown => profileInfo()
): void => {
	const away = (): unknown => profileInfo(PROFILE_AWAY, AWAY);
	const ours = (id: Buffer): boolean =>
		id.equals(PROFILE) || id.equals(PROFILE_AWAY);
	const node = started.node as unknown as Record<
		string,
		(...args: unknown[]) => unknown
	>;
	const list = node.listChannels.bind(node);
	const read = node.getAuxiliaryChannelInfo.bind(node);
	const raw = node.getRawChannel.bind(node);
	node.listChannels = (): unknown => [
		...(list() as { channelId: Buffer }[]),
		{ channelId: Buffer.from(PROFILE) },
		{ channelId: Buffer.from(PROFILE_AWAY) }
	];
	node.getAuxiliaryChannelInfo = (id: unknown): unknown =>
		!ours(id as Buffer)
			? read(id)
			: !answered
				? undefined
				: (id as Buffer).equals(PROFILE)
					? info()
					: away();
	node.getRawChannel = (id: unknown): unknown =>
		ours(id as Buffer) ? null : raw(id);
};

/** The units of one issuance on each side of a channel of the profile. */
export interface ProfileUnits {
	assetId: Buffer;
	local: bigint;
	peer: bigint;
}
export interface ProfileStoreOptions {
	channelId: Buffer;
	/** This side opened the channel. */
	initiator: boolean;
	/** The opening's units by issuance, in the paired proposals. */
	assets: readonly ProfileUnits[];
	/** The group of the channel, in both proposals. */
	group?: Buffer;
	/**
	 * Each issuance's proof file, as this side's proposal carries it with
	 * its input: the issuance's meta is read from its first proof.
	 */
	histories?: readonly Buffer[];
	/**
	 * A round both devices secured at `stateNumber`: the agreement of every
	 * height up to it, and the retained receipt of that height for the
	 * opening's funding, with its ledger.
	 */
	head?: {
		stateNumber: bigint;
		balances: readonly ProfileUnits[];
		htlcs?: readonly StoredHtlc[];
		next?: { local: bigint; peer: bigint };
	};
}
/** The digest a profile store agreed at `height`. */
export const agreedDigest = (height: bigint): Buffer =>
	createHash('sha256').update(`agreed ${height}`).digest();

/**
 * Writes into `store` only what the view of a channel of the profile
 * reads, through the host's own writers: the opening's pointer, its plan,
 * the paired proposals and the final funding, and with `head` the
 * agreements and the head's retained receipt. Returns the funding's
 * outpoint.
 */
export const profileStore = (
	store: lightning.LightningStore,
	options: ProfileStoreOptions
): string => {
	const channelId = hex(options.channelId);
	const attempt = Buffer.alloc(32, options.channelId[0] ^ 0x5a);
	const proposal = (owner: 'initiator' | 'acceptor'): Proposal => {
		const ours = (owner === 'initiator') === options.initiator;
		return {
			version: 1,
			attempt: hex(attempt),
			owner,
			jointKey: '02' + (ours ? '11' : '22').repeat(32),
			payoutKey: '03' + (ours ? '33' : '44').repeat(32),
			...(options.group ? { group: hex(options.group) } : {}),
			assets: options.assets
				.map((item) => ({
					id: hex(item.assetId),
					units: String(ours ? item.local : item.peer)
				}))
				.filter((item) => item.units !== '0'),
			inputs:
				ours && options.histories
					? [
							{
								prevTx: '',
								vout: 0,
								serial: '0',
								assets: options.histories.map((history) => ({
									proof: '',
									history: base64(history)
								}))
							}
						]
					: [],
			outputs: []
		};
	};
	const pair = [proposal('initiator'), proposal('acceptor')];
	const funding = new Transaction();
	funding.version = 2;
	funding.addInput(Buffer.alloc(32, 0x31), 0);
	funding.addOutput(
		Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, 7)]),
		100_000
	);
	const owner = options.initiator ? 'initiator' : 'acceptor';
	save(store, 'local/' + hex(attempt), {
		walletGeneration: 4,
		peer: KEY.toString('hex'),
		owner,
		channelId,
		proposal: pair[options.initiator ? 0 : 1],
		joint: {}
	});
	keep(store, 'channel/' + channelId, attempt);
	keep(store, 'paired/' + hex(attempt), pack(pair));
	keep(
		store,
		'final/' + hex(attempt),
		pack({
			fundingIndex: 0,
			minimumDepth: 1,
			transaction: base64(funding.toBuffer()),
			root: '00'.repeat(32),
			proofs: '',
			proofDigest: '00'.repeat(32)
		})
	);
	const outpoint = funding.getId() + ':0';
	const head = options.head;
	if (head) {
		for (let height = 1n; height <= head.stateNumber; height++)
			retainSplice(
				store,
				`update/${channelId}/${height}/agreement`,
				agreedDigest(height)
			);
		const digest = hex(agreedDigest(head.stateNumber));
		retainSplice(
			store,
			`update/${channelId}/${head.stateNumber}/${digest}/retained`,
			pack({
				channelId,
				digest,
				stateNumber: String(head.stateNumber),
				members: [
					{
						outpoint,
						ledger: {
							balances: head.balances.map((item) => ({
								id: hex(item.assetId),
								local: String(item.local),
								peer: String(item.peer)
							})),
							htlcs: head.htlcs ?? [],
							next: {
								local: String(head.next?.local ?? 0n),
								peer: String(head.next?.peer ?? 0n)
							}
						}
					}
				]
			})
		);
	}
	return outpoint;
};

/** Two issuances of `GROUP`, in the order a channel sorts them. */
export const GROUP_X = Buffer.alloc(32, 0x0a);
export const GROUP_Y = Buffer.alloc(32, 0x0b);

/**
 * Puts a channel of the profile with the peer `KEY` first among the fake
 * node's channels, with its opening (and with `head`, a secured round) in
 * the service's store: `payable` then pays over it.
 */
export const profileChannelWith = (
	made: Started,
	options: Omit<ProfileStoreOptions, 'channelId' | 'initiator'> & {
		seed?: number;
		localBalanceMsat?: bigint;
		remoteBalanceMsat?: bigint;
		initiator?: boolean;
	}
): FakeChannel => {
	const channel = fakeProfileChannel(
		options.seed ?? 0x77,
		KEY.toString('hex'),
		options.localBalanceMsat,
		options.remoteBalanceMsat
	);
	made.node.channels.unshift(channel);
	profileStore(made.store, {
		...options,
		channelId: channel.info.channelId,
		initiator: options.initiator ?? true
	});
	return channel;
};

/**
 * A quote of the peer to pay an invoice of `milliSatoshi` with `asset`,
 * at one unit for each 1,000 msat.
 */
export const peerPayQuote = (
	made: Started,
	asset: rfq.AssetSpecifier,
	milliSatoshi: bigint,
	seed: number
): Buffer => {
	const id = Buffer.alloc(32, seed);
	const expiry = made.clock.now + 600n;
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: rfq.TransferType.PayInvoice,
		expiry,
		inAsset: { assetId: Buffer.alloc(32) },
		outAsset: asset,
		maxInAsset: milliSatoshi,
		minOutAsset: milliSatoshi,
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
	new lightning.QuoteBook(made.store, {
		now: (): bigint => made.clock.now
	}).put(
		new rfq.QuoteSession(KEY, request, made.clock.now).receive(
			KEY,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept({
				version: 1,
				id,
				expiry,
				signature: Buffer.alloc(64),
				inAssetRate: rfq.BTC_RATE,
				outAssetRate: { coefficient: 100_000_000n, scale: 0 }
			}),
			made.clock.now
		) as rfq.AcceptedQuote,
		'peer'
	);
	return id;
};

/** The asset side of each payment the fake node was asked to send, in order. */
export const sentPayments = (made: Started): Record<string, unknown>[] =>
	made.node.sends.map(
		(args) =>
			(args[8] as { assetPayment: Record<string, unknown> }).assetPayment
	);

/**
 * The payments the wallet builds over a channel of the profile, each on a
 * started service of its own, by name: one issuance; two issuances of a
 * group, in order; the same with an unadmitted reservation of 8 units on
 * the channel's next id; and a payment in parts whose first part goes over
 * an overlay channel and whose second over the profile channel. Each is
 * the asset side the engine was asked to send, with the quote it went
 * under. Call inside `withAssetEngine()`.
 */
export const profileSends = async (): Promise<
	{ name: string; quoteId: Buffer; payments: Record<string, unknown>[] }[]
> => {
	const shapes: {
		name: string;
		quoteId: Buffer;
		payments: Record<string, unknown>[];
	}[] = [];
	const grouped = [
		{ assetId: GROUP_X, local: 10n, peer: 5n },
		{ assetId: GROUP_Y, local: 30n, peer: 5n }
	];
	for (const name of ['one issuance', 'two of a group', 'a reservation held']) {
		const made = startedService();
		const asset =
			name === 'one issuance' ? { assetId: FUNDED_ASSET } : { groupKey: GROUP };
		const channel = profileChannelWith(made, {
			assets:
				name === 'one issuance'
					? [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
					: grouped,
			...(name === 'one issuance' ? {} : { group: GROUP })
		});
		const paying = payable(made, 25n);
		if (name === 'a reservation held') {
			const held = peerPayQuote(made, asset, 8_000n, 0x61);
			new lightning.QuoteBook(made.store, {
				now: (): bigint => made.clock.now
			}).reserve(KEY, held, {
				circuit: `${channel.info.channelId.toString('hex')}:OFFERED:1`,
				paymentHash: '66'.repeat(32),
				assetAmount: '8',
				milliSatoshi: '8000'
			});
		}
		const quoteId = peerPayQuote(made, asset, 25_000n, 0x62);
		const payments = innards(made.service).payments as unknown as AssetPayments;
		await payments.payInvoice({
			invoice: paying.invoice,
			asset,
			channelId: channel.info.channelId,
			quoteId,
			maxAssetAmount: 25n
		});
		shapes.push({ name, quoteId, payments: sentPayments(made) });
	}
	const made = startedService();
	const overlay = payable(made, 25n).channel.info.channelId;
	const profile = profileChannelWith(made, {
		assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
	});
	routesThrough(made);
	// Paid to the peer itself: a profile channel pays only its own peer.
	const both = inParts(
		made,
		[overlay, profile.info.channelId],
		0x63,
		PEER_PAYEE
	);
	await made.service.payInvoice({ quoteId: both.quoteId, maxAssetAmount: 50n });
	shapes.push({
		name: 'in parts over an overlay and a profile channel',
		quoteId: both.quoteId,
		payments: sentPayments(made)
	});
	return shapes;
};

/** A result or a refusal, as text, so that two runs compare whole. */
const said = async (call: string, run: () => unknown): Promise<string> => {
	try {
		const result = await run();
		return (
			call +
			': ' +
			JSON.stringify(result, function (this: unknown, key, value): unknown {
				const held = (this as Record<string, unknown>)[key];
				if (Buffer.isBuffer(held)) return held.toString('hex');
				return typeof value === 'bigint' ? value.toString() + 'n' : value;
			})
		);
	} catch (error) {
		const { code, message } = error as { code?: string; message?: string };
		return `${call}: refused ${code} ${message}`;
	}
};

/** The private key of `KEY`: the peer itself is the payee. */
export const PEER_PAYEE = Buffer.from('00'.repeat(31) + '01', 'hex');

/**
 * A payment in parts under a quote of the peer, one part over each of
 * `channels` in that order, for an invoice that offers basic_mpp. The
 * payee is behind the peer unless `payee` names another key.
 */
export const inParts = (
	made: Started,
	channels: Buffer[],
	seed: number,
	payee: Buffer = PAYEE_KEY
): { quoteId: Buffer; invoice: string } => {
	const preimage = Buffer.alloc(32, seed);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const { Feature, FeatureFlags } = native.features;
	const featureBits = FeatureFlags.empty();
	featureBits.setCompulsory(Feature.TLV_ONION);
	featureBits.setCompulsory(Feature.PAYMENT_SECRET);
	featureBits.setOptional(Feature.BASIC_MPP);
	const amountMsat = 50_000n;
	const invoice = native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat,
		timestamp: Number(made.clock.now),
		paymentHash,
		paymentSecret: Buffer.alloc(32, 7),
		description: 'in parts',
		expiry: 3600,
		minFinalCltvExpiry: 18,
		featureBits,
		privateKey: payee
	});
	const quoteId = Buffer.alloc(32, seed + 1);
	const expiry = made.clock.now + 600n;
	const request: rfq.QuoteRequest = {
		version: 1,
		id: quoteId,
		transferType: rfq.TransferType.PayInvoice,
		expiry,
		inAsset: { assetId: Buffer.alloc(32) },
		outAsset: { assetId: FUNDED_ASSET },
		maxInAsset: amountMsat,
		minOutAsset: amountMsat,
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
	new lightning.QuoteBook(made.store, {
		now: (): bigint => made.clock.now
	}).put(
		new rfq.QuoteSession(KEY, request, made.clock.now).receive(
			KEY,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept({
				version: 1,
				id: quoteId,
				expiry,
				signature: Buffer.alloc(64),
				inAssetRate: rfq.BTC_RATE,
				outAssetRate: { coefficient: 100_000_000n, scale: 0 }
			}),
			made.clock.now
		) as rfq.AcceptedQuote,
		'peer'
	);
	made.backend.set(
		ROWS + 'pay-quote/' + quoteId.toString('hex'),
		JSON.stringify({
			invoice,
			asset: { assetId: FUNDED_ASSET.toString('hex') },
			channelId: channels[0].toString('hex'),
			paymentHash: paymentHash.toString('hex'),
			assetAmount: '50',
			expiresAt: expiry.toString(),
			parts: channels.map((channel) => ({
				channelId: channel.toString('hex'),
				valueMsat: '25000'
			}))
		})
	);
	return { quoteId, invoice };
};

/**
 * What each overlay entry point gives, in one order, on a started service
 * with one overlay channel and, unless `profile` is 'absent', `PROFILE`
 * listed beside it with its info answered or undefined. The platform's
 * random source is made a counter for the run, so two runs give the same
 * quote IDs. Call inside `withAssetEngine()`.
 */
export const overlayOutcomes = async (
	profile: 'absent' | 'undefined' | 'answered' | 'stored'
): Promise<string[]> => {
	const random = globalThis.crypto;
	let next = 0;
	Object.defineProperty(random, 'getRandomValues', {
		configurable: true,
		writable: true,
		value: <T extends ArrayBufferView | null>(array: T): T => {
			const bytes = new Uint8Array(
				array!.buffer,
				array!.byteOffset,
				array!.byteLength
			);
			for (let i = 0; i < bytes.length; i += 32)
				bytes.set(
					createHash('sha256')
						.update(String(next++))
						.digest()
						.subarray(0, bytes.length - i),
					i
				);
			return array;
		}
	});
	try {
		const made = startedService();
		const paying = payable(made, 25n);
		quotingPeer(made);
		if (profile !== 'absent')
			withProfileChannel(made, profile === 'answered' || profile === 'stored');
		// With its ledger in the store: 40 units on this side, 60 on the peer's.
		if (profile === 'stored')
			profileStore(made.store, {
				channelId: PROFILE,
				initiator: true,
				assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
			});
		const s = made.service;
		const asset = { assetId: FUNDED_ASSET };
		const overlay = paying.channel.info.channelId;
		const second = inParts(made, [overlay, PROFILE], 0x5b);
		const first = inParts(made, [PROFILE, overlay], 0x5d);
		const away = inParts(made, [PROFILE_AWAY, overlay], 0x5f);
		const payments = innards(s).payments as unknown as AssetPayments;
		return [
			await said('channels', () => s.channels()),
			await said('paymentLimits', () => s.paymentLimits()),
			await said('quoteInvoice', () => s.quoteInvoice({ asset, amount: 10n })),
			await said('quotePayment', () =>
				s.quotePayment({ invoice: paying.invoice, asset })
			),
			await said('quotePayment over the profile channel', () =>
				s.quotePayment({ invoice: paying.invoice, asset, channelId: PROFILE })
			),
			await said('payInvoice', () => paying.pay()),
			await said('quotePayment of the payments over the profile channel', () =>
				payments.quotePayment({
					invoice: paying.invoice,
					asset,
					channelId: PROFILE
				})
			),
			await said(
				'payInvoice in parts, the second over the profile channel',
				() => s.payInvoice({ quoteId: second.quoteId, maxAssetAmount: 50n })
			),
			await said(
				'payInvoice in parts, the first over the profile channel',
				() => s.payInvoice({ quoteId: first.quoteId, maxAssetAmount: 50n })
			),
			await said(
				'payInvoice in parts, the first over the profile channel whose peer is away',
				() => s.payInvoice({ quoteId: away.quoteId, maxAssetAmount: 50n })
			),
			await said('closeChannel of the profile channel', () =>
				s.closeChannel({ channelId: PROFILE })
			),
			await said('resume', () => s.resume()),
			// No route carries the whole over the overlay channel, so the
			// payments look for channels to split it over.
			await said(
				'quotePayment of the payments in parts over the overlay and the profile channel',
				() => {
					routesThrough(made, { limitMsat: 30_000n });
					return payments.quotePayment({
						invoice: second.invoice,
						asset,
						channelIds: [overlay, PROFILE]
					});
				}
			),
			await said('channels after', () => s.channels()),
			await said('paymentLimits after', () => s.paymentLimits())
		];
	} finally {
		delete (random as unknown as Record<string, unknown>).getRandomValues;
	}
};

const T10 =
	'the asset ledger of this channel cannot be read, so nothing is sent or taken over it';
/**
 * The overlay's entry points with `PROFILE` answered and no opening of it
 * in the store, against the run with its info undefined: close and resume
 * as there, and every line the profile channel can show shows it as a
 * channel whose ledger cannot be read. Its row has no units, a call that
 * names it refuses with T10, and one whose first channel is
 * `PROFILE_AWAY` is refused for its peer first, as for any channel. Lines
 * no planner can pick it for are as with the info undefined.
 */
export const checkAnsweredRun = (answered: string[], left: string[]): void => {
	expect(answered).to.have.length(left.length);
	const same = [1, 2, 3, 5, 10, 11, 12, 14];
	for (const index of same)
		expect(answered[index], left[index]).to.equal(left[index]);
	for (const index of [0, 13]) {
		expect(answered[index]).to.match(
			new RegExp(
				`"pendingChannelId":"${PROFILE.toString('hex')}","channelId":"${PROFILE.toString('hex')}".*"assets":\\[\\],"decimalDisplay":0,"localAssetBalance":"0n","remoteAssetBalance":"0n","reserved":"0n".*"kind":"profile"`
			)
		);
		expect(answered[index]).to.match(
			new RegExp(
				`"channelId":"${PROFILE_AWAY.toString('hex')}".*"kind":"profile"`
			)
		);
	}
	for (const index of [4, 6, 7, 8])
		expect(answered[index]).to.match(
			new RegExp(
				': refused ERR_BEIGNET_LN_PAYMENT ERR_BEIGNET_LN_PAYMENT: ' + T10 + '$'
			)
		);
	expect(answered[9]).to.match(/: refused ERR_BEIGNET_LN_PEER_OFFLINE /);
};
