import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
	asset,
	lightning,
	mssmt,
	proof,
	rfq,
	tapfreighter,
	tapgarden
} from 'doberge';
import {
	formatHeight,
	madeTree,
	peerFormat
} from '../../../tests/unit/joint_format';
import { hrp, jointNetwork } from '../../../tests/unit/joint_network';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningEvent,
	type AssetLightningHost,
	type AssetLightningHostOptions,
	type AssetLightningService,
	type AssetLightningStartOptions,
	type AssetLightningWallet,
	type LightningStoreBackend
} from '../src/lightning';
import {
	decodeAssetFunding,
	encodeAssetFunding
} from '../src/lightning-channel';
import type {
	IAssetConversionRevert,
	IAuxiliaryChannelConfig
} from '../src/lightning-engine';

/** The generator point: a key every curve check accepts. */
export const KEY = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);

export interface FakeBackend extends LightningStoreBackend {
	rows: Map<string, string>;
	/** Makes the named call throw, as a database that is going away does. */
	broken?: 'get' | 'set' | 'transaction';
	/**
	 * Runs `fn` inside a storage transaction of the engine's own, as the
	 * engine does around its writes. While it is open no other transaction
	 * can be: one asked for from inside it is refused before it runs, so a
	 * hook the engine calls there cannot open one unnoticed.
	 */
	engineTransaction<T>(fn: () => T): T;
}

/**
 * An extension's rows as the engine keeps them: synchronous, rolled back on
 * a throw, and a transaction opened while any storage transaction is open,
 * the engine's own included, refused before it runs.
 */
export const fakeBackend = (): FakeBackend => {
	const rows = new Map<string, string>();
	let open = false;
	const backend: FakeBackend = {
		rows,
		get: (key) => {
			if (backend.broken === 'get') throw new Error('disk');
			return rows.get(key) ?? null;
		},
		set: (key, value) => {
			if (backend.broken === 'set') throw new Error('disk');
			rows.set(key, value);
		},
		delete: (key) => {
			rows.delete(key);
		},
		list: (start) =>
			[...rows]
				.filter(([key]) => key.startsWith(start))
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, value]) => ({ key, value })),
		transaction<T>(fn: () => T): T {
			if (open || backend.broken === 'transaction')
				throw new Error('a transaction is already open');
			return within(fn);
		},
		engineTransaction<T>(fn: () => T): T {
			if (open) throw new Error('a transaction is already open');
			return within(fn);
		}
	};
	const within = <T>(fn: () => T): T => {
		open = true;
		const before = new Map(rows);
		try {
			return fn();
		} catch (error) {
			rows.clear();
			for (const [key, value] of before) rows.set(key, value);
			throw error;
		} finally {
			open = false;
		}
	};
	return backend;
};

/** A real proof: the asset the fake channels are funded with. */
export const FUNDED = proof.decodeProof(
	Buffer.from(
		readFileSync(
			join(__dirname, '../../../tests/testdata/proof.hex'),
			'utf8'
		).trim(),
		'hex'
	)
);
/** The asset of that proof, and how many units of it a fake channel holds. */
export const FUNDED_ASSET = asset.assetId(FUNDED.asset);
export const FUNDED_AMOUNT = FUNDED.asset.amount;
/** A group key: twice the generator point. */
export const GROUP = Buffer.from(
	'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
	'hex'
);
/**
 * The same asset as one of that group. Its asset ID is the same: a group
 * is no part of what an asset ID is made from.
 */
export const GROUPED: proof.Proof = {
	...FUNDED,
	asset: { ...FUNDED.asset, groupKey: { groupPubKey: GROUP } }
};
/** What a fake channel is funded with, when not with the plain asset. */
export interface FakeFunded {
	proof?: proof.Proof;
	/** The group the channel's own data declares. */
	groupKey?: Buffer;
	/** The split tree of the channel's transfers. V0 by default. */
	splitTree?: mssmt.BranchVersion;
}

const NODE_METHODS = [
	'registerRawCustomMessageTypes',
	'sendRawCustomMessage',
	'getPeerCustomRecords',
	'getAuxiliaryChannelInfo',
	'getAuxiliaryHtlcMode',
	'openAuxiliaryChannel',
	'setAuxiliaryFundingData',
	'fundAuxiliaryChannel',
	'getChannelMonitorState',
	'queryAuxiliaryRoute'
];
const SCRIPTS = [
	'buildTaprootSecondLevelOutput',
	'buildTaprootOfferedHtlcOutput',
	'buildTaprootReceivedHtlcOutput',
	'createTaprootFundingScript'
];

/**
 * Gives the installed Beignet the names of an engine with asset channels,
 * and returns what takes them away again. Only the names: nothing a test
 * relies on the engine for is behind them.
 */
/** The contract the fake engine states: every surface, at the first version that can close a channel. */
export const ENGINE_API: { version: number; surfaces: string[] } = {
	version: 1,
	surfaces: [
		'valueIncomingHtlc:three-outcome',
		'sendPaymentToRoute:assetPayment',
		'getAuxiliaryPaymentHtlcs',
		'onHtlcResolved:htlcId',
		'queryAuxiliaryRoute',
		'fundAuxiliaryChannel:unsigned',
		'onFundingSigned',
		'abandonAuxiliaryOpen',
		'IChannelInfo.auxiliary',
		'setAuxiliaryPaymentGate',
		'createInvoice:assetInvoice',
		'receiveInParts',
		'sendInParts'
	]
};

/**
 * Whether the engine under test states a contract of its own. That one is
 * frozen, so a test that rewrites what the engine states of itself, or
 * that needs an engine without asset channels, has nothing to run on.
 */
export const engineStatesItsOwnContract = (): boolean => {
	const stated = (native.channel as { AUXILIARY_CHANNELS_API?: unknown })
		.AUXILIARY_CHANNELS_API;
	return stated !== undefined && stated !== ENGINE_API;
};

export const withAssetEngine = (): (() => void) => {
	const undo: (() => void)[] = [];
	const add = (target: object, name: string, value: unknown): void => {
		if (name in target) return;
		Object.defineProperty(target, name, {
			value,
			configurable: true,
			writable: true
		});
		undo.push(() => {
			delete (target as Record<string, unknown>)[name];
		});
	};
	for (const name of NODE_METHODS)
		add(native.node.LightningNode.prototype, name, () => undefined);
	for (const name of SCRIPTS)
		add(native.script, name, () => {
			throw new Error('not in this engine');
		});
	if (!engineStatesItsOwnContract())
		for (const name of [
			'buildTaprootToLocalOutput',
			'buildTaprootToRemoteOutput',
			'buildTaprootAnchorOutput'
		])
			add(native.script, name, () => {
				throw new Error('not in this engine');
			});

	add(native.features.Feature, 'OPTION_TAPROOT_OVERLAY', 180);
	// What the engine says of itself, at the version the adapter needs.
	add(native.channel, 'AUXILIARY_CHANNELS_API', ENGINE_API);
	return () => undo.forEach((step) => step());
};

export interface FakeChannel {
	info: {
		/** Set on a channel of the private splice profile (`fakeProfileChannel`). */
		kind?: 'profile';
		channelId: Buffer;
		temporaryChannelId: Buffer;
		peerPubkey: string;
		state: string;
		channelData: Buffer;
		localAssetBalance: bigint;
		remoteAssetBalance: bigint;
		nextLocalHtlcId: bigint;
		localBalanceMsat: bigint;
		remoteBalanceMsat: bigint;
		dustLimitSatoshis: bigint;
		/**
		 * On a channel of the profile, its force close is recovered, as an
		 * engine with beignet#2360 answers it.
		 */
		closeRecovered?: true;
	};
	state: Record<string, unknown>;
}

/**
 * A channel of the private splice profile on the fake node, as the engine
 * holds one for a host that declares the payments version: no raw
 * `Channel` and no channel data. Its info lists the HTLCs in it with their
 * allocations and host records, and moves with each send. Its units are in
 * the host's own store (`profileStore` of the profile fixture), never here:
 * the balances below are never listed.
 */
export const fakeProfileChannel = (
	seed: number,
	peer: string,
	localBalanceMsat = 10_000_000n,
	remoteBalanceMsat = 10_000_000n
): FakeChannel => ({
	info: {
		kind: 'profile',
		channelId: Buffer.alloc(32, seed),
		temporaryChannelId: Buffer.alloc(32, seed),
		peerPubkey: peer,
		state: 'NORMAL',
		channelData: Buffer.alloc(0),
		localAssetBalance: 0n,
		remoteAssetBalance: 0n,
		nextLocalHtlcId: 0n,
		localBalanceMsat,
		remoteBalanceMsat,
		dustLimitSatoshis: 354n
	},
	state: { htlcs: new Map<string, FakeHtlc>() }
});

/** A channel of the fake node, with the close key every test checks for. */
export const fakeChannel = (
	seed: number,
	peer: string,
	state = 'NORMAL',
	local = 0n,
	funded: FakeFunded = {}
): FakeChannel => {
	const channelId = Buffer.alloc(32, seed);
	const temporaryChannelId = Buffer.alloc(32, seed + 100);
	const channel: FakeChannel = fakeChannelParts(
		seed,
		peer,
		state,
		local,
		channelId,
		temporaryChannelId,
		funded
	);
	// The asset state rides in the channel's own state, as in the engine.
	// An engine stores an asset channel whole or not at all: the funding
	// root goes with the asset state.
	Object.assign(channel.state, {
		fundingTaprootMerkleRoot: Buffer.alloc(32, 9)
	});
	channel.state.auxiliaryState = {
		channelData: channel.info.channelData,
		localBalance: channel.info.localAssetBalance,
		remoteBalance: channel.info.remoteAssetBalance,
		// What an engine with asset channels keeps besides: the asset side
		// of each commitment, none yet.
		localCommitments: new Map(),
		remoteCommitments: new Map()
	};
	return channel;
};

/**
 * An ordinary channel of the fake node: no asset state, and the short
 * channel id `scid` the peer forwards to this node by. The engine lists it
 * with the asset channels and gives no asset view of it.
 */
export const fakeOrdinaryChannel = (
	seed: number,
	peer: string,
	scid: Buffer = Buffer.alloc(8, seed)
): FakeChannel => {
	const channel = fakeChannelParts(
		seed,
		peer,
		'NORMAL',
		0n,
		Buffer.alloc(32, seed),
		Buffer.alloc(32, seed + 100)
	);
	channel.state.shortChannelId = scid;
	return channel;
};

/**
 * A refusal of an asset invoice as the engine throws one: an
 * `AuxiliaryInvoiceError`, with its code and the option of `createInvoice`
 * it concerns.
 */
export const auxiliaryInvoiceError = (
	code: string,
	option: string,
	message: string
): Error =>
	Object.assign(new Error(`${message} (${option})`), {
		name: 'AuxiliaryInvoiceError',
		code,
		option
	});

