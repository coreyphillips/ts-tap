import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import path from 'path';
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
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningHost,
	type AssetLightningHostOptions
} from '../src/lightning';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryForwardRequest,
	IProfileChannelInfo
} from '../src/lightning-engine';
import {
	AssetPayments,
	type AssetForwardEnd,
	type AssetForwardingTerms,
	type AssetHtlcOutcome,
	type PrimaryPricePolicy
} from '../src/lightning-payments';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeOrdinaryChannel,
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
	type FakeHtlc,
	type FakeNode,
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
		{ channelId: Buffer.from(PROFILE), peerPubkey: KEY.toString('hex') },
		{ channelId: Buffer.from(PROFILE_AWAY), peerPubkey: AWAY }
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
	/** The funding output's value, 100,000 satoshis when left out. */
	fundingSatoshis?: number;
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
		options.fundingSatoshis ?? 100_000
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

/** Wallet A of a primary's tests: the negation of the generator point. */
export const OTHER = Buffer.from(AWAY, 'hex');
/** One asset unit for one satoshi, in units per BTC. */
export const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
/** The quote B was given to be paid 150 units, at one unit a satoshi. */
export const OUT_ID = Buffer.alloc(32, 0x51);
/** The quote A was given to pay 50,000 msat with 50 units. */
export const PAY_ID = Buffer.alloc(32, 0x52);
/** The payment hash of the forwards of a primary's tests. */
export const FORWARD_HASH = createHash('sha256')
	.update(Buffer.alloc(32, 0x77))
	.digest();
/** The ordinary channel a bitcoin HTLC comes in on, with a third node. */
export const IN = Buffer.alloc(32, 0x31);
/** The short channel id of a quote: its alias. */
export const alias = (id: Buffer): Buffer => {
	const scid = Buffer.alloc(8);
	scid.writeBigUInt64BE(rfq.quoteIdToScid(id));
	return scid;
};

/**
 * A quote a primary issued because `from` asked, as the rfq server keeps
 * it: to be paid `units` (`ReceivePayment`) or, for `sell`, to pay `msat`
 * with `asset` (`PayInvoice`), at `rate`.
 */
export const issuedQuote = (
	seed: number,
	options: {
		sell?: boolean;
		units?: bigint;
		msat?: bigint;
		rate?: rfq.FixedPoint;
		expiry?: bigint;
		from?: Buffer;
		asset?: rfq.AssetSpecifier;
	} = {}
): rfq.AcceptedQuote => {
	const id = Buffer.alloc(32, seed);
	const now = 1_000n;
	const expiry = options.expiry ?? now + 600n;
	const from = options.from ?? KEY;
	const bitcoin = { assetId: Buffer.alloc(32) };
	const asset = options.asset ?? { assetId: FUNDED_ASSET };
	const rate = options.rate ?? NOMINAL;
	return new rfq.QuoteSession(
		from,
		{
			version: 1,
			id,
			transferType: options.sell
				? rfq.TransferType.PayInvoice
				: rfq.TransferType.ReceivePayment,
			expiry,
			inAsset: options.sell ? bitcoin : asset,
			outAsset: options.sell ? asset : bitcoin,
			maxInAsset: options.sell
				? (options.msat ?? 25_000n)
				: (options.units ?? 25n),
			executionPolicy: rfq.ExecutionPolicy.FillOrKill
		},
		now
	).receive(
		from,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id,
			expiry,
			signature: Buffer.alloc(64),
			inAssetRate: options.sell ? rfq.BTC_RATE : rate,
			outAssetRate: options.sell ? rate : rfq.BTC_RATE
		}),
		now
	) as rfq.AcceptedQuote;
};