const fakeChannelParts = (
	seed: number,
	peer: string,
	state: string,
	local: bigint,
	channelId: Buffer,
	temporaryChannelId: Buffer,
	funded: FakeFunded = {}
): FakeChannel => {
	return {
		info: {
			channelId,
			temporaryChannelId,
			peerPubkey: peer,
			state,
			channelData: encodeAssetFunding({
				channel: {
					// A real asset in a real amount, which the two balances add
					// up to, as an engine's channel has it.
					fundedAssets: [
						{
							assetId: FUNDED_ASSET,
							amount: FUNDED_AMOUNT,
							proof: funded.proof ?? FUNDED
						}
					],
					decimalDisplay: 2,
					...(funded.groupKey ? { groupKey: funded.groupKey } : {})
				},
				destination: {
					btcInternalKey: KEY,
					assetInternalKey: KEY,
					scriptKeys: new Map()
				},
				stxo: true,
				spender: true,
				splitTree: funded.splitTree ?? madeTree()
			}),
			localAssetBalance: local,
			remoteAssetBalance: FUNDED_AMOUNT - local,
			nextLocalHtlcId: 0n,
			localBalanceMsat: 90_000_000n,
			remoteBalanceMsat: 10_000_000n,
			dustLimitSatoshis: 354n
		},
		state: {
			// The engine's own state of an opener, so that what the engine
			// does with a state (it serializes one whole) works on this one.
			// As for any channel opened the first way, the commitments'
			// feerate is the opener's `localConfig.feeratePerKw` (an update
			// stages `pendingFeeratePerKw`), and dual funding's
			// `commitmentFeeratePerkw` stays at 0.
			...native.channel.createOpenerState({
				temporaryChannelId,
				fundingSatoshis: 100_000n,
				pushMsat: 10_000_000n,
				localConfig: {
					...native.channel.DEFAULT_CHANNEL_CONFIG,
					channelReserveSatoshis: 1000n
				},
				localBasepoints: {
					fundingPubkey: KEY,
					revocationBasepoint: KEY,
					paymentBasepoint: KEY,
					delayedPaymentBasepoint: KEY,
					htlcBasepoint: KEY,
					firstPerCommitmentPoint: KEY
				},
				localPerCommitmentSeed: Buffer.alloc(32, seed)
			} as never),
			channelId,
			state,
			// The engine marks a channel it holds awaiting its reestablish
			// with the state the reestablish returns it to: an open one here.
			...(state === 'AWAITING_REESTABLISH'
				? { preReestablishState: 'NORMAL' }
				: {}),
			isInitiator: true,
			fundingTxid: Buffer.alloc(32, 7),
			remoteCommitmentSignature: Buffer.alloc(64, 1),
			remoteConfig: {
				...native.channel.DEFAULT_CHANNEL_CONFIG,
				channelReserveSatoshis: 1000n
			}
		}
	};
};

/** An invoice as the fake engine keeps it. */
export interface FakeInvoice {
	bolt11: string;
	description: string;
	amountMsat: bigint;
	preimage: Buffer;
	settledAt?: number;
	cancelledAt?: number;
	/** Set when the engine was asked to remove the invoice. */
	removed?: boolean;
	/**
	 * A hold invoice: each HTLC that pays it and that the engine takes stays
	 * in its channel, as Beignet keeps one while the invoice is held, and
	 * none is collected into a set.
	 */
	hold?: boolean;
	/** A BOLT 12 invoice, made for an offer: the engine keeps it with an empty `bolt11`. */
	bolt12?: boolean;
}

/**
 * An HTLC of the peer that ends at this node, as the engine reads it: what
 * it carries, and the onion's own figures.
 */
export interface FakeIncoming {
	paymentHash: Buffer;
	wireAmountMsat: bigint;
	customRecords?: Map<bigint, Buffer>;
	/**
	 * What the onion says this HTLC delivers (`amt_to_forward`). Left out,
	 * what a payer that pays with one HTLC declares: the face of the
	 * engine's invoice of the hash, or the wire amount for a hash the engine
	 * has no invoice of.
	 */
	declaredMsat?: bigint;
	/**
	 * The total the onion declares for the payment (`total_msat`). Left
	 * out, the onion declares none.
	 */
	totalMsat?: bigint;
}

/**
 * A part of a set the engine is collecting, at what it counts for: a part
 * with units the value the provider gave it, any other what its onion
 * declares it delivers.
 */
interface FakePart {
	channel: FakeChannel;
	htlc: FakeIncoming & { htlcId: bigint };
	value: bigint;
}

/** The parts of one payment hash the engine collects into a set. */
interface FakeSet {
	/**
	 * The peer of the first part: a set of parts with units is all one
	 * peer's. A set of plain HTLCs takes parts from any peer.
	 */
	peer: string;
	/** The total the first part declared, which every part declares. */
	totalMsat: bigint;
	/** A set of HTLCs without units, as the engine collects any ordinary payment in parts. */
	plain?: true;
	parts: FakePart[];
}

/** The most a value in millisatoshis can be: 64 bits. */
const U64_MAX = 0xffffffffffffffffn;