export interface ProfilePrimary {
	backend: ReturnType<typeof fakeBackend>;
	store: lightning.LightningStore;
	payments: AssetPayments;
	node: FakeNode;
	clock: { now: bigint };
	/** Whether a primary is started, and the policy the payments read. */
	switch: { forwarding: boolean; policy?: PrimaryPricePolicy };
	ends: AssetForwardEnd[];
	htlcs: AssetHtlcOutcome[];
	errors: unknown[];
	/** P's profile channel with B (KEY): 200 units of FUNDED_ASSET on P's side, 100 on B's. */
	toB: FakeChannel;
	/** A's profile channel with P (OTHER): 100 units on P's side, 200 on A's. */
	fromA: FakeChannel;
	/** Adds a channel of the profile with `peer`, its opening in P's store. */
	addProfile: (
		seed: number,
		peer: Buffer,
		assets: readonly ProfileUnits[],
		more?: { group?: Buffer; localBalanceMsat?: bigint }
	) => FakeChannel;
	/** Adds an overlay channel with `peer` holding `local` units of FUNDED_ASSET on P's side. */
	addOverlay: (seed: number, peer: Buffer, local: bigint) => FakeChannel;
	/** A forward of a bitcoin HTLC that came in on IN (no raw `Channel`), to `quote`. */
	btcIn: (
		more?: Partial<IAuxiliaryForwardRequest>,
		quote?: Buffer
	) => IAuxiliaryForwardRequest;
	/**
	 * A forward of A's HTLC of `units` over `fromA` under PAY_ID, as the
	 * engine builds the incoming leg of the profile, out over an ordinary
	 * channel the onion names unless `request` says otherwise.
	 */
	profileIn: (
		units?: bigint,
		more?: Partial<IAuxiliaryForwardRequest['incoming']>,
		request?: Partial<IAuxiliaryForwardRequest>
	) => IAuxiliaryForwardRequest;
	reservations: (id: Buffer, peer?: Buffer) => lightning.QuoteReservation[];
}

const primaries: AssetPayments[] = [];
/** Closes every payments object `profilePrimary` made. */
export const closePrimaries = (): void => {
	for (const payments of primaries.splice(0)) payments.close();
};

/**
 * A primary P between wallet B (KEY) and wallet A (OTHER) over channels of
 * the private splice profile, as the forward tests of the overlay's
 * primary make one: B's quote to be paid (OUT_ID) and A's quote to pay
 * (PAY_ID) in its book, its hooks called directly, and each channel's
 * opening in P's store. Call inside `withAssetEngine()`.
 */