/** An HTLC as the fake engine keeps it in a channel's state. */
export interface FakeHtlc {
	id: bigint;
	direction: unknown;
	/** The engine's `HtlcState`. An HTLC the fake node offers is committed as it is added. */
	state?: unknown;
	paymentHash: Buffer;
	amountMsat: bigint;
	auxiliaryAmount?: bigint;
	customRecords: Map<bigint, Buffer>;
	/** On a channel of the profile: its units by asset ID. */
	allocations?: { assetId: string; units: bigint }[];
	/** On a channel of the profile: the host record its add carried. */
	hostRecord?: Buffer;
}
interface FakeAssetPayment {
	expectedHtlcId?: bigint;
	channelId: Buffer;
	wireAmountMsat: bigint;
	customRecords: Map<bigint, Buffer>;
	allocations?: { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
}

/** An HTLC an asset payment went out as, as the fake engine lists it. */
interface FakeSent {
	channelId: Buffer;
	htlcId: bigint;
	/**
	 * What the HTLC is worth to the payment: for a host that sets
	 * `sendInParts`, what its route's final hop receives; before that, its
	 * carrier.
	 */
	amountMsat: bigint;
	/** For a host that sets `sendInParts`: what its route asked its first hop to carry. */
	routeAmountMsat?: bigint;
	/** For a host that sets `sendInParts`: the carrier it went out with. */
	wireAmountMsat?: bigint;
	/** For a host that sets `sendInParts`: set once it ended without paying. */
	failed?: true;
}

/** The engine's default bound on the asset HTLCs it offers on one channel at once. */
const MAX_OFFERED_ASSET_HTLCS = 8;

/** A refusal of an asset payment as the engine throws one, before anything is sent. */
const auxiliaryPaymentError = (
	code: string,
	channelId: Buffer,
	message: string
): Error =>
	Object.assign(new Error(message), {
		name: 'AuxiliaryPaymentError',
		code,
		channelId: channelId.toString('hex')
	});

export interface FakePeer {
	pubkey: string;
	remoteInit?: unknown;
	records?: Map<bigint, Buffer>;
}

/** A node with every method the adapter calls, and nothing behind most. */
/**
 * The fake node: what the tests read and replace is named, and every other
 * method the adapter calls is there under its engine name.
 */
export interface FakeNode {
	peers: FakePeer[];
	channels: FakeChannel[];
	/**
	 * The engine's payment records. As in the engine, one that ended is
	 * forgotten a day after its end: `getPayment` then answers nothing.
	 */
	payments: Map<string, unknown>;
	closed: unknown[][];
	/** Says an event to whoever listens, as the engine does. */
	emit: (event: string, ...args: unknown[]) => void;
	/** How many listen for an event. */
	listening: (event: string) => number;
	/** The provider the engine was attached with, called as the engine calls it. */
	hooks?: IAuxiliaryChannelConfig;
	/** Every call of `sendPaymentToRoute`, as it was made. */
	sends: unknown[][];
	/** What each call of `createInvoice` was given. */
	invoiceCalls: Record<string, unknown>[];
	getPayment: (hash: Buffer) => unknown;
	/** The invoices the engine made, by payment hash. It keeps them, expired or not. */
	invoices: Map<string, FakeInvoice>;
	listInvoices?: () => unknown[];
	getAuxiliaryAdvertisement?: () => unknown;
	getChannelManager?: () => unknown;
	getSweepDestinationScript?: () => Buffer;
	getLocalFeatures?: () => unknown;
	getFeeSnapshot?: () => { currentSatPerVbyte: number } | null;
	abandonAuxiliaryOpen?: (id: Buffer, reason?: string) => void;
	/**
	 * An HTLC of the peer reaches this node over `channel`, as the engine
	 * handles one that ends here. First, in the engine's order: an HTLC
	 * without units on an asset channel of a hash this node is paying (an
	 * outgoing payment record of it, or an HTLC of it this node offered on
	 * any channel) is failed before the provider is asked; then the provider
	 * is asked, with the engine's record of the invoice and the onion's
	 * figures, and the HTLC is failed for a throw, for `undefined` given to
	 * one that carries units, for a value that is not a bigint above 0
	 * within 64 bits, and for `undefined` on an asset channel. An engine
	 * attached without the hook fails whatever carries units or comes over
	 * an asset channel. When the provider says the HTLC is not its own the
	 * engine goes by its own invoice, and the invoice's expiry is not looked
	 * at. An HTLC with units counts for what the provider valued it at; any
	 * other for what its onion declares it delivers, which what it carries
	 * must cover. An HTLC that carries units is a part of a set when the
	 * total its onion declares is above what the provider valued it at, or
	 * while other parts of its hash are collected: for a host that sets
	 * `receiveInParts` the engine collects such parts, from one peer and
	 * under one declared total, never for a hold invoice, and once their
	 * values reach the total it settles every part and tells the provider
	 * of each. An HTLC without units whose onion declares a total above what
	 * it delivers is a part the engine collects as it collects any ordinary
	 * payment in parts, from any peer, but for a hold invoice, and it
	 * settles every part once their values reach the total. A plain part and
	 * a part with units never join one set. Any other HTLC is put in the
	 * channel, for `settleReceived` or `failReceivedHtlc`. Returns the
	 * HTLC's id and what the provider valued it at; throws when the HTLC is
	 * failed.
	 */
	receiveHtlc: (
		channel: FakeChannel,
		htlc: FakeIncoming
	) => { htlcId: bigint; value: bigint | undefined };
	/**
	 * What the engine passes the provider about an HTLC that ends here,
	 * with `accepted` the parts of its set collected before it.
	 */
	incomingContext: (
		channel: FakeChannel,
		htlc: FakeIncoming & { htlcId: bigint },
		accepted?: readonly {
			channel: FakeChannel;
			htlcId: bigint;
			value: bigint;
		}[]
	) => Record<string, unknown>;
	/**
	 * The set of a payment hash collected again, as after a restart before
	 * the set was committed: each part is valued afresh, in the order it
	 * came in or the reverse, with those valued before it in
	 * `acceptedHtlcs`, by the rules `receiveHtlc` asks the provider by, and
	 * the set is settled once the values reach its total. A part the engine
	 * or the provider refuses is failed back, and the refusal thrown.
	 * Returns what each part was valued at, in the order asked.
	 */
	recollect: (paymentHash: Buffer, reverse?: boolean) => (bigint | undefined)[];
	/**
	 * The engine settles an HTLC it took. One that carries units moves them
	 * to this node's side of the channel and the provider is told; one
	 * without units moves what it carries, in bitcoin, to this node's side,
	 * and the provider is not told.
	 */
	settleReceived: (channel: FakeChannel, htlcId: bigint) => void;
	/**
	 * The engine fails back an HTLC it took and holds, as for a cancelled
	 * hold invoice: nothing moves, and the provider is told only of one that
	 * carries units on an asset channel.
	 */
	failReceivedHtlc: (channel: FakeChannel, htlcId: bigint) => void;
	/**
	 * The payer takes back on the chain an HTLC this node received and whose
	 * preimage it had revealed: the provider is told it failed, with
	 * `preimageRevealed`, when it carries units on an asset channel. One
	 * that settled was told `fulfilled` before, and what it moved goes back
	 * to the payer; one still in its channel is one whose claim the node
	 * signed. The engine's record of the payment turns FAILED once every
	 * part of it is lost.
	 */
	loseReceived: (channel: FakeChannel, htlcId: bigint) => void;
	/**
	 * How the engine answers the next asset payment: `take` puts the HTLC in
	 * the channel, `refuse` throws with nothing taken, and `lose` takes the
	 * HTLC and then throws, as a call that fails after its work was done.
	 * `not-admitted` is the channel's refusal at the add: for a host that
	 * sets `sendInParts` the part is recorded, leaves the record again, the
	 * record fails when no other part of the payment is out, and the send
	 * throws `ASSET_HTLC_NOT_ADMITTED`; for a host without the field the
	 * payment is recorded failed with nothing taken and marked as not
	 * admitted, and returned. `fail` is that same refusal: for a host
	 * without the field it is returned without the mark, as an engine
	 * before the mark did, and for a host with the field it is thrown, the
	 * one way the engine says it there.
	 */
	answer: 'take' | 'refuse' | 'fail' | 'lose' | 'not-admitted';
	/** Makes the engine put the HTLC out without the asset records. */
	dropsRecords?: boolean;
	/** Makes the engine put the HTLC out with other records than it was given. */
	altersRecords?: (records: Map<bigint, Buffer>) => Map<bigint, Buffer>;
	/**
	 * Over a channel of the profile: makes the engine list the HTLC with
	 * other allocations or another host record than it was given.
	 */
	altersProfile?: (given: {
		allocations?: { assetId: string; units: bigint }[];
		hostRecord?: Buffer;
	}) => {
		allocations?: { assetId: string; units: bigint }[];
		hostRecord?: Buffer;
	};
	/** Makes the info of a channel of the profile throw, as a store fault does. */
	profileInfoThrows?: boolean;
	/** Every call of `getAuxiliaryChannelInfo`, by channel ID in hex. */
	infoReads?: string[];
	/**
	 * Ends an HTLC this node offered, as the engine does: its own record
	 * first, then the provider is told, until the hook returns.
	 */
	endHtlc: (
		channel: FakeChannel,
		htlcId: bigint,
		outcome: 'fulfilled' | 'failed',
		more?: { preimage?: Buffer; failureReason?: string }
	) => void;
	listChannels: () => { channelId: Buffer }[];
	forceCloseChannel: (...args: unknown[]) => { ok: boolean };
	[method: string]: unknown;
}

/** The private key of `KEY`, the generator point: what signs a test invoice. */
const ONE = Buffer.from('00'.repeat(31) + '01', 'hex');

/**
 * The hop of an ordinary channel's hint, as the engine writes it: the peer,
 * the short channel id it forwards to this node by, and the peer's terms for
 * the channel when it sent them, the node's own (no fee, a delta of 40)
 * otherwise.
 */
const ordinaryHint = (channel: FakeChannel): native.invoice.IRoutingHintHop => {
	const terms = channel.state.remoteForwardingPolicy as
		| Omit<native.invoice.IRoutingHintHop, 'pubkey' | 'shortChannelId'>
		| null
		| undefined;
	return {
		pubkey: Buffer.from(channel.info.peerPubkey, 'hex'),
		shortChannelId: channel.state.shortChannelId as Buffer,
		feeBaseMsat: terms?.feeBaseMsat ?? 0,
		feeProportionalMillionths: terms?.feeProportionalMillionths ?? 0,
		cltvExpiryDelta: terms?.cltvExpiryDelta ?? 40
	};
};

/** How long the engine keeps the record of a payment that ended, in seconds. */
const ENDED_PAYMENT_TTL = 86_400n;

interface FakePayment {
	paymentHash: Buffer;
	direction: unknown;
	status: unknown;
	preimage?: Buffer;
	failureReason?: string;
	/** Set on a payment in units, in the write that makes its record. */
	auxiliary?: true;
	metadata?: Record<string, string>;
}

export const fakeNode = (
	peers: FakePeer[] = [],
	now: () => bigint = (): bigint => 0n
): FakeNode => {
	const unreached = (): never => {
		throw new Error('not reached in this test');
	};
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	const { OUTGOING } = native.node.PaymentDirection;
	const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;
	const { OFFERED, RECEIVED } = native.channel.HtlcDirection;
	const HTLC = native.channel.HtlcState;
	/** When each ended payment was first seen ended, for what is forgotten. */
	const endedAt = new Map<string, bigint>();
	/** The HTLCs each asset payment went out as. */
	const went = new Map<string, FakeSent[]>();
	const ended = (record: FakePayment): boolean =>
		record.status === COMPLETED || record.status === FAILED;
	/** Whether the host sends every asset HTLC by the engine's path for parts. */
	const sendsInParts = (): boolean =>
		(node.hooks as { sendInParts?: unknown } | undefined)?.sendInParts === true;
	/** The parts of a payment still in their channels, not failed. */
	const outOf = (key: string): FakeSent[] =>
		(went.get(key) ?? []).filter(
			(sent) =>
				!sent.failed &&
				(
					node.channels.find((c) => c.info.channelId.equals(sent.channelId))
						?.state.htlcs as Map<string, FakeHtlc> | undefined
				)?.has(`offered-${sent.htlcId}`) === true
		);
	/**
	 * The info of a channel of the profile as the engine answers it: no
	 * unit balances, its HTLCs listed with their allocations, and the host
	 * record only when not empty. Throws for `profileInfoThrows`.
	 */
	const profileListing = (channel: FakeChannel): unknown => {
		if (node.profileInfoThrows) throw new Error('disk');
		const {
			localAssetBalance: _local,
			remoteAssetBalance: _remote,
			...info
		} = channel.info;
		return {
			...info,
			shortChannelId: Buffer.from(info.channelId.subarray(0, 8)),
			htlcs: [...(channel.state.htlcs as Map<string, FakeHtlc>).values()].map(
				(htlc) => ({
					htlcId: htlc.id,
					direction: htlc.direction === OFFERED ? 'offered' : 'received',
					paymentHash: htlc.paymentHash,
					wireAmountMsat: htlc.amountMsat,
					cltvExpiry: 0,
					auxiliaryAmount: htlc.auxiliaryAmount ?? 0n,
					customRecords: new Map(),
					...(htlc.allocations ? { allocations: htlc.allocations } : {}),
					...(htlc.hostRecord?.length ? { hostRecord: htlc.hostRecord } : {})
				})
			)
		};
	};
	/** Puts an HTLC this node offers in its channel, with the records the engine gives it. */
	const offer = (
		channel: FakeChannel,
		paymentHash: Buffer,
		payment: FakeAssetPayment
	): bigint => {
		const id = channel.info.nextLocalHtlcId;
		if (channel.info.kind === 'profile') {
			// As the engine: the units and the record ride the add, and the
			// HTLC carries no custom records.
			const given = {
				...(payment.allocations ? { allocations: payment.allocations } : {}),
				...(payment.hostRecord?.length
					? { hostRecord: payment.hostRecord }
					: {})
			};
			const listed = node.altersProfile?.(given) ?? given;
			(channel.state.htlcs as Map<string, FakeHtlc>).set(`offered-${id}`, {
				id,
				direction: OFFERED,
				state: HTLC.COMMITTED,
				paymentHash,
				amountMsat: payment.wireAmountMsat,
				customRecords: new Map(),
				auxiliaryAmount: (listed.allocations ?? []).reduce(
					(sum, item) => sum + item.units,
					0n
				),
				...listed
			});
			channel.info.nextLocalHtlcId = id + 1n;
			return id;
		}
		const records = node.dropsRecords
			? new Map<bigint, Buffer>()
			: (node.altersRecords?.(new Map(payment.customRecords)) ??
				new Map(payment.customRecords));
		(channel.state.htlcs as Map<string, FakeHtlc>).set(`offered-${id}`, {
			id,
			direction: OFFERED,
			state: HTLC.COMMITTED,
			paymentHash,
			amountMsat: payment.wireAmountMsat,
			customRecords: records,
			...(node.dropsRecords
				? {}
				: {
						auxiliaryAmount: lightning.sumAssetBalances(
							lightning.htlcFromCustomRecords(records).balances
						)
					})
		});
		channel.info.nextLocalHtlcId = id + 1n;
		return id;
	};
	/**
	 * The engine's path for a host that sets `sendInParts`: every asset HTLC
	 * is a part, a payment of one HTLC a set of one. Checked before anything
	 * is recorded, in the engine's order: the record (none for a payment
	 * paid, given up while a part is out, or pending with nothing out), the
	 * peer of the payment's first part, the total and the payment secret,
	 * the values of the parts out and this one within the total, the bound
	 * on the node's own asset HTLCs on the channel, the route's first hop,
	 * and the HTLC id. Then the part is recorded, joining the record while
	 * another part is out, and added.
	 */
	const sendPart = (
		args: unknown[],
		payment: FakeAssetPayment | undefined
	): unknown => {
		const route = args[0] as {
			hops: { pubkey: Buffer; amountToForwardMsat: bigint }[];
		};
		const paymentHash = args[1] as Buffer;
		const secret = args[3] as Buffer | undefined;
		const declared = args[4] as bigint | undefined;
		const key = paymentHash.toString('hex');
		if (node.answer === 'refuse') throw new Error('no route');
		const channel = node.channels.find(
			(c) => !!payment && c.info.channelId.equals(payment.channelId)
		);
		if (!payment || !channel)
			throw new Error('ASSET_CHANNEL_NEEDS_ASSET_PAYMENT');
		const id = channel.info.channelId;
		const hops = route.hops;
		const value = hops[hops.length - 1].amountToForwardMsat;
		const routeAmountMsat = hops[0].amountToForwardMsat;
		const total = declared ?? value;
		const prior = node.payments.get(key) as FakePayment | undefined;
		const out = outOf(key);
		if (
			prior?.status === COMPLETED ||
			(prior?.status === PENDING && !out.length)
		)
			throw new Error('the payment is in flight or paid');
		if (prior?.status === FAILED && out.length)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_UNSUPPORTED',
				id,
				'The asset payment was given up while a part of it is still out: a part may be sent once none is'
			);
		const joins = prior?.status === PENDING && out.length > 0;
		if (joins && prior!.metadata?._auxiliaryPeer !== channel.info.peerPubkey)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_ROUTE_REQUIRED',
				id,
				'Every part of an asset payment leaves over an asset channel of the peer of its first'
			);
		if (declared !== undefined && declared > value && !secret)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_INVALID',
				id,
				'A part of an asset payment needs the payment secret, which carries its total'
			);
		if (total < value)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_INVALID',
				id,
				'The total of an asset payment is below what this HTLC is worth'
			);
		if (joins && prior!.metadata?._auxiliaryPartsTotalMsat !== total.toString())
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_INVALID',
				id,
				'A part of an asset payment declares another total than the parts out'
			);
		const valuesOut = out.reduce((sum, sent) => sum + sent.amountMsat, 0n);
		if (valuesOut + value > total)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_INVALID',
				id,
				`The parts out and this one would be worth ${valuesOut + value} msat, more than the total of ${total} msat the payment declares`
			);
		// As the engine counts them: offered, and pending or committed.
		const offered = [
			...(channel.state.htlcs as Map<string, FakeHtlc>).entries()
		].filter(
			([name, htlc]) =>
				name.startsWith('offered-') &&
				(htlc.state === HTLC.PENDING || htlc.state === HTLC.COMMITTED)
		).length;
		if (offered >= MAX_OFFERED_ASSET_HTLCS)
			throw auxiliaryPaymentError(
				'ASSET_HTLC_LIMIT_REACHED',
				id,
				`This node has ${offered} asset HTLCs of its own open on the channel and offers no more than ${MAX_OFFERED_ASSET_HTLCS} at once: the payment can be sent once one of them has ended`
			);
		if (hops[0].pubkey.toString('hex') !== channel.info.peerPubkey)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_CHANNEL_MISMATCH',
				id,
				"The asset payment's channel is not an asset channel to the route's first hop"
			);
		if (
			payment.expectedHtlcId !== undefined &&
			payment.expectedHtlcId !== channel.info.nextLocalHtlcId
		)
			throw auxiliaryPaymentError(
				'ASSET_PAYMENT_CIRCUIT_CHANGED',
				id,
				`The asset payment was prepared for HTLC ${payment.expectedHtlcId} and the channel's next is ${channel.info.nextLocalHtlcId}`
			);
		// Recorded before the add, joining the record while a part is out.
		const record: FakePayment = joins
			? prior!
			: {
					paymentHash,
					direction: OUTGOING,
					status: PENDING,
					auxiliary: true,
					metadata: {
						_auxiliaryChannelId: id.toString('hex'),
						_auxiliaryPeer: channel.info.peerPubkey,
						_auxiliaryPartsTotalMsat: total.toString()
					}
				};
		const sent: FakeSent = {
			channelId: id,
			htlcId: channel.info.nextLocalHtlcId,
			amountMsat: value,
			routeAmountMsat,
			wireAmountMsat: payment.wireAmountMsat
		};
		node.payments.set(key, record);
		endedAt.delete(key);
		went.set(key, [...(went.get(key) ?? []), sent]);
		if (node.answer === 'not-admitted' || node.answer === 'fail') {
			// The channel refused it at the add: it leaves the record again,
			// which fails when no other part of the payment is out.
			went.set(
				key,
				(went.get(key) ?? []).filter((entry) => entry !== sent)
			);
			if (record.status === PENDING && !outOf(key).length) {
				record.status = FAILED;
				record.failureReason =
					'Local failure: could not add HTLC to the channel';
				endedAt.set(key, now());
			}
			throw auxiliaryPaymentError(
				'ASSET_HTLC_NOT_ADMITTED',
				id,
				'The channel did not take the HTLC: the peer accepts no more HTLCs. Nothing of it was sent'
			);
		}
		offer(channel, paymentHash, payment);
		if (node.answer === 'lose') throw new Error('the socket closed');
		return { ...record };
	};
	let made = 0;
	const received = new Map<string, bigint>();
	const { INCOMING } = native.node.PaymentDirection;
	/** The sets the engine is collecting, by payment hash. */
	const collecting = new Map<string, FakeSet>();
	/** The HTLCs this node received that settled, by channel and id, for a loss on the chain. */
	const settledHere = new Map<
		string,
		{ channel: FakeChannel; entry: FakeHtlc }
	>();
	const circuitOf = (channel: FakeChannel, htlcId: bigint): string =>
		`${channel.info.channelId.toString('hex')}:${htlcId}`;
	const unitsOf = (records: Map<bigint, Buffer>): bigint | undefined =>
		lightning.hasAssetHtlcRecords(records)
			? lightning.sumAssetBalances(
					lightning.htlcFromCustomRecords(records).balances
				)
			: undefined;
	type Accepted = { channel: FakeChannel; htlcId: bigint; value: bigint };
	const acceptedOf = (set: FakeSet | undefined): Accepted[] =>
		(set?.parts ?? []).map((part) => ({
			channel: part.channel,
			htlcId: part.htlc.htlcId,
			value: part.value
		}));
	/**
	 * What the onion says an HTLC delivers: what the test gave, or what a
	 * payer that pays with one HTLC declares, the face of the engine's
	 * invoice of the hash or the wire amount for a hash it has no invoice of.
	 */
	const declaredOf = (htlc: FakeIncoming): bigint => {
		const kept = node.invoices.get(htlc.paymentHash.toString('hex'));
		return (
			htlc.declaredMsat ??
			(kept && !kept.removed ? kept.amountMsat : undefined) ??
			htlc.wireAmountMsat
		);
	};
	/**
	 * Whether this node is paying a payment hash, as the engine reads it: it
	 * holds an outgoing payment record of the hash, or an HTLC of the hash it
	 * offered on any channel.
	 */
	const paying = (paymentHash: Buffer): boolean =>
		(node.payments.get(paymentHash.toString('hex')) as FakePayment | undefined)
			?.direction === OUTGOING ||
		node.channels.some((channel) =>
			[
				...((
					channel.state.htlcs as Map<string, FakeHtlc> | undefined
				)?.values() ?? [])
			].some(
				(entry) =>
					entry.direction === OFFERED && entry.paymentHash.equals(paymentHash)
			)
		);
	/**
	 * What the engine makes of an HTLC that ends here before it reads the
	 * invoice, in its order. An HTLC without units on an asset channel of a
	 * hash this node is paying is refused before the provider is asked.
	 * Then the provider is asked: a throw refuses the HTLC, and so do
	 * `undefined` for an HTLC that carries units, a value that is not a
	 * bigint above 0 within 64 bits, and `undefined` for an HTLC on an asset
	 * channel. An engine attached without the hook refuses whatever carries
	 * units or comes over an asset channel, and one with no provider at all
	 * asks nothing. Returns the provider's value, `undefined` for an HTLC it
	 * said is not its own.
	 */
	const valued = (
		channel: FakeChannel,
		htlc: FakeIncoming & { htlcId: bigint },
		accepted: readonly Accepted[]
	): bigint | undefined => {
		const hooks = node.hooks;
		if (!hooks) return undefined;
		const carries = unitsOf(htlc.customRecords ?? new Map()) !== undefined;
		const onAssetChannel = channel.state.auxiliaryState !== undefined;
		if (onAssetChannel && !carries && paying(htlc.paymentHash))
			throw new Error(
				'an HTLC without units on an asset channel is never taken for a payment hash this node is paying'
			);
		if (!hooks.valueIncomingHtlc) {
			if (carries || onAssetChannel)
				throw new Error('asset payment valuation is unavailable');
			return undefined;
		}
		const answer: unknown = hooks.valueIncomingHtlc(
			contextOf(channel, htlc, accepted) as never
		);
		if (answer === undefined) {
			if (carries)
				throw new Error('an HTLC that carries asset units was not valued');
			if (onAssetChannel)
				throw new Error(
					'an HTLC of an asset channel is not one the host knows'
				);
			return undefined;
		}
		if (typeof answer !== 'bigint' || answer <= 0n || answer > U64_MAX)
			throw new Error('invalid asset payment valuation');
		return answer;
	};
	const contextOf = (
		channel: FakeChannel,
		htlc: FakeIncoming & { htlcId: bigint },
		accepted: readonly Accepted[] = []
	): Record<string, unknown> => {
		const records = htlc.customRecords ?? new Map<bigint, Buffer>();
		const units = unitsOf(records);
		const key = htlc.paymentHash.toString('hex');
		const kept = node.invoices.get(key);
		const invoice = kept && !kept.removed ? kept : undefined;
		return {
			state: channel.state,
			peerPubkey: channel.info.peerPubkey,
			channelId: channel.info.channelId,
			htlcId: htlc.htlcId,
			paymentHash: htlc.paymentHash,
			wireAmountMsat: htlc.wireAmountMsat,
			...(units === undefined ? {} : { auxiliaryAmount: units }),
			customRecords: records,
			// The onion's own figures: what this HTLC delivers, and the
			// payment's total when the payer declared one.
			hopPayload: {
				amountToForwardMsat: declaredOf(htlc),
				...(htlc.totalMsat === undefined ? {} : { totalMsat: htlc.totalMsat })
			},
			isFinalHop: true,
			// The other parts of the set still committed, each at the value
			// the provider gave it.
			acceptedHtlcs: accepted
				.filter(
					(part) =>
						circuitOf(part.channel, part.htlcId) !==
						circuitOf(channel, htlc.htlcId)
				)
				.map((part) => ({
					channelId: part.channel.info.channelId,
					htlcId: part.htlcId,
					amountMsat: part.value
				})),
			// The engine's record of the invoice of the hash, when it has one.
			...(invoice
				? {
						invoice: {
							paymentHash: key,
							bolt11: invoice.bolt11,
							amountMsat: invoice.amountMsat,
							hold: invoice.hold === true
						}
					}
				: {})
		};
	};
	/** Puts a received HTLC in its channel. */
	const keepReceived = (
		channel: FakeChannel,
		htlc: FakeIncoming & { htlcId: bigint }
	): void => {
		const records = htlc.customRecords ?? new Map<bigint, Buffer>();
		const units = unitsOf(records);
		(channel.state.htlcs as Map<string, FakeHtlc>).set(
			`received-${htlc.htlcId}`,
			{
				id: htlc.htlcId,
				direction: RECEIVED,
				paymentHash: htlc.paymentHash,
				amountMsat: htlc.wireAmountMsat,
				customRecords: records,
				...(units === undefined ? {} : { auxiliaryAmount: units })
			}
		);
	};
	/**
	 * Tells the provider a received HTLC ended, as the engine tells it: only
	 * of one that carries units on an asset channel.
	 */
	const resolved = (
		channel: FakeChannel,
		entry: FakeHtlc,
		outcome: 'fulfilled' | 'failed',
		more: { preimageRevealed?: true } = {}
	): void => {
		if (entry.auxiliaryAmount === undefined || !channel.state.auxiliaryState)
			return;
		node.hooks?.onHtlcResolved?.({
			htlcId: entry.id,
			direction: RECEIVED,
			paymentHash: entry.paymentHash,
			auxiliaryAmount: entry.auxiliaryAmount,
			customRecords: entry.customRecords,
			outcome,
			...more,
			state: channel.state as never,
			peerPubkey: channel.info.peerPubkey,
			channelId: channel.info.channelId
		});
	};
	/** Fails back a received HTLC still in its channel, and tells the provider of one with units. */
	const failReceived = (channel: FakeChannel, htlcId: bigint): void => {
		const htlcs = channel.state.htlcs as Map<string, FakeHtlc>;
		const entry = htlcs.get(`received-${htlcId}`);
		if (!entry) return;
		htlcs.delete(`received-${htlcId}`);
		resolved(channel, entry, 'failed');
	};
	/**
	 * Settles a received HTLC: the invoice, the payment and the balances,
	 * then the provider told of one with units. One without units moves
	 * what it carries, in bitcoin, to this node's side of the channel.
	 */
	const settle = (channel: FakeChannel, htlcId: bigint): void => {
		const htlcs = channel.state.htlcs as Map<string, FakeHtlc>;
		const entry = htlcs.get(`received-${htlcId}`);
		if (!entry) throw new Error('the channel holds no such HTLC');
		htlcs.delete(`received-${htlcId}`);
		const key = entry.paymentHash.toString('hex');
		node.invoices.get(key)!.settledAt = Number(now());
		node.payments.set(key, {
			paymentHash: entry.paymentHash,
			direction: INCOMING,
			status: COMPLETED
		});
		endedAt.set(key, now());
		if (entry.auxiliaryAmount === undefined) {
			channel.info.localBalanceMsat += entry.amountMsat;
			channel.info.remoteBalanceMsat -= entry.amountMsat;
		}
		channel.info.localAssetBalance += entry.auxiliaryAmount ?? 0n;
		channel.info.remoteAssetBalance -= entry.auxiliaryAmount ?? 0n;
		settledHere.set(circuitOf(channel, htlcId), { channel, entry });
		resolved(channel, entry, 'fulfilled');
	};
	/**
	 * Settles the set of `key` once the values of its parts reach the total
	 * it declares: its records first, then every part, each told to the
	 * provider in the order it came in.
	 */
	const completeSet = (key: string): void => {
		const set = collecting.get(key);
		if (
			!set ||
			set.parts.reduce((sum, part) => sum + part.value, 0n) < set.totalMsat
		)
			return;
		collecting.delete(key);
		for (const part of set.parts) settle(part.channel, part.htlc.htlcId);
	};
	const node: FakeNode = {
		peers,
		channels: [] as FakeChannel[],
		payments: new Map<string, unknown>(),
		closed: [] as unknown[][],
		sends: [] as unknown[][],
		invoiceCalls: [] as Record<string, unknown>[],
		invoices: new Map<string, FakeInvoice>(),
		answer: 'take',
		receiveHtlc: (channel, incoming) => {
			const scope = channel.info.channelId.toString('hex');
			const htlcId = received.get(scope) ?? 0n;
			received.set(scope, htlcId + 1n);
			const htlc = { ...incoming, htlcId };
			const key = htlc.paymentHash.toString('hex');
			const set = collecting.get(key);
			const plain = unitsOf(htlc.customRecords ?? new Map()) === undefined;
			// A throw here fails the HTLC, as in the engine.
			const value = valued(channel, htlc, acceptedOf(set));
			const invoice = node.invoices.get(key);
			if (!invoice || invoice.settledAt || invoice.removed)
				throw new Error('incorrect_or_unknown_payment_details');
			// What the HTLC carries, at the provider's value where it gave one.
			const amount = value ?? htlc.wireAmountMsat;
			// An HTLC without units counts for what its onion declares it
			// delivers, which what it carries must cover.
			const declared = declaredOf(htlc);
			if (plain && amount < declared)
				throw new Error('final_incorrect_htlc_amount');
			const worth = plain ? declared : amount;
			const total = htlc.totalMsat;
			// A total below its own part contradicts itself.
			if (total !== undefined && total < worth)
				throw new Error('final_incorrect_htlc_amount');
			// The total claimed lies between the invoice and twice it, and
			// the HTLC carries no more than twice it.
			const claimed = total ?? worth;
			if (
				claimed < invoice.amountMsat ||
				claimed > invoice.amountMsat * 2n ||
				amount > invoice.amountMsat * 2n
			)
				throw new Error('incorrect_or_unknown_payment_details');
			// A plain part never joins a set of parts with units, nor the reverse.
			if (set && (set.plain === true) !== plain)
				throw new Error('incorrect_or_unknown_payment_details');
			if (plain) {
				// Collected as the engine collects any ordinary payment in
				// parts, from any peer, but for a hold invoice, whose HTLCs
				// are each held until settled or failed back.
				if (invoice.hold || total === undefined || total <= worth) {
					keepReceived(channel, htlc);
					return { htlcId, value };
				}
				if (set && set.totalMsat !== total)
					throw new Error('incorrect_or_unknown_payment_details');
				keepReceived(channel, htlc);
				const collected: FakeSet = set ?? {
					peer: channel.info.peerPubkey,
					totalMsat: total,
					plain: true,
					parts: []
				};
				collected.parts.push({ channel, htlc, value: worth });
				collecting.set(key, collected);
				completeSet(key);
				return { htlcId, value };
			}
			const part = set !== undefined || (total !== undefined && total > worth);
			if (!part) {
				keepReceived(channel, htlc);
				return { htlcId, value };
			}
			// A part is collected only by a node whose host collects them,
			// never for a hold invoice, only with a declared total, and only
			// from the peer of the set's first part under the total it
			// declared.
			const collects =
				(node.hooks as { receiveInParts?: unknown } | undefined)
					?.receiveInParts === true;
			if (
				!collects ||
				invoice.hold ||
				total === undefined ||
				(set &&
					(set.peer !== channel.info.peerPubkey || set.totalMsat !== total))
			)
				throw new Error('incorrect_or_unknown_payment_details');
			keepReceived(channel, htlc);
			const collected: FakeSet = set ?? {
				peer: channel.info.peerPubkey,
				totalMsat: total,
				parts: []
			};
			collected.parts.push({ channel, htlc, value: worth });
			collecting.set(key, collected);
			completeSet(key);
			return { htlcId, value };
		},
		incomingContext: (channel, htlc, accepted = []) =>
			contextOf(channel, htlc, accepted),
		recollect: (paymentHash, reverse = false) => {
			const key = paymentHash.toString('hex');
			const set = collecting.get(key);
			if (!set) return [];
			const order = reverse ? [...set.parts].reverse() : [...set.parts];
			const before: Accepted[] = [];
			const values: (bigint | undefined)[] = [];
			for (const part of order) {
				let value: bigint | undefined;
				try {
					value = valued(part.channel, part.htlc, before);
				} catch (error) {
					// Failed back: out of the set and out of its channel.
					set.parts.splice(set.parts.indexOf(part), 1);
					if (!set.parts.length) collecting.delete(key);
					failReceived(part.channel, part.htlc.htlcId);
					throw error;
				}
				// A plain part counts for what its onion declares, whatever it
				// is valued at.
				part.value = set.plain
					? declaredOf(part.htlc)
					: (value ?? part.htlc.wireAmountMsat);
				before.push({
					channel: part.channel,
					htlcId: part.htlc.htlcId,
					value: part.value
				});
				values.push(value);
			}
			completeSet(key);
			return values;
		},
		settleReceived: (channel, htlcId): void => settle(channel, htlcId),
		failReceivedHtlc: (channel, htlcId): void => {
			const htlcs = channel.state.htlcs as Map<string, FakeHtlc>;
			if (!htlcs.has(`received-${htlcId}`))
				throw new Error('the channel holds no such HTLC');
			failReceived(channel, htlcId);
		},
		loseReceived: (channel, htlcId): void => {
			const htlcs = channel.state.htlcs as Map<string, FakeHtlc>;
			const circuit = circuitOf(channel, htlcId);
			const held = htlcs.get(`received-${htlcId}`);
			const entry = held ?? settledHere.get(circuit)?.entry;
			if (!entry) throw new Error('the channel holds no such HTLC');
			const key = entry.paymentHash.toString('hex');
			if (held) {
				// The node had decided to settle it and signed its claim: the
				// preimage left the node.
				htlcs.delete(`received-${htlcId}`);
				const invoice = node.invoices.get(key);
				if (invoice && !invoice.settledAt) invoice.settledAt = Number(now());
			} else {
				settledHere.delete(circuit);
				// What it brought goes back to the payer with it: its units, or
				// for one without units, the bitcoin it carried.
				if (entry.auxiliaryAmount === undefined) {
					channel.info.localBalanceMsat -= entry.amountMsat;
					channel.info.remoteBalanceMsat += entry.amountMsat;
				}
				channel.info.localAssetBalance -= entry.auxiliaryAmount ?? 0n;
				channel.info.remoteAssetBalance += entry.auxiliaryAmount ?? 0n;
			}
			// The record stays COMPLETED while any part of it was received.
			if (
				![...settledHere.values()].some(({ entry: other }) =>
					other.paymentHash.equals(entry.paymentHash)
				)
			) {
				node.payments.set(key, {
					paymentHash: entry.paymentHash,
					direction: INCOMING,
					status: FAILED,
					failureReason: 'taken back on the chain'
				});
				endedAt.set(key, now());
			}
			resolved(channel, entry, 'failed', { preimageRevealed: true });
		},
		endHtlc: (channel, htlcId, outcome, more = {}): void => {
			const htlcs = channel.state.htlcs as Map<string, FakeHtlc>;
			const entry = htlcs.get(`offered-${htlcId}`);
			if (!entry) throw new Error('the channel holds no such HTLC');
			htlcs.delete(`offered-${htlcId}`);
			const key = entry.paymentHash.toString('hex');
			const record = node.payments.get(key) as FakePayment | undefined;
			if (record?.metadata?._auxiliaryPartsTotalMsat !== undefined) {
				// A payment sent by the engine's path for parts: the first part
				// that settles completes it, also once a cancel gave it up, and
				// it fails when the last part out ends without paying. A part
				// that fails after it completed changes nothing of it.
				if (outcome === 'fulfilled') {
					if (record.status !== COMPLETED) {
						record.status = COMPLETED;
						record.preimage = more.preimage;
						delete record.failureReason;
						endedAt.set(key, now());
					}
				} else {
					const sent = (went.get(key) ?? []).find(
						(item) =>
							item.channelId.equals(channel.info.channelId) &&
							item.htlcId === htlcId
					);
					if (sent) sent.failed = true;
					if (record.status === PENDING && !outOf(key).length) {
						record.status = FAILED;
						record.failureReason = more.failureReason ?? 'temporary';
						endedAt.set(key, now());
					}
				}
			} else if (record && record.status === PENDING) {
				record.status = outcome === 'fulfilled' ? COMPLETED : FAILED;
				if (outcome === 'fulfilled') record.preimage = more.preimage;
				else record.failureReason = more.failureReason ?? 'temporary';
				endedAt.set(key, now());
			}
			if (channel.info.kind === 'profile') {
				// As the engine: the outcome of a profile HTLC carries its
				// allocations, and no custom records or channel state.
				node.hooks?.onHtlcResolved?.({
					htlcId,
					direction: OFFERED,
					paymentHash: entry.paymentHash,
					auxiliaryAmount: entry.auxiliaryAmount ?? 0n,
					...(entry.allocations ? { allocations: entry.allocations } : {}),
					outcome,
					peerPubkey: channel.info.peerPubkey,
					channelId: channel.info.channelId
				} as never);
				return;
			}
			if (outcome === 'fulfilled') {
				channel.info.localAssetBalance -= entry.auxiliaryAmount ?? 0n;
				channel.info.remoteAssetBalance += entry.auxiliaryAmount ?? 0n;
			}
			node.hooks?.onHtlcResolved?.({
				htlcId,
				direction: OFFERED,
				paymentHash: entry.paymentHash,
				auxiliaryAmount: entry.auxiliaryAmount ?? 0n,
				customRecords: entry.customRecords,
				outcome,
				state: channel.state as never,
				peerPubkey: channel.info.peerPubkey,
				channelId: channel.info.channelId
			});
		},
		registerRawCustomMessageTypes: (): (() => void) => () => undefined,
		sendRawCustomMessage: (): void => undefined,
		on: (event: string, listener: (...args: unknown[]) => void): void => {
			listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
		},
		off: (event: string, listener: (...args: unknown[]) => void): void => {
			listeners.get(event)?.delete(listener);
		},
		emit: (event: string, ...args: unknown[]): void => {
			for (const listener of [...(listeners.get(event) ?? [])])
				listener(...args);
		},
		listening: (event: string): number => listeners.get(event)?.size ?? 0,
		getNodeId: (): string => KEY.toString('hex'),
		// The engine names a network by its address prefix.
		getNodeInfo: (): { network: string } => ({
			network:
				native.invoice.Network[
					jointNetwork().name === 'mainnet' ? 'MAINNET' : 'REGTEST'
				]
		}),
		getCurrentBlockHeight: (): number => 100,
		canProveBlocks: (): boolean => jointNetwork().name === 'mainnet',
		// As the engine lists them: each channel with its peer.
		listChannels: (): { channelId: Buffer; peerPubkey: string }[] =>
			node.channels.map((channel) => ({
				channelId: channel.info.channelId,
				peerPubkey: channel.info.peerPubkey
			})),
		listPeers: (): FakePeer[] => node.peers,
		getRawChannel: (id: Buffer): unknown => {
			const found = node.channels.find((c) => c.info.channelId.equals(id));
			// An engine says what a side can still add in HTLCs. A fake
			// channel says it once a test gave it the figure.
			const spendable = (found as { spendableMsat?: bigint } | undefined)
				?.spendableMsat;
			return found && found.info.kind !== 'profile'
				? {
						getFullState: () => found.state,
						getFundingPubkeys: () => undefined,
						...(spendable === undefined
							? {}
							: { getSpendableOutboundMsat: (): bigint => spendable })
					}
				: null;
		},
		getPeerCustomRecords: (peer: string): Map<bigint, Buffer> => {
			const here = node.peers.find((item) => item.pubkey === peer);
			return here ? (here.records ?? peerFormat()) : new Map();
		},
		// As the engine: no asset view of an ordinary channel.
		getAuxiliaryChannelInfo: (id: Buffer): unknown => {
			node.infoReads?.push(id.toString('hex'));
			const profile = node.channels.find(
				(c) => c.info.kind === 'profile' && c.info.channelId.equals(id)
			);
			if (profile) return profileListing(profile);
			return node.channels.find(
				(c) => c.info.channelId.equals(id) && c.state.auxiliaryState
			)?.info;
		},
		getAuxiliaryHtlcMode: (peer: string): string => {
			if (!node.peers.some((item) => item.pubkey === peer))
				throw new Error('peer is not connected');
			// As the engine: it offers no fixed HTLC outputs, so a channel
			// is one the host allowed the tapd form of signatures for.
			if (node.hooks?.allowLegacyHtlcSignatures?.(peer) !== true)
				throw new Error(
					'New asset channels require fixed HTLC outputs or explicit peer compatibility'
				);
			return 'legacy';
		},
		openAuxiliaryChannel: unreached,
		setAuxiliaryFundingData: (): void => undefined,
		fundAuxiliaryChannel: unreached,
		getChannelMonitorState: (): undefined => undefined,
		getPayment: (hash: Buffer): unknown => {
			const key = hash.toString('hex');
			const record = node.payments.get(key) as FakePayment | undefined;
			if (!record || !ended(record)) {
				endedAt.delete(key);
				return record;
			}
			// As the engine: a payment that ended is forgotten a day later.
			const since = endedAt.get(key) ?? now();
			endedAt.set(key, since);
			if (now() - since < ENDED_PAYMENT_TTL) return record;
			node.payments.delete(key);
			endedAt.delete(key);
			went.delete(key);
			return undefined;
		},
		getAuxiliaryPaymentHtlcs: (hash: Buffer): unknown[] => {
			const key = hash.toString('hex');
			if (!node.getPayment(hash)) return [];
			return (went.get(key) ?? []).map((sent) => {
				const entry = (
					node.channels.find((c) => c.info.channelId.equals(sent.channelId))
						?.state.htlcs as Map<string, FakeHtlc> | undefined
				)?.get(`offered-${sent.htlcId}`);
				// As the engine: each part is listed with what it is worth for as
				// long as the payment's record is in memory, and with what it
				// carries only while the HTLC is in its channel. A part sent by
				// the path for parts also with what its route asked its first
				// hop to carry, its carrier, and whether it failed.
				return {
					channelId: sent.channelId,
					htlcId: sent.htlcId,
					amountMsat: sent.amountMsat,
					...(sent.routeAmountMsat === undefined
						? {}
						: {
								routeAmountMsat: sent.routeAmountMsat,
								wireAmountMsat: sent.wireAmountMsat
							}),
					...(sent.failed ? { failed: true } : {}),
					...(entry
						? {
								htlc: {
									htlcId: entry.id,
									direction: 'offered',
									paymentHash: entry.paymentHash,
									wireAmountMsat: entry.amountMsat,
									cltvExpiry: 0,
									...(entry.auxiliaryAmount === undefined
										? {}
										: { auxiliaryAmount: entry.auxiliaryAmount }),
									customRecords: new Map(entry.customRecords),
									...(entry.allocations
										? { allocations: entry.allocations }
										: {}),
									...(entry.hostRecord ? { hostRecord: entry.hostRecord } : {})
								}
							}
						: {})
				};
			});
		},
		getInvoice: (hash: string): unknown => {
			const invoice = node.invoices.get(hash);
			return invoice && !invoice.removed ? invoice : null;
		},
		listInvoices: (): unknown[] =>
			[...node.invoices]
				.filter(([, invoice]) => !invoice.removed)
				.map(([paymentHash, invoice]) => ({ paymentHash, ...invoice })),
		queryAuxiliaryRoute: (): null => null,
		// As the engine: the invoice is its own from here on, with a preimage
		// it will reveal to whatever HTLC is worth the face.
		createInvoice: (params: {
			amountMsat: bigint;
			description?: string;
			expiry?: number;
			minFinalCltvExpiry?: number;
			extraRoutingHints?: native.invoice.IRoutingHintHop[][];
			assetInvoice?: unknown;
			hold?: boolean;
		}): unknown => {
			node.invoiceCalls.push({ ...params });
			const { Feature, FeatureFlags } = native.features;
			// An object makes an asset invoice; left out, null or false, the
			// invoice is made as any other.
			const assetInvoice =
				params.assetInvoice !== undefined &&
				params.assetInvoice !== null &&
				params.assetInvoice !== false;
			// As the engine: refused before anything is kept.
			if (
				assetInvoice &&
				(typeof params.assetInvoice !== 'object' ||
					Array.isArray(params.assetInvoice))
			)
				throw auxiliaryInvoiceError(
					'ASSET_INVOICE_INVALID',
					'assetInvoice',
					'An asset invoice takes an object of terms'
				);
			const inParts = assetInvoice
				? (params.assetInvoice as { inParts?: unknown }).inParts
				: undefined;
			if (inParts !== undefined && typeof inParts !== 'boolean')
				throw auxiliaryInvoiceError(
					'ASSET_INVOICE_INVALID',
					'assetInvoice',
					'inParts of an asset invoice is a boolean'
				);
			// As the engine: an asset invoice offers basic_mpp only where its
			// parts can be collected. The host collects them
			// (receiveInParts), it is no hold invoice, every hint ends at one
			// peer, that peer's asset channels that take HTLCs hold two at
			// once toward this node (each the fewer of the HTLCs this node and
			// the peer accept), and the host did not pass inParts: false.
			const ends = new Set(
				(params.extraRoutingHints ?? []).map((hint) =>
					hint[hint.length - 1].pubkey.toString('hex')
				)
			);
			const heldAtOnce = (peer: string): number =>
				node.channels
					.filter(
						(channel) =>
							channel.info.peerPubkey === peer &&
							!!channel.state.auxiliaryState &&
							channel.info.state === 'NORMAL'
					)
					.reduce((sum, channel) => {
						const accepts = (config: unknown): number =>
							(config as { maxAcceptedHtlcs: number }).maxAcceptedHtlcs;
						return (
							sum +
							Math.min(
								accepts(channel.state.localConfig),
								accepts(channel.state.remoteConfig)
							)
						);
					}, 0);
			const offersParts =
				assetInvoice &&
				inParts !== false &&
				!params.hold &&
				(node.hooks as { receiveInParts?: unknown } | undefined)
					?.receiveInParts === true &&
				ends.size === 1 &&
				heldAtOnce([...ends][0]) >= 2;
			// As the engine: an ordinary invoice has a hint for each ordinary
			// channel that takes HTLCs, and an asset invoice only the hints
			// it is given.
			const routingHints = [
				...(assetInvoice
					? []
					: node.channels
							.filter(
								(channel) =>
									!channel.state.auxiliaryState &&
									channel.info.state === 'NORMAL' &&
									Buffer.isBuffer(channel.state.shortChannelId)
							)
							.map((channel) => [ordinaryHint(channel)])),
				...(params.extraRoutingHints ?? [])
			];
			// TLV onion and payment secret required, and basic_mpp offered on
			// an ordinary invoice, and on an asset invoice by the rule above.
			const featureBits = FeatureFlags.empty();
			featureBits.setCompulsory(Feature.TLV_ONION);
			featureBits.setCompulsory(Feature.PAYMENT_SECRET);
			if (!assetInvoice || offersParts)
				featureBits.setOptional(Feature.BASIC_MPP);
			const preimage = Buffer.alloc(32, 0xa0 + ++made);
			const paymentHash = createHash('sha256').update(preimage).digest();
			const paymentSecret = Buffer.alloc(32, 7);
			const bolt11 = native.invoice.encode({
				network: native.invoice.Network.REGTEST,
				amountMsat: params.amountMsat,
				timestamp: Number(now()),
				paymentHash,
				paymentSecret,
				description: params.description ?? '',
				expiry: params.expiry ?? 3600,
				minFinalCltvExpiry: params.minFinalCltvExpiry ?? 18,
				routingHints: routingHints.length ? routingHints : undefined,
				featureBits,
				privateKey: ONE
			});
			node.invoices.set(paymentHash.toString('hex'), {
				bolt11,
				description: params.description ?? '',
				amountMsat: params.amountMsat,
				preimage,
				...(params.hold ? { hold: true } : {})
			});
			return { bolt11, paymentHash, paymentSecret };
		},
		// The engine's own call: the asset side of a payment is the trailing
		// options object, and nothing else carries it.
		sendPaymentToRoute: (...args: unknown[]): unknown => {
			node.sends.push(args);
			const paymentHash = args[1] as Buffer;
			const payment = (args[8] as { assetPayment?: FakeAssetPayment })
				?.assetPayment;
			if (sendsInParts()) return sendPart(args, payment);
			const key = paymentHash.toString('hex');
			const prior = node.payments.get(key) as FakePayment | undefined;
			if (prior && prior.status !== FAILED)
				throw new Error('the payment is in flight or paid');
			if (node.answer === 'refuse') throw new Error('no route');
			const channel = node.channels.find(
				(c) => !!payment && c.info.channelId.equals(payment.channelId)
			);
			if (!payment || !channel)
				throw new Error('ASSET_CHANNEL_NEEDS_ASSET_PAYMENT');
			if (
				payment.expectedHtlcId !== undefined &&
				payment.expectedHtlcId !== channel.info.nextLocalHtlcId
			)
				throw Object.assign(new Error('the circuit moved'), {
					auxiliaryAdmissionRejected: true
				});
			const refused = node.answer === 'fail' || node.answer === 'not-admitted';
			const record: FakePayment = {
				paymentHash,
				direction: OUTGOING,
				status: refused ? FAILED : PENDING,
				auxiliary: true,
				...(refused ? { failureReason: 'no capacity' } : {}),
				metadata: {
					_auxiliaryChannelId: payment.channelId.toString('hex'),
					...(node.answer === 'not-admitted'
						? { _auxiliaryAdmissionRejected: 'true' }
						: {})
				}
			};
			node.payments.set(key, record);
			endedAt.delete(key);
			if (refused) {
				endedAt.set(key, now());
				return { ...record };
			}
			const id = offer(channel, paymentHash, payment);
			went.set(key, [
				...(went.get(key) ?? []),
				{
					channelId: channel.info.channelId,
					htlcId: id,
					amountMsat: payment.wireAmountMsat
				}
			]);
			if (node.answer === 'lose') throw new Error('the socket closed');
			return { ...record };
		},
		closeChannel: (...args: unknown[]): { ok: boolean } => {
			node.closed.push(['close', ...args]);
			return { ok: true };
		},
		forceCloseChannel: (...args: unknown[]): { ok: boolean } => {
			node.closed.push(['force', ...args]);
			return { ok: true };
		}
	};
	return node;
};
/** The same on the network that the engine calls `name`. */
export const nodeOn = (
	name: string,
	...given: Parameters<typeof fakeNode>
): FakeNode => {
	const [, prefix = name] =
		Object.entries(native.invoice.Network).find(
			([key]) => key === name.toUpperCase()
		) ?? [];
	return Object.assign(fakeNode(...given), {
		getNodeInfo: (): { network: string } => ({ network: prefix })
	});
};