export const profilePrimary = (): ProfilePrimary => {
	const backend = fakeBackend();
	const store = lightningStore(backend, 'tap/ln/');
	const clock = { now: 1_000n };
	const toggle: ProfilePrimary['switch'] = { forwarding: true };
	const ends: AssetForwardEnd[] = [];
	const htlcs: AssetHtlcOutcome[] = [];
	const errors: unknown[] = [];
	const payments = new AssetPayments({
		store,
		chainParamsHrp: 'taprt',
		now: (): bigint => clock.now,
		forwarding: (): boolean => toggle.forwarding,
		primaryPolicy: (): PrimaryPricePolicy | undefined => toggle.policy,
		onForward: (end): number => ends.push(end),
		onHtlc: (outcome): number => htlcs.push(outcome),
		onError: (error): number => errors.push(error)
	});
	primaries.push(payments);
	const node = fakeNode(
		[
			{ pubkey: KEY.toString('hex'), remoteInit: {} },
			{ pubkey: AWAY, remoteInit: {} }
		],
		() => clock.now
	);
	node.hooks = payments.hooks as IAuxiliaryChannelConfig;
	const addProfile: ProfilePrimary['addProfile'] = (
		seed,
		peer,
		assets,
		more = {}
	) => {
		const channel = fakeProfileChannel(
			seed,
			peer.toString('hex'),
			more.localBalanceMsat
		);
		node.channels.push(channel);
		profileStore(store, {
			channelId: channel.info.channelId,
			initiator: true,
			assets,
			...(more.group ? { group: more.group } : {})
		});
		return channel;
	};
	const addOverlay: ProfilePrimary['addOverlay'] = (seed, peer, local) => {
		const channel = fakeChannel(seed, peer.toString('hex'), 'NORMAL', local);
		node.channels.push(channel);
		return channel;
	};
	const toB = addProfile(0x77, KEY, [
		{ assetId: FUNDED_ASSET, local: 200n, peer: 100n }
	]);
	const fromA = addProfile(0x78, OTHER, [
		{ assetId: FUNDED_ASSET, local: 100n, peer: 200n }
	]);
	payments.bind(node);
	payments.quotes.put(issuedQuote(0x51, { units: 150n }), 'local');
	payments.quotes.put(
		issuedQuote(0x52, { sell: true, msat: 50_000n, from: OTHER }),
		'local'
	);
	return {
		backend,
		store,
		payments,
		node,
		clock,
		switch: toggle,
		ends,
		htlcs,
		errors,
		toB,
		fromA,
		addProfile,
		addOverlay,
		btcIn: (more = {}, quote = OUT_ID): IAuxiliaryForwardRequest => ({
			paymentHash: FORWARD_HASH,
			incoming: {
				channelId: IN,
				peerPubkey: AWAY,
				htlcId: 5n,
				wireAmountMsat: 151_000n,
				cltvExpiry: 600,
				customRecords: new Map(),
				auxiliaryChannel: false
			},
			shortChannelId: alias(quote),
			amountToForwardMsat: 150_000n,
			outgoingCltvExpiry: 500,
			...more
		}),
		profileIn: (
			units = 50n,
			more = {},
			request = {}
		): IAuxiliaryForwardRequest => ({
			paymentHash: FORWARD_HASH,
			incoming: {
				channelId: fromA.info.channelId,
				peerPubkey: AWAY,
				htlcId: 7n,
				wireAmountMsat: 355_000n,
				cltvExpiry: 600,
				auxiliaryAmount: units,
				customRecords: new Map(),
				auxiliaryChannel: true,
				kind: 'profile',
				allocations: [{ assetId: FUNDED_ASSET.toString('hex'), units }],
				hostRecord: Buffer.from(PAY_ID),
				...more
			},
			shortChannelId: Buffer.alloc(8, 0x61),
			amountToForwardMsat: 49_000n,
			outgoingCltvExpiry: 500,
			outgoing: {
				channelId: Buffer.alloc(32, 0x41),
				peerPubkey: KEY.toString('hex'),
				auxiliaryChannel: false
			},
			...request
		}),
		reservations: (id, peer = id.equals(PAY_ID) ? OTHER : KEY) =>
			payments.quotes.get(peer, id)?.reservations ?? []
	};
};

/**
 * Lists the outgoing HTLC of a forward's answer in its profile channel, as
 * the engine stages the add in the same turn as the answer: offered at the
 * channel's next id, with the answer's allocations and record.
 */
export const stageAdd = (
	channel: FakeChannel,
	htlc: { allocations?: readonly IAssetUpdateUnits[]; hostRecord?: Buffer },
	paymentHash: Buffer = FORWARD_HASH
): bigint => {
	const id = channel.info.nextLocalHtlcId;
	const allocations = (htlc.allocations ?? []).map((item) => ({ ...item }));
	(channel.state.htlcs as Map<string, FakeHtlc>).set(`offered-${id}`, {
		id,
		direction: native.channel.HtlcDirection.OFFERED,
		state: native.channel.HtlcState.COMMITTED,
		paymentHash,
		amountMsat: 355_000n,
		customRecords: new Map(),
		auxiliaryAmount: allocations.reduce((sum, item) => sum + item.units, 0n),
		allocations,
		...(htlc.hostRecord ? { hostRecord: Buffer.from(htlc.hostRecord) } : {})
	});
	channel.info.nextLocalHtlcId = id + 1n;
	return id;
};
type IAssetUpdateUnits = { assetId: string; units: bigint };

/** Gives `channel` a raw ordinary `Channel` on the node, as a plain channel the payer came in on. */
export const ordinaryIn = (node: FakeNode, channelId: Buffer = IN): void => {
	const channel = fakeOrdinaryChannel(channelId[0], AWAY);
	channel.info.channelId = Buffer.from(channelId);
	node.channels.push(channel);
};

/** Makes the ledger of every channel of the profile in `backend` unreadable: the openings' funding records are gone. */
export const breakLedgers = (backend: { rows: Map<string, unknown> }): void => {
	for (const key of [...backend.rows.keys()])
		if (key.includes('/dual-opening/v1/final/')) backend.rows.delete(key);
};