/** The parts of an on-chain adapter the service is built over, with no chain. */
export const fakeWallet = (
	splitTree: mssmt.BranchVersion = madeTree()
): AssetLightningWallet => {
	const stores = tapfreighter.memoryFreighterStores();
	let index = 0;
	return {
		network: jointNetwork().name,
		keys: {
			deriveNextKey: async (family: number) => ({
				pubKey: KEY,
				locator: { family, index: index++ }
			})
		},
		anchor: {
			taprootInternalKey: async () => KEY,
			broadcast: async () => undefined
		},
		chain: { proveBlocksWith: () => undefined },
		stores,
		freighter: {
			splitTree,
			verifierContext: () =>
				splitTree === mssmt.BranchVersion.V1
					? { splitTreeActivationHeight: 1 }
					: {}
		},
		lock: tapgarden.storesLock(stores)
	} as unknown as AssetLightningWallet;
};

/**
 * A wallet for the conversion's passes (#2151 T4b4), on regtest: its chain
 * answers the tip `tip` and has the status and height reads the late
 * settle needs before its scope checks, and it lists in order each release
 * of a conversion's tags it is asked for (`dual-conversion/` and
 * `dual-conversion-cancel/` alike) and each status or height read.
 */
export const conversionWallet = (
	tip = 120
): { wallet: AssetLightningWallet; calls: string[] } => {
	const wallet = fakeWallet();
	const calls: string[] = [];
	(wallet as { chain: unknown }).chain = {
		currentHeight: async (): Promise<number> => tip,
		transactionStatus: async (): Promise<'absent'> => {
			calls.push('transactionStatus');
			return 'absent';
		},
		txBlockHeight: async (): Promise<number> => {
			calls.push('txBlockHeight');
			return 0;
		}
	};
	(
		wallet.anchor as { releaseFunding?(tag: string): Promise<void> }
	).releaseFunding = async (tag): Promise<void> => {
		if (tag.startsWith('dual-conversion')) calls.push('funding ' + tag);
	};
	const assets = wallet.stores.assets;
	const release = assets.releaseAssets!.bind(assets);
	assets.releaseAssets = async (tag): Promise<void> => {
		if (tag.startsWith('dual-conversion')) calls.push('assets ' + tag);
		await release(tag);
	};
	return { wallet, calls };
};