type Message = { type: number; payload: Buffer };
/**
 * Relays the discovery messages of two fake nodes to each other, each
 * from its own key, and records each one sent: `a` (key `aKey`) to `b`
 * (key `bKey`) in `sent.ab`, and back in `sent.ba`.
 */
export const relayDiscovery = (
	a: { node: FakeNode; key: string },
	b: { node: FakeNode; key: string }
): { ab: Message[]; ba: Message[] } => {
	const sent = { ab: [] as Message[], ba: [] as Message[] };
	const relay =
		(to: FakeNode, from: string, peer: string, log: Message[]) =>
		(target: string, type: number, payload: Buffer): void => {
			expect(target).to.equal(peer);
			log.push({ type, payload: Buffer.from(payload) });
			to.emit('raw-custom-message', { peerPubkey: from, type, payload });
		};
	a.node.sendRawCustomMessage = relay(b.node, a.key, b.key, sent.ab);
	b.node.sendRawCustomMessage = relay(a.node, b.key, a.key, sent.ba);
	return sent;
};

/** Whether the engine under test states the payments surface: a host with the opt-in can be made. */
export const paymentsSurface = (): boolean =>
	engineStatesItsOwnContract() &&
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes('assetSplicePayments:v1') ===
		true;

/**
 * A host with a splice policy, splice recovery and, unless `optIn` is
 * false, the payments opt-in, made with `more`. Needs an engine that
 * states the payments surface for the opt-in (`paymentsSurface`).
 */
export const spliceHost = (
	more: Partial<AssetLightningHostOptions> = {},
	optIn = true
): AssetLightningHost<unknown> =>
	createAssetLightningHost<unknown>({
		store: lightningStore(fakeBackend(), 'tap/ln/'),
		hrp: 'taprt',
		dualFunding: {
			contribution: (): bigint => 50_000n,
			selectContribution: async (): Promise<{
				assets: [];
				maximumFeeSats: bigint;
			}> => ({ assets: [], maximumFeeSats: 700n }),
			selectSplice: async (): Promise<never> => {
				throw Error('No fixture spend');
			},
			assetSpliceRecovery: true,
			assetSplicePayments: optIn
		} as AssetLightningHostOptions['dualFunding'],
		...more
	});

export interface EngineReads {
	readTerms(
		p: ProfilePrimary,
		answer: unknown,
		legs: { named?: Buffer; incomingAsset: boolean; outgoingAsset: boolean }
	): Record<string, unknown>;
	incomingOf(
		p: ProfilePrimary,
		leg: IAuxiliaryForwardRequest['incoming']
	): IAuxiliaryForwardRequest['incoming'];
	required(terms: AssetForwardingTerms, amount: bigint): bigint;
}

/**
 * The engine's own reader of a host's forward terms, its builder of a
 * forward's incoming leg and its fee check, from the engine resolved for
 * this run, with the node's channel reads stood in from a primary's fake
 * node; undefined on an engine without them.
 */
export const engineReads = (): EngineReads | undefined => {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const { LightningNode } = load(path.join(lib, 'node/lightning-node.js'));
		const proto = LightningNode?.prototype;
		if (
			typeof proto?.readForwardTermsOf !== 'function' ||
			typeof proto?.forwardIncomingOf !== 'function' ||
			typeof LightningNode.requiredForwardingFeeMsat !== 'function'
		)
			return undefined;
		const standIn = (p: ProfilePrimary): unknown => {
			const of = (id: Buffer): (typeof p.node.channels)[number] | undefined =>
				p.node.channels.find((c) => c.info.channelId.equals(id));
			return {
				channelManager: {
					getChannel: (id: Buffer): unknown => {
						const found = of(id);
						return found && found.info.kind !== 'profile'
							? { getFullState: (): unknown => ({ auxiliaryState: {} }) }
							: undefined;
					},
					getPeerForChannel: (id: Buffer): string | undefined =>
						of(id)?.info.peerPubkey
				},
				profileOutChannel: (id: Buffer): boolean =>
					of(id)?.info.kind === 'profile',
				profilePaymentsOn: (): boolean => true
			};
		};
		return {
			readTerms: (p, answer, legs) =>
				proto.readForwardTermsOf.call(standIn(p), answer, legs),
			incomingOf: (p, leg) =>
				proto.forwardIncomingOf.call(standIn(p), {
					inChannelId: leg.channelId,
					inHtlcId: leg.htlcId,
					incomingAmountMsat: leg.wireAmountMsat,
					incomingCltvExpiry: leg.cltvExpiry,
					incoming: {
						kind: leg.kind,
						allocations: leg.allocations,
						hostRecord: leg.hostRecord,
						auxiliaryAmount: leg.auxiliaryAmount,
						customRecords: new Map()
					}
				}),
			required: (terms, amount) =>
				LightningNode.requiredForwardingFeeMsat(terms, amount)
		};
	} catch {
		return undefined;
	}
};