/**
 * The engine's revert of a released conversion (#2151 T4b4), as it tells
 * one before a start too: a conflict of this side's input 0 by default.
 */
export const conversionRevert = (
	o: Partial<IAssetConversionRevert> &
		Pick<IAssetConversionRevert, 'attempt' | 'finalDigest'>
): IAssetConversionRevert => ({
	channelId: 'cd'.repeat(32),
	peer: KEY.toString('hex'),
	cause: 'conflict',
	direction: 'to-asset',
	fundingTxid: 'ce'.repeat(32),
	fundingOutputIndex: 0,
	conflictTxid: 'cf'.repeat(32),
	conflictHeight: 110,
	inputIndex: 0,
	localInput: true,
	...o
});

/** The `revert/` row the member writes for `ctx` before a start, with the record it found. */
export const conversionRevertRow = (
	ctx: IAssetConversionRevert,
	record: 'present' | 'missing' | 'unreadable' | 'abandoned'
): Record<string, unknown> => ({
	version: 1,
	finalDigest: ctx.finalDigest,
	attempt: ctx.attempt.toString('hex'),
	channelId: ctx.channelId,
	peer: ctx.peer,
	cause: ctx.cause,
	direction: ctx.direction,
	fundingTxid: ctx.fundingTxid,
	fundingOutputIndex: ctx.fundingOutputIndex,
	conflictTxid: ctx.conflictTxid,
	conflictHeight: ctx.conflictHeight,
	inputIndex: ctx.inputIndex,
	localInput: ctx.localInput,
	record
});