/** A wallet's own node key past its primary: three times the generator point. */
export const WALLET_KEY = Buffer.from(
	'02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
	'hex'
);
/** The private key of `PAYEE`: a payee past the primary. */
export const PAYEE_PRIVATE = Buffer.from('00'.repeat(31) + '05', 'hex');
/** A payee past the primary: five times the generator point. */
export const PAYEE = Buffer.from(
	'022f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4',
	'hex'
);
/** The channel of the primary to the payee that the payer's hint names. */
export const HINT_SCID = Buffer.from('0000650000010000', 'hex');
/** The primary's terms in the payer's hint. */
export const HINT_TERMS = {
	feeBaseMsat: 2000,
	feeProportionalMillionths: 100,
	cltvExpiryDelta: 50
};
/** One asset unit for 10 satoshis, in units per BTC. */
export const TEN_SAT: rfq.FixedPoint = { coefficient: 10_000_000n, scale: 0 };

/**
 * A wallet past its primary: a started service whose node has a key of its
 * own (`WALLET_KEY`), answers a fresh gossip graph as its own, and holds a
 * channel of the profile to the primary (`KEY`) for each of `units`, the
 * first at seed 0x77, with that many units of the funded asset on its side
 * and 100 on the primary's. Call inside `withAssetEngine()`.
 */
export const routedWallet = (
	units: readonly bigint[] = [250n, 150n]
): { made: Started; channels: FakeChannel[] } => {
	const made = startedService();
	made.node.getNodeId = (): string => WALLET_KEY.toString('hex');
	const graph = new native.gossip.NetworkGraph();
	made.node.getGraph = (): native.gossip.NetworkGraph => graph;
	const channels = units.map((local, index) =>
		profileChannelWith(made, {
			seed: 0x77 + index,
			assets: [{ assetId: FUNDED_ASSET, local, peer: 100n }]
		})
	);
	return { made, channels };
};

/**
 * An invoice of `PAYEE` for `amountMsat`, with the payment secret of 9s,
 * offering basic_mpp unless `mpp` is false, and the hint of the primary's
 * channel to it (`HINT_SCID` at `HINT_TERMS`) unless `hints` says others.
 */
export const payerInvoice = (
	made: Started,
	amountMsat: bigint,
	seed: number,
	options: {
		hints?: native.invoice.IRoutingHintHop[][];
		mpp?: boolean;
		minFinalCltvExpiry?: number;
	} = {}
): { invoice: string; paymentHash: Buffer; preimage: Buffer } => {
	const preimage = Buffer.alloc(32, seed);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const { Feature, FeatureFlags } = native.features;
	const featureBits = FeatureFlags.empty();
	featureBits.setCompulsory(Feature.TLV_ONION);
	featureBits.setCompulsory(Feature.PAYMENT_SECRET);
	if (options.mpp !== false) featureBits.setOptional(Feature.BASIC_MPP);
	const hints = options.hints ?? [
		[{ pubkey: KEY, shortChannelId: HINT_SCID, ...HINT_TERMS }]
	];
	const invoice = native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat,
		timestamp: Number(made.clock.now),
		paymentHash,
		paymentSecret: Buffer.alloc(32, 9),
		description: 'payer',
		expiry: 3600,
		minFinalCltvExpiry: options.minFinalCltvExpiry ?? 18,
		featureBits,
		...(hints.length ? { routingHints: hints } : {}),
		privateKey: PAYEE_PRIVATE
	});
	return { invoice, paymentHash, preimage };
};