/** A bound host with its service running over fakes, and what the tests watch. */
export interface Started {
	backend: FakeBackend;
	store: lightning.LightningStore;
	host: AssetLightningHost<unknown>;
	node: FakeNode;
	wallet: AssetLightningWallet;
	events: AssetLightningEvent[];
	errors: unknown[];
	clock: { now: bigint };
	service: AssetLightningService;
}

/** Call inside `withAssetEngine()`. */
export const startedService = (
	peers: FakePeer[] = [{ pubkey: KEY.toString('hex'), remoteInit: {} }],
	options: Partial<AssetLightningStartOptions> = {},
	/** What the host is made with, and its wallet to match. */
	made: Partial<
		Pick<
			AssetLightningHostOptions,
			'splitTreeActivationHeight' | 'assumeNegotiatedChannelConfig' | 'onError'
		>
	> = formatHeight()
): Started => {
	const backend = fakeBackend();
	const store = lightningStore(backend, 'tap/ln/');
	// One clock for the host, the service and the engine.
	const clock = { now: 1_000n };
	const host = createAssetLightningHost<unknown>({
		store,
		hrp: hrp(),
		// As a wallet that opens channels on an engine without fixed HTLC
		// outputs has to: the tapd form of signatures, with every peer.
		allowLegacyHtlcSignatures: (): boolean => true,
		now: (): bigint => clock.now,
		...made
	});
	const node = fakeNode(peers, () => clock.now);
	// The engine calls the provider it was attached with.
	node.hooks = host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig;
	host.attachment.bind(node);
	const events: AssetLightningEvent[] = [];
	const errors: unknown[] = [];
	const wallet = fakeWallet(
		proof.splitTreeToMake(made.splitTreeActivationHeight)
	);
	const service = host.start(wallet, {
		fetchProvenance: async (): Promise<never> => {
			throw new Error('not reached in this test');
		},
		now: (): bigint => clock.now,
		onEvent: (event): number => events.push(event),
		onError: (error): number => errors.push(error),
		...options
	});
	return { backend, store, host, node, wallet, events, errors, clock, service };
};