/** A hop of a route as the engine hands it to the onion builder. */
export interface RouteHop {
	pubkey: Buffer;
	shortChannelId: Buffer;
	amountToForwardMsat: bigint;
	outgoingCltvValue: number;
}

/**
 * The private members of the engine's node the routed tests call, by name,
 * in the order they are looked for.
 */
const ROUTED_MEMBERS = [
	'buildRouteOnion',
	'forwardIncomingOf',
	'readForwardTermsOf'
] as const;

/**
 * What the engine resolved for this run lacks to take a routed payment's
 * onion through a primary: the payments surface, or the first private
 * member of its node it does not have. Undefined when it has them all.
 */
export const routedEngineMissing = (): string | undefined => {
	if (!paymentsSurface()) return 'the assetSplicePayments:v1 surface';
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const { LightningNode } = load(path.join(lib, 'node/lightning-node.js'));
		const missing = ROUTED_MEMBERS.find(
			(name) => typeof LightningNode?.prototype?.[name] !== 'function'
		);
		if (missing) return missing;
		return typeof LightningNode.requiredForwardingFeeMsat === 'function'
			? undefined
			: 'requiredForwardingFeeMsat';
	} catch {
		return 'the node module';
	}
};

/**
 * The onion the engine resolved for this run builds for `route` at block
 * 100, peeled at the primary (`KEY`, private key 1), and what is left
 * peeled at the payee (`PAYEE`) when the route ends there. Undefined on an
 * engine without the builder.
 */
export const onionAt = (
	route: { hops: readonly RouteHop[] },
	paymentHash: Buffer,
	paymentSecret: Buffer,
	totalMsat: bigint
):
	| {
			primary: native.onion.IHopPayload;
			payee?: native.onion.IHopPayload;
	  }
	| undefined => {
	let build: unknown;
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		build = load(path.join(lib, 'node/lightning-node.js')).LightningNode
			?.prototype?.buildRouteOnion;
	} catch {
		return undefined;
	}
	if (typeof build !== 'function') return undefined;
	const { onionBuf } = build.call(
		{ assertOnionFits: (): void => undefined },
		route.hops,
		paymentHash,
		100,
		paymentSecret,
		totalMsat
	) as { onionBuf: Buffer };
	const primary = native.onion.processOnionPacket(
		native.onion.decodeOnionPacket(onionBuf),
		Buffer.from('00'.repeat(31) + '01', 'hex'),
		paymentHash
	);
	const last = route.hops[route.hops.length - 1];
	return {
		primary: primary.hopPayload,
		...(last.pubkey.equals(PAYEE)
			? {
					payee: native.onion.processOnionPacket(
						primary.nextPacket,
						PAYEE_PRIVATE,
						paymentHash
					).hopPayload
				}
			: {})
	};
};

/**
 * Books at the primary `p` the quote the wallet `made` holds of it under
 * `quoteId`, as the primary's own book keeps a quote it gave wallet A
 * (`OTHER`): as `local`.
 */
export const bookAtPrimary = (
	p: ProfilePrimary,
	made: Started,
	quoteId: Buffer,
	request?: (asked: rfq.QuoteRequest) => rfq.QuoteRequest
): void => {
	const stored = new lightning.QuoteBook(made.store, {
		now: (): bigint => made.clock.now
	}).get(KEY, quoteId)!;
	const asked = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
	p.payments.quotes.put(
		new rfq.QuoteSession(
			OTHER,
			request ? request(asked) : asked,
			made.clock.now
		).receive(
			OTHER,
			rfq.RFQ_ACCEPT_TYPE,
			Buffer.from(stored.accept, 'hex'),
			made.clock.now
		) as rfq.AcceptedQuote,
		'local'
	);
};