/**
 * The service's own collaborators, for a test to stand in for: the funding
 * controller and wallet, which need a peer and real assets to run, and the
 * payments, which need a route.
 */
export const innards = (
	service: AssetLightningService
): {
	funding: Record<string, unknown>;
	fundingWallet: Record<string, unknown>;
	payments: Record<string, unknown>;
} => service as never;

export const codeOf = (run: () => unknown): string | undefined => {
	try {
		run();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return undefined;
};

export const rejection = async (
	promise: Promise<unknown>
): Promise<string | undefined> => {
	try {
		await promise;
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
	return undefined;
};

export const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));

/** An invoice this wallet can pay with the funded asset, and what pays it. */
export interface Payable {
	channel: FakeChannel;
	invoice: string;
	preimage: Buffer;
	paymentHash: Buffer;
	/** The ID of a quote of the peer for the invoice, with its row for `payInvoice`. */
	quote(seed: number): Buffer;
	/** Pays under a quote made here, each call under one of its own. */
	pay(maxAssetAmount?: bigint): Promise<unknown>;
}

/** The fake node finds the one hop to the channel's peer, at no fee. */
const routes = (started: Started): void => {
	started.node.queryAuxiliaryRoute = (
		_channelId: Buffer,
		destination: Buffer,
		amount: bigint
	): unknown => ({
		hops: [
			{
				pubkey: destination,
				shortChannelId: Buffer.alloc(8, 1),
				amountToForwardMsat: amount,
				outgoingCltvValue: 118
			}
		],
		totalFeeMsat: 0n
	});
};

/** The terms of the routes `routesThrough` finds. */
export interface FakeRouteTerms {
	/**
	 * The most a route carries to the payee: an HTLC maximum on the way.
	 * Nothing above it is routed.
	 */
	limitMsat?: bigint;
	/** What the peer charges to forward a payment to a payee behind it. */
	feeBaseMsat?: bigint;
	feeProportionalMillionths?: bigint;
}

/** A route query the fake node was asked, as it was asked. */
export interface FakeRouteQuery {
	channelId: Buffer;
	destination: Buffer;
	amountMsat: bigint;
	maxAmountMsat: bigint;
}

/**
 * Makes the fake node find routes as the engine does, over the asset
 * channel it is given: none over a channel that is not an open asset
 * channel of the node, and none for more than `limitMsat`. A payment to the
 * channel's peer is one hop at no fee; one to a payee behind the peer is two
 * hops, the first asking the peer to carry the amount and its fee, which
 * must stay within the most the query allows. Returns the queries, in the
 * order they came.
 */
export const routesThrough = (
	started: Started,
	terms: FakeRouteTerms = {}
): FakeRouteQuery[] => {
	const asked: FakeRouteQuery[] = [];
	started.node.queryAuxiliaryRoute = (
		channelId: Buffer,
		destination: Buffer,
		amountMsat: bigint,
		maxAmountMsat: bigint,
		finalCltvDelta: number
	): unknown => {
		asked.push({ channelId, destination, amountMsat, maxAmountMsat });
		const channel = started.node.channels.find(
			(item) =>
				item.info.channelId.equals(channelId) &&
				(!!item.state.auxiliaryState || item.info.kind === 'profile') &&
				item.info.state === 'NORMAL'
		);
		if (!channel) return null;
		if (terms.limitMsat !== undefined && amountMsat > terms.limitMsat)
			return null;
		const peer = Buffer.from(channel.info.peerPubkey, 'hex');
		const scid = Buffer.alloc(8, channel.info.channelId[0]);
		if (destination.equals(peer))
			return {
				hops: [
					{
						pubkey: peer,
						shortChannelId: scid,
						amountToForwardMsat: amountMsat,
						outgoingCltvValue: finalCltvDelta
					}
				],
				totalFeeMsat: 0n
			};
		const fee =
			(terms.feeBaseMsat ?? 0n) +
			(amountMsat * (terms.feeProportionalMillionths ?? 0n)) / 1_000_000n;
		if (amountMsat + fee > maxAmountMsat) return null;
		return {
			hops: [
				{
					pubkey: peer,
					shortChannelId: scid,
					amountToForwardMsat: amountMsat + fee,
					outgoingCltvValue: finalCltvDelta + 40
				},
				{
					pubkey: destination,
					shortChannelId: Buffer.alloc(8, 0xee),
					amountToForwardMsat: amountMsat,
					outgoingCltvValue: finalCltvDelta
				}
			],
			totalFeeMsat: fee
		};
	};
	return asked;
};

/**
 * An invoice of the channel's peer for `units`, naming the quote this wallet
 * gave the peer under `quoteId` as a peer's wallet names it: by the alias of
 * the quote, in a hint that begins at this node.
 */
export const peerInvoice = (
	started: Started,
	quoteId: Buffer,
	units: bigint,
	seed: number,
	featureBits?: native.invoice.IInvoice['featureBits']
): { invoice: string; preimage: Buffer; paymentHash: Buffer } => {
	const preimage = Buffer.alloc(32, seed);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const scid = Buffer.alloc(8);
	scid.writeBigUInt64BE(rfq.quoteIdToScid(quoteId));
	routes(started);
	return {
		preimage,
		paymentHash,
		invoice: native.invoice.encode({
			network: native.invoice.Network.REGTEST,
			amountMsat: units * 1000n,
			timestamp: Number(started.clock.now),
			paymentHash,
			paymentSecret: Buffer.alloc(32, 7),
			description: 'a test',
			expiry: 2_592_000,
			minFinalCltvExpiry: 18,
			featureBits,
			routingHints: [
				[
					{
						pubkey: KEY,
						shortChannelId: scid,
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 40
					}
				]
			],
			privateKey: ONE
		})
	};
};

/**
 * Sets a started service up to pay an invoice for real: a channel funded
 * with the asset, a route, an invoice of the channel's peer, and a quote of
 * that peer in the quote book. One unit a satoshi, as two user wallets
 * agree. `units` is what the invoice comes to.
 */
export const payable = (
	started: Started,
	units = 25n,
	seed = 0x51
): Payable => {
	const peer = KEY.toString('hex');
	const channel =
		started.node.channels[0] ?? fakeChannel(1, peer, 'NORMAL', 50n);
	if (!started.node.channels.includes(channel))
		started.node.channels.push(channel);
	const preimage = Buffer.alloc(32, seed);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const amountMsat = units * 1000n;
	const invoice = native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat,
		timestamp: Number(started.clock.now),
		paymentHash,
		paymentSecret: Buffer.alloc(32, 7),
		description: 'a test',
		// Long enough to outlive what the engine remembers of a payment.
		expiry: 2_592_000,
		minFinalCltvExpiry: 18,
		privateKey: ONE
	});
	routes(started);
	const book = new lightning.QuoteBook(started.store, {
		now: (): bigint => started.clock.now
	});
	let next = 1;
	const quote = (id: number): Buffer => {
		const quoteId = Buffer.alloc(32, id);
		const expiry = started.clock.now + 600n;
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
		book.put(
			new rfq.QuoteSession(KEY, request, started.clock.now).receive(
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
				started.clock.now
			) as rfq.AcceptedQuote,
			'peer'
		);
		started.backend.set(
			'tap/ln/tap/channel/v1/pay-quote/' + quoteId.toString('hex'),
			JSON.stringify({
				invoice,
				asset: { assetId: FUNDED_ASSET.toString('hex') },
				channelId: channel.info.channelId.toString('hex'),
				paymentHash: paymentHash.toString('hex'),
				assetAmount: units.toString(),
				expiresAt: expiry.toString()
			})
		);
		return quoteId;
	};
	return {
		channel,
		invoice,
		preimage,
		paymentHash,
		quote,
		pay: (maxAssetAmount = units): Promise<unknown> =>
			started.service.payInvoice({
				quoteId: quote(next++),
				maxAssetAmount
			})
	};
};

/**
 * How a peer answers one quote request: an accept at `rate`, of no more
 * than `fill` where it is given (the accept's `maxInAsset`), with `odd`'s
 * records beside its own, or a reject with its code and message.
 */
export type FakeQuoteAnswer =
	| {
			rate: rfq.FixedPoint;
			fill?: bigint;
			odd?: { type: bigint; value: Buffer }[];
	  }
	| { reject: { code: number; message: string } };

/** Decides how a peer answers a request, by the request and the peer it was sent to. */
export type FakeQuoteAnswering = (
	request: rfq.QuoteRequest,
	peer: string
) => FakeQuoteAnswer | undefined;

/**
 * Makes the peer of the fake node answer quote requests, as a peer's RFQ
 * service does: an accept at the rate `rate()` gives, or a reject when it
 * gives none. Returns the requests it was sent. The price is held until the
 * expiry asked for, or until `held(request)` when given: an upstream peer
 * holds it until the expiry of its own price. `answer`, when given, decides
 * each request on its own: where it gives an answer that is the answer, and
 * where it gives none `rate()` decides.
 */
export const quotingPeer = (
	started: Started,
	rate: () => rfq.FixedPoint | undefined = (): rfq.FixedPoint => ({
		coefficient: 100_000_000n,
		scale: 0
	}),
	held: (request: rfq.QuoteRequest) => bigint = (request): bigint =>
		request.expiry,
	answer?: FakeQuoteAnswering
): rfq.QuoteRequest[] => {
	const asked: rfq.QuoteRequest[] = [];
	started.node.sendRawCustomMessage = (
		peer: string,
		type: number,
		payload: Buffer
	): void => {
		if (type !== rfq.RFQ_REQUEST_TYPE) return;
		const request = rfq.decodeRequest(payload);
		asked.push(request);
		const decided: FakeQuoteAnswer | undefined =
			answer?.(request, peer) ??
			((priced): FakeQuoteAnswer | undefined =>
				priced ? { rate: priced } : undefined)(rate());
		const accepted = decided && 'rate' in decided ? decided : undefined;
		const rejected =
			decided && 'reject' in decided ? decided.reject : undefined;
		const selling = request.transferType === rfq.TransferType.PayInvoice;
		setImmediate(() =>
			started.node.emit('raw-custom-message', {
				peerPubkey: peer,
				type: accepted ? rfq.RFQ_ACCEPT_TYPE : rfq.RFQ_REJECT_TYPE,
				payload: accepted
					? rfq.encodeAccept({
							version: 1,
							id: request.id,
							expiry: held(request),
							signature: Buffer.alloc(64),
							inAssetRate: selling ? rfq.BTC_RATE : accepted.rate,
							outAssetRate: selling ? accepted.rate : rfq.BTC_RATE,
							...(accepted.fill === undefined
								? {}
								: { maxInAsset: accepted.fill }),
							...(accepted.odd && { unknownOddTypes: accepted.odd })
						})
					: rfq.encodeReject({
							version: 1,
							id: request.id,
							code: rejected?.code ?? 1,
							message: Buffer.from(rejected?.message ?? 'no price')
						})
			})
		);
	};
	return asked;
};

/** True when the fake channel is funded with the asset `specifier` names. */
const fundedWith = (
	channel: FakeChannel,
	specifier: rfq.AssetSpecifier
): boolean => {
	const funded = decodeAssetFunding(channel.info.channelData).channel;
	const { assetId, groupKey } = specifier;
	if (assetId)
		return funded.fundedAssets.some((output) => output.assetId.equals(assetId));
	if (!groupKey) return false;
	return (
		funded.groupKey?.equals(groupKey) ??
		funded.fundedAssets.some(
			(output) =>
				output.proof.asset.groupKey?.groupPubKey.equals(groupKey) === true
		)
	);
};

/**
 * Prices a request to pay with the asset as a tapd v0.8.8 peer does, for
 * `quotingPeer`'s `answer`: it fills such a request only up to what the
 * requester's side of the largest open asset channel with that peer for the
 * asset holds, at `rate`, whatever its other channels hold, and rejects one
 * whose minimum is above that with code 2, "minimum fill not met". Within it,
 * it accepts in full. It reads the channels' asset balances from the fake
 * node at each request. Any other request it leaves to `rate()`.
 */
export const pricesOneChannel =
	(started: Started, rate: rfq.FixedPoint): FakeQuoteAnswering =>
	(request, peer): FakeQuoteAnswer | undefined => {
		if (request.transferType !== rfq.TransferType.PayInvoice) return undefined;
		let largest = 0n;
		for (const channel of started.node.channels)
			if (
				channel.info.peerPubkey === peer &&
				channel.info.state === 'NORMAL' &&
				!!channel.state.auxiliaryState &&
				fundedWith(channel, request.outAsset) &&
				channel.info.localAssetBalance > largest
			)
				largest = channel.info.localAssetBalance;
		const most =
			largest > 0n
				? rfq.unitsToMilliSatoshi({ coefficient: largest, scale: 0 }, rate)
				: 0n;
		return (request.minOutAsset ?? 0n) > most
			? {
					reject: {
						code: rfq.RejectCode.MinFillNotMet,
						message: 'minimum fill not met'
					}
				}
			: { rate };
	};
