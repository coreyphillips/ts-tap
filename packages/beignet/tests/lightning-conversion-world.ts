import * as ecc from '@bitcoinerlab/secp256k1';
import { channel as engineChannel } from 'beignet/lightning';
import { Psbt, Transaction } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import {
	asset,
	lightning,
	proof,
	TapError,
	tapchannelmsg,
	tapgarden,
	WalletErrorCode,
	type rfq,
	type tapfreighter,
	type tapsend
} from 'ts-tap';
import {
	fixture as fundingFixture,
	pub
} from '../../../tests/unit/dual_funding_fixtures';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import {
	conversionDirection,
	DualConversionHost
} from '../src/lightning-dual-conversion';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	conversionAttemptKey,
	conversionReservation,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import { hex, normalized, point } from '../src/lightning-dual-funding-data';
import { delayedAssetPayout } from '../src/lightning-dual-revocation';
import {
	openingScripts,
	scripts,
	type AssetOpenPair,
	type ByOpeningRole,
	type IAssetConversionBitcoin,
	type IAssetConversionContext,
	type IAssetConversionDescription,
	type IAssetConversionExitEvidence,
	type IAssetConversionFunding,
	type IAssetConversionHostExitViews,
	type IAssetConversionParentFacts,
	type IAssetConversionPlan,
	type IAssetConversionTerms,
	type IAssetConversionTermsContext,
	type IAssetNode
} from '../src/lightning-engine';
import type {
	UpdateHolder,
	UpdateRound
} from '../src/lightning-dual-update-types';
import { BeignetLightningErrorCode } from '../src/lightning-errors';
import type { AssetLightningWallet } from '../src/lightning-service';
import {
	ASSET,
	conversionAccepted,
	conversionRequest,
	conversionSide,
	facts as parentFacts,
	GIVER,
	NOW,
	TAKER,
	termsContext,
	type ConversionSide
} from './lightning-conversion-fixture';
import { openingFixture } from './lightning-dual-splice-fixture';
import {
	fundingInternal,
	fundingPrivateKey
} from './lightning-dual-splice-test-keys';
import {
	base,
	bp,
	point as updatePoint,
	view
} from './lightning-dual-update-fixture';
import { runRound } from './lightning-dual-update-world';

/*
 * Two hosts of one conversion over two stores (#2151 T2), as the engine
 * would ask them to propose: each side's terms through T1b's own verify on
 * mirrored quotes, the giver's wallet holding FX's minted 600-unit coin
 * with its history and keys, and a funding anchor that funds as Beignet's
 * wallet does over listed coins.
 */

/** One unit for 1,000 sats: FX's 600 units then buy what a 600,000-sat balance pays. */
export const DEAR = { coefficient: 100_000n, scale: 0 };

/** A wallet coin as the fake anchor lists it. */
export interface WorldCoin {
	/** `txid:index`, display order. */
	outpoint: string;
	tx: proof.MsgTx;
	vout: number;
	script: Buffer;
	value: bigint;
	/** A P2TR coin's internal key, 33 bytes, which the funded PSBT carries. */
	internalKey?: Buffer;
	/** Its height as the wallet lists it, 0 while unconfirmed; 1 when left out (#2151 T4b1). */
	height?: number;
}

export interface CoinSpec {
	kind: 'p2wpkh' | 'p2tr' | 'p2sh' | 'p2wsh' | 'p2pkh';
	value: bigint;
	/** Its height, 0 while unconfirmed; 1 when left out (#2151 T4b1). */
	height?: number;
	/** Pads the coin's transaction with an output of about this many bytes. */
	pad?: number;
	/** A P2TR coin whose PSBT input carries no internal key. */
	noKey?: boolean;
}

/** The funding anchor of the giver's wallet, and what a test watches of it. */
export interface FakeFunding {
	coins: WorldCoin[];
	/** The tag each frozen coin is held under, by outpoint. */
	frozen: Map<string, string>;
	/** Coins frozen by something other than a reservation, as an anchor's protection (#2151 T4b1). */
	other: Set<string>;
	/** Coins the chain reads spent though the wallet still lists them (#2151 T4b1). */
	spent: Set<string>;
	calls: { feeRate: number; tag: string; limits: tapfreighter.FundingLimits }[];
	/** While set, `fundTransfer` waits for it before it selects. */
	gate?: Promise<void>;
	/** Selects coins of any kind: a wallet that ignores `nativeWitnessOnly`. */
	anyKind?: boolean;
	/** Prices its own part at this flat fee: a wallet whose estimate is cheaper than Beignet's. */
	flatFee?: bigint;
	/** The wallet's taproot change key. */
	key: Buffer;
	/** Refuses `taprootInternalKey` as a wallet that watches no taproot address. */
	noTaproot?: boolean;
	transactions: Map<string, proof.MsgTx>;
}

/** A BIP 86 output script of `key`. */
export const bip86 = (key: Buffer): Buffer =>
	Buffer.concat([
		Buffer.of(0x51, 32),
		proof.taprootOutputKey(key, Buffer.alloc(0)).subarray(-32)
	]);

/**
 * A transaction paying `script` at output 0, spending an outpoint drawn
 * from what it pays, so a world's coins are the same bytes in every run.
 */
export const coinTx = (script: Buffer, value: bigint, pad = 0): proof.MsgTx => {
	const prev = createHash('sha256')
		.update(script)
		.update(String(value) + ':' + pad)
		.digest();
	return {
		version: 2,
		lockTime: 0,
		txIn: [
			{
				prevOut: { hash: prev, index: 0 },
				sequence: 0xffffffff,
				signatureScript: Buffer.alloc(0),
				witness: []
			}
		],
		txOut: [
			{ value, pkScript: script },
			...(pad > 0
				? [
						{
							value: 0n,
							pkScript: Buffer.concat([Buffer.of(0x6a), Buffer.alloc(pad)])
						}
					]
				: [])
		]
	};
};

/** A coin of `spec`, its key from `n`. */
export const makeCoin = (spec: CoinSpec, n: number): WorldCoin => {
	const internalKey = spec.kind === 'p2tr' ? pub(100 + (n % 100)) : undefined;
	const script =
		spec.kind === 'p2wpkh'
			? Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, n + 1)])
			: spec.kind === 'p2tr'
				? bip86(internalKey!)
				: spec.kind === 'p2wsh'
					? Buffer.concat([Buffer.of(0, 32), Buffer.alloc(32, n + 1)])
					: spec.kind === 'p2pkh'
						? Buffer.concat([
								Buffer.of(0x76, 0xa9, 20),
								Buffer.alloc(20, n + 1),
								Buffer.of(0x88, 0xac)
							])
						: Buffer.concat([
								Buffer.of(0xa9, 20),
								Buffer.alloc(20, n + 1),
								Buffer.of(0x87)
							]);
	const tx = coinTx(script, spec.value, spec.pad);
	return {
		outpoint: point({ hash: proof.txid(tx), index: 0 }),
		tx,
		vout: 0,
		script,
		value: spec.value,
		...(internalKey && !spec.noKey && { internalKey }),
		...(spec.height !== undefined && { height: spec.height })
	};
};

/** A coin paying output `vout` of `tx`, as the wallet would list it. */
export const coinOf = (tx: proof.MsgTx, vout: number): WorldCoin => ({
	outpoint: point({ hash: proof.txid(tx), index: vout }),
	tx,
	vout,
	script: tx.txOut[vout].pkScript,
	value: tx.txOut[vout].value
});

/**
 * Beignet's `fundTransfer` in brief: a retry takes only the coins frozen
 * under its tag, else the unfrozen ones, native witness coins only when
 * asked; it selects in order for the template's outputs and its own fee,
 * refuses as Beignet does when they do not suffice or the fee passes
 * `maxFee`, freezes what it took under the tag, and on any failure
 * releases that tag. The anchors come first in the funded template.
 */
export const fakeFunding = (
	specs: readonly CoinSpec[],
	key: Buffer = pub(99)
): FakeFunding & { anchor: AssetLightningWallet['anchor'] } => {
	const f: FakeFunding = {
		coins: specs.map(makeCoin),
		frozen: new Map(),
		other: new Set(),
		spent: new Set(),
		calls: [],
		key,
		transactions: new Map()
	};
	const release = async (tag: string): Promise<void> => {
		for (const [outpoint, owner] of [...f.frozen])
			if (owner === tag) f.frozen.delete(outpoint);
	};
	const fundTransfer = async (
		template: tapsend.AnchorTemplate,
		feeRate: number,
		tag?: string,
		limits: tapfreighter.FundingLimits = {}
	): Promise<tapfreighter.FundedTransfer> => {
		f.calls.push({ feeRate, tag: tag!, limits });
		if (f.gate) await f.gate;
		try {
			const mine = f.coins.filter((c) => f.frozen.get(c.outpoint) === tag);
			const pool = mine.length
				? mine
				: f.coins.filter(
						(c) => !f.frozen.has(c.outpoint) && !f.other.has(c.outpoint)
					);
			const native = (c: WorldCoin): boolean =>
				(c.script.length === 22 && c.script[0] === 0) ||
				(c.script.length === 34 && c.script[0] === 0x51);
			const eligible =
				limits.nativeWitnessOnly && !f.anyKind ? pool.filter(native) : pool;
			const outputs = template.tx.txOut.reduce((n, o) => n + o.value, 0n);
			const feeOf = (n: number): bigint =>
				f.flatFee ??
				BigInt(
					Math.ceil(feeRate * (10 + 68 * n + 31 * template.tx.txOut.length))
				);
			const picked: WorldCoin[] = [];
			let sum = 0n;
			for (const c of eligible) {
				picked.push(c);
				sum += c.value;
				if (sum >= outputs + feeOf(picked.length)) break;
			}
			if (!picked.length || sum < outputs + feeOf(picked.length))
				throw new TapError(
					BeignetLightningErrorCode.FundingInputs,
					`the wallet holds ${eligible.reduce((n, c) => n + c.value, 0n)} sats on coins that can fund a channel (native witness: P2WPKH, P2TR), and this funding needs about ${outputs + feeOf(Math.max(1, picked.length))}`
				);
			const fee = feeOf(picked.length);
			if (limits.maxFee !== undefined && fee > limits.maxFee)
				throw new TapError(
					WalletErrorCode.FeeAboveLimit,
					`fee of ${fee} sat is above the ${limits.maxFee} sat limit`
				);
			for (const c of picked) f.frozen.set(c.outpoint, tag!);
			const anchors = template.inputs.reduce((n, i) => n + i.anchor.value, 0n);
			const change = sum + anchors - outputs - fee;
			const psbt = new Psbt();
			template.inputs.forEach((input, i) =>
				psbt.addInput({
					hash: input.prevOut.hash,
					index: input.prevOut.index,
					sequence: template.tx.txIn[i].sequence,
					witnessUtxo: {
						script: input.anchor.pkScript,
						value: Number(input.anchor.value)
					}
				})
			);
			for (const c of picked)
				psbt.addInput({
					hash: proof.txid(c.tx),
					index: c.vout,
					witnessUtxo: { script: c.script, value: Number(c.value) },
					...(c.internalKey && { tapInternalKey: c.internalKey.subarray(1) })
				});
			const own =
				change >= 546n ? [{ value: change, pkScript: bip86(key) }] : [];
			const txOut = [...template.tx.txOut, ...own];
			for (const out of txOut)
				psbt.addOutput({ script: out.pkScript, value: Number(out.value) });
			return {
				psbt: psbt.toBase64(),
				template: {
					...template,
					tx: {
						...template.tx,
						txIn: [
							...template.tx.txIn,
							...picked.map((c) => ({
								prevOut: { hash: proof.txid(c.tx), index: c.vout },
								sequence: 0xfffffffd,
								signatureScript: Buffer.alloc(0),
								witness: []
							}))
						],
						txOut
					},
					outputs: [
						...template.outputs,
						...own.map(() => ({
							internalKey: key,
							bip32Derivation: [],
							trBip32Derivation: []
						}))
					]
				},
				fee
			};
		} catch (error) {
			await release(tag!);
			throw error;
		}
	};
	const anchor = {
		fundTransfer,
		releaseFunding: release,
		/**
		 * Beignet's walletCoins (#2151 T4b1): every listed coin with its
		 * script, value and height, `frozen` the reservation id that holds
		 * it, or `'other'` for any other freeze.
		 */
		walletCoins: async (): Promise<
			{
				txid: string;
				vout: number;
				script: Buffer;
				value: bigint;
				height: number;
				frozen?: string;
			}[]
		> =>
			f.coins.map((c) => ({
				txid: c.outpoint.slice(0, 64),
				vout: c.vout,
				script: Buffer.from(c.script),
				value: c.value,
				height: c.height ?? 1,
				...(f.other.has(c.outpoint)
					? { frozen: 'other' }
					: f.frozen.has(c.outpoint) && { frozen: f.frozen.get(c.outpoint)! })
			})),
		signTransferInputs: async (): Promise<Map<number, Buffer[]>> => new Map(),
		taprootInternalKey: async (): Promise<Buffer> => {
			if (f.noTaproot)
				throw new TapError(
					'ERR_BEIGNET_KEY',
					'the Bitcoin wallet does not watch taproot addresses'
				);
			return f.key;
		},
		signTransfer: async (): Promise<never> => {
			throw Error('not in this test');
		},
		broadcast: async (): Promise<void> => undefined
	} as unknown as AssetLightningWallet['anchor'];
	return Object.assign(f, { anchor });
};

/** FX's 600-unit coin of the initiator's ring, as the giver's wallet keeps it. */
export interface MintedCoin {
	assetId: Buffer;
	record: tapgarden.OwnedAssetRecord;
	/** Its proof file. */
	file: Buffer;
	anchorTx: proof.MsgTx;
	/** The ring's seed: FX's first owner is the env's own ring. */
	seed: Buffer;
	/** FX's verifier context, and its chain's answer for the coin's anchor. */
	verification: Pick<
		lightning.DualFundingVerification,
		'context' | 'isAnchorUnspent'
	>;
	/**
	 * FX's chain and wallet, where the coin's history confirmed: a candidate
	 * that spends the coin is mined there too (#2151 T4a2).
	 */
	env: Pick<
		Awaited<ReturnType<typeof fundingFixture>>['env'],
		'chain' | 'wallet'
	>;
}

let minted: Promise<MintedCoin> | undefined;
/** Minted once per process: every world reads the same bytes. */
export const mintedCoin = (): Promise<MintedCoin> =>
	(minted ??= (async (): Promise<MintedCoin> => {
		const fx = await fundingFixture();
		const input = fx.request.inputs[0];
		const file = proof.encodeFile(input.assets![0].provenance as never);
		const tip = proof.fileLastProof(proof.decodeFile(file));
		const key = fx.keys[0];
		const record: tapgarden.OwnedAssetRecord = {
			assetId: hex(asset.assetId(tip.asset)),
			scriptKey: hex(tip.asset.scriptKey),
			name: tip.asset.genesis.tag,
			type: tip.asset.genesis.type,
			amount: String(tip.asset.amount),
			anchorOutPoint: point(proof.proofOutPoint(tip)),
			scriptKeyDescriptor: tapgarden.keyRecord(key),
			// FX derives the anchor key right after the script key.
			anchorKeyDescriptor: {
				family: 212,
				index: key.locator.index + 1,
				pubKey: hex(tip.inclusionProof.internalKey)
			},
			asset: hex(asset.encodeAsset(tip.asset))
		};
		const seed = Buffer.alloc(32, 7);
		const ring = new TestKeys(seed);
		if (
			!(await ring.isLocalKey(
				tapgarden.keyFromRecord(record.anchorKeyDescriptor!) as never
			)) ||
			!(await ring.isLocalKey(
				tapgarden.keyFromRecord(record.scriptKeyDescriptor!) as never
			))
		)
			throw Error('FX no longer derives its keys in this order');
		return {
			assetId: Buffer.from(record.assetId, 'hex'),
			record,
			file,
			anchorTx: tip.anchorTx,
			seed,
			verification: fx.verification as unknown as MintedCoin['verification'],
			env: fx.env
		};
	})());

export interface WorldSide extends ConversionSide {
	/** The engine's context of the proposal: the terms context without the facts. */
	ctx: IAssetConversionContext;
	terms: IAssetConversionContext & { facts: IAssetConversionParentFacts };
	ring: TestKeys;
	funding: FakeFunding;
	/** This side's proposal, as the engine asks it: a fresh copy of the terms each time. */
	propose(): Promise<Buffer>;
	/** The coins frozen and the units reserved under the attempt's tag. */
	reserved(): Promise<{ coins: string[]; units: string[] }>;
	/** A plan world's: the engine's facts as this side gets them, initiator first. */
	bitcoin(): IAssetConversionBitcoin;
	/** describeConversion as the engine asks it: fresh copies of each argument. */
	describe(pair: AssetOpenPair<Buffer>): Promise<IAssetConversionDescription>;
	/** prepareConversion as the engine asks it: fresh copies of each argument. */
	prepare(
		pair: AssetOpenPair<Buffer>,
		layoutDigest: Buffer
	): Promise<IAssetConversionPlan>;
}

export interface WorldOptions {
	toAsset: boolean;
	/** The taker's opening role; the giver has the other. */
	takerRole?: 'opener' | 'acceptor';
	/**
	 * The giver initiates the splice: only its own verify confirms, as the
	 * taker's refuses a start it did not make, so the taker has no record.
	 */
	giverInitiates?: boolean;
	feeratePerKw?: number;
	/** The giver's wallet coins; one P2WPKH coin of 200,000 sats when left out. */
	coins?: readonly CoinSpec[];
	facts?: Partial<IAssetConversionParentFacts>;
	/** The attempt's byte. */
	attempt?: number;
	/** Leaves the giver's minted coin out of its wallet. */
	noUnits?: boolean;
	/**
	 * For describe and prepare (#2151 T2b): to an asset a plain parent
	 * transaction paying the engine's funding script, to bitcoin the asset
	 * channel of SF's single-issuance opening at state 0 (generation 5), and
	 * each wallet with the verifier and the chain T0 reads. With the giver
	 * initiating, the taker's record is written as its verify would write
	 * it, since T1b's taker verify refuses a start it did not make.
	 */
	plan?: boolean;
	/** To bitcoin in a plan world: the quote's rate, 100 sats a unit when left out. */
	rate?: rfq.FixedPoint;
	/**
	 * To bitcoin in a plan world (#2151 T3a): the parent secured by one
	 * update round at state 1, as UW runs it, before the terms, so the
	 * conversion's N is 1 and its parent the round's receipt.
	 */
	secured?: boolean;
	/** The parent's channel type in the engine's context, `00` when left out (#2151 T3b). */
	parentChannelType?: string;
	/**
	 * To bitcoin in a plan world (#2151 T3b, S3): the parent an asset
	 * splice of the opened channel that moved no unit, adopted in process
	 * at state 0, so the conversion's parent is the splice candidate and its
	 * enrolled exits the splice's own receipt.
	 */
	spliced?: boolean;
	/**
	 * The parent's state number N of a world over no opened channel (#2151
	 * T5b3), decimal: 7 when left out.
	 */
	parentState?: string;
	/**
	 * To bitcoin in a plan world (#2151 T5b4c): a converted era as the
	 * parent, in place of the opened channel's asset opening, so the
	 * conversion is a second one, of a converted channel. Each side is the
	 * era's own device (its store and wallet, with the keys the first
	 * conversion and the era's splices derived), its parent the era's live
	 * funding at N, and each device's views of the parent's commitments at
	 * N the era's own (`spliced`'s place in `exitViews`).
	 */
	converted?: ConvertedParent;
}

/**
 * A converted era as a to-bitcoin world's parent (#2151 T5b4c): T5b4b's
 * staged era's devices and its funding at N, the record funding or an
 * adopted child, with the views the era's own rounds or splice hand at N.
 */
export interface ConvertedParent {
	/** Each device of the era, by opening role: the opener's first. */
	devices: [ConvertedDevice, ConvertedDevice];
	channelId: string;
	/** The era's one issuance. */
	assetId: Buffer;
	/** The parent's state N, decimal: the era's seed, or a round's above it. */
	stateNumber: string;
	/** The era's live funding: its transaction, output, keys by opening role and root. */
	parent: WorldParent;
	/** Each device's views of the parent's two commitments at N, its own first, by opening role. */
	holders: [UpdateHolder, UpdateHolder][];
	/** Each device's key index of the parent's funding, by opening role. */
	keyIndex: [number, number];
	/** The engine's balances at N, by opening role, which add up to the parent's value. */
	balanceMsat: { opener: string; acceptor: string };
}
/** A device of a converted era: its store and its wallet. */
export interface ConvertedDevice {
	store: lightning.LightningStore;
	wallet: AssetLightningWallet;
}

export interface World {
	toAsset: boolean;
	attempt: Buffer;
	tag: string;
	terms: IAssetConversionTerms;
	giver: WorldSide;
	taker: WorldSide;
	minted: MintedCoin;
	/** A plan world's parent: its transaction, output, keys by opening role and root. */
	parent: WorldParent;
	/** A plan world's candidate funding keys, by opening role. */
	candidateKeys: ByOpeningRole<Buffer>;
	/** The splice initiator and acceptor. */
	initiator: WorldSide;
	acceptor: WorldSide;
	/** Both proposals, initiator first, each side asked once. */
	pair(): Promise<[Buffer, Buffer]>;
	/** To bitcoin with `secured`: the round each side ran at state 1, by opening role. */
	rounds?: ByOpeningRole<UpdateRound>;
	/**
	 * To bitcoin with `spliced`: each device's views of the splice
	 * candidate's two commitments, and its key index, by opening role
	 * (the opener's first): the parent at N the exits read.
	 */
	spliced?: {
		holders: [UpdateHolder, UpdateHolder][];
		keyIndex: [number, number];
	};
}

/** A plan world's parent funding. */
export interface WorldParent {
	tx: proof.MsgTx;
	index: number;
	value: bigint;
	/** Its funding keys by opening role. */
	keys: ByOpeningRole<Buffer>;
	/** To bitcoin: the asset parent's funding root. */
	root?: Buffer;
}

/** A plan world's plain parent and candidate funding keys, by opening role. */
const PARENT_KEYS = { opener: pub(61), acceptor: pub(62) };
const CANDIDATE_KEYS = { opener: pub(63), acceptor: pub(64) };
/** The opened channel's funding key bytes: the opener's pub(41), the acceptor's pub(42). */
const OPENED_KEYS = [41, 42];
/** 100 sats a unit, in units per BTC. */
const HUNDRED: rfq.FixedPoint = { coefficient: 1_000_000n, scale: 0 };

/**
 * A plain parent paying the engine's funding script of `PARENT_KEYS`: BIP
 * 86 of their aggregate, as the engine builds it without a root.
 */
const plainParent = (value: bigint): WorldParent => ({
	tx: coinTx(
		bip86(
			normalized(
				scripts().createTaprootFundingScript(
					PARENT_KEYS.opener,
					PARENT_KEYS.acceptor,
					undefined,
					Buffer.alloc(32)
				).internalKey
			)
		),
		value
	),
	index: 0,
	value,
	keys: PARENT_KEYS
});

/**
 * SF's single-issuance opening, generation 5 and confirmed, its funding
 * key the engine's own. Its exits need the engine's payout revocation keys.
 */
export const openChannel = (): ReturnType<typeof openingFixture> =>
	openingFixture(
		{
			fundingInternalKey: fundingInternal(OPENED_KEYS),
			fundingValue: 100_000n,
			payoutRevocationKey: (holder) => pub(53 + holder),
			delayedPayoutKey: (holder, payoutKey, assetId, channelId, fundingTxid) =>
				delayedAssetPayout(
					{
						channelId,
						stateNumber: '0',
						fundingTxid,
						fundingOutputIndex: 0,
						revocationPubkey: pub(53 + holder)
					},
					assetId,
					payoutKey
				).scriptKey
		},
		true
	);
let opened: ReturnType<typeof openingFixture> | undefined;
/** `openChannel()` made once per process, each world taking two fresh devices of it. */
export const openedChannel = (): ReturnType<typeof openingFixture> =>
	(opened ??= openChannel());
type OpenedDevice = Awaited<
	ReturnType<Awaited<ReturnType<typeof openingFixture>>['device']>
>;

/** A side over an opened device's own store, wallet and ring, or a converted era's (#2151 T5b4c). */
const openedSide = (device: ConvertedDevice): ConversionSide => {
	const clock = { now: NOW };
	const errors: unknown[] = [];
	const book = new lightning.QuoteBook(device.store, {
		now: (): bigint => clock.now
	});
	const host = new DualConversionHost(
		device.store,
		{ feerateMarginPerKw: 250 },
		(error) => errors.push(error)
	);
	const node = {
		listChannels: (): unknown[] => [],
		getAuxiliaryChannelInfo: (): undefined => undefined
	} as unknown as IAssetNode;
	host.link({ quotes: book, node: () => node, now: () => clock.now });
	return {
		backend: undefined as never,
		store: device.store,
		book,
		host,
		wallet: device.wallet,
		clock,
		errors,
		rows: [],
		records: [],
		conversionRows: (): Record<string, string> =>
			device.store.transaction((tx) =>
				Object.fromEntries(
					tx.keys('dual-conversion/').map((key) => [key, tx.get(key)!])
				)
			),
		ledger: (): never => {
			throw Error('an opened world keeps its own ledger');
		}
	};
};

/** A conversion both hosts verified, ready to propose. */
export const conversionWorld = async (o: WorldOptions): Promise<World> => {
	const coin = await mintedCoin();
	const takerRole = o.takerRole ?? 'opener';
	const attempt = Buffer.alloc(32, o.attempt ?? 0xa1);
	const converted = o.plan && !o.toAsset ? o.converted : undefined;
	const channel =
		o.plan && !o.toAsset && !converted ? await openedChannel() : undefined;
	const spliced =
		channel && o.spliced ? await adoptedSplice(channel) : undefined;
	const facts = parentFacts({
		...(channel && {
			parentValueSats: '100000',
			balanceMsat: { opener: '60000000', acceptor: '40000000' }
		}),
		// A converted era's own funding and balances at N (#2151 T5b4c).
		...(converted && {
			parentValueSats: String(converted.parent.value),
			balanceMsat: converted.balanceMsat
		}),
		// The splice took its fee from the opener's side.
		...(spliced && {
			parentValueSats: String(spliced.parent.value),
			balanceMsat: {
				opener: String(spliced.parent.value * 1000n - 40_000_000n),
				acceptor: '40000000'
			}
		}),
		// An asset candidate holds at most 83 HTLCs a side, which the
		// engine's record limits check: CF's 483 suit a plain one only.
		...(o.plan &&
			o.toAsset && { maxAcceptedHtlcs: { opener: 30, acceptor: 40 } }),
		...o.facts
	});
	const parent: WorldParent = converted
		? converted.parent
		: spliced
			? spliced.parent
			: channel
				? {
						tx: channel.result.transaction,
						index: 0,
						value: 100_000n,
						keys: {
							opener: pub(OPENED_KEYS[0]),
							acceptor: pub(OPENED_KEYS[1])
						},
						root: channel.result.fundingRoot
					}
				: plainParent(BigInt(facts.parentValueSats));
	const parentTxid = Buffer.from(proof.txid(parent.tx))
		.reverse()
		.toString('hex');
	const quote = {
		toAsset: o.toAsset,
		feeratePerKw: o.feeratePerKw ?? 1_000,
		...(o.toAsset && { asset: { assetId: coin.assetId }, rate: DEAR }),
		...(channel && {
			channelId: channel.attempt,
			asset: { assetId: channel.idA },
			rate: o.rate ?? HUNDRED
		}),
		// A quote of its own: the era's first conversion used the default's.
		...(converted && {
			channelId: converted.channelId,
			asset: { assetId: converted.assetId },
			rate: o.rate ?? HUNDRED,
			seed: 0x32
		})
	};
	// The opened channel's devices: the opener's is the opening's initiator,
	// whose node key is pub(21), the acceptor's pub(22).
	const nodeKey = (side: 'taker' | 'giver'): Buffer =>
		channel
			? pub((side === 'taker') === (takerRole === 'opener') ? 21 : 22)
			: side === 'taker'
				? TAKER
				: GIVER;
	/** The terms, once the starter built them: the sides read them after. */
	const agreed = {} as { terms: IAssetConversionTerms };
	let giverFunding: FakeFunding | undefined;
	/** The opened channel's devices, by opening role: the opener's is index 0. */
	const devices: OpenedDevice[] = [];
	const make = async (
		side: 'taker' | 'giver',
		ring: TestKeys
	): Promise<WorldSide> => {
		const opener = (side === 'taker') === (takerRole === 'opener');
		const device = spliced
			? spliced.devices[opener ? 0 : 1]
			: channel && (await channel.device(opener ? 0 : 1, 5));
		if (device) {
			if (!spliced) await device.importConfirmed();
			devices[opener ? 0 : 1] = device;
		}
		// A converted era's device keeps its own keys, chain and verifier.
		const era = converted?.devices[opener ? 0 : 1];
		const made = era
			? openedSide(era)
			: device
				? openedSide(device)
				: await conversionSide({ attached: false });
		const funding = fakeFunding(
			side === 'giver' ? (o.coins ?? defaultCoins(o.toAsset)) : []
		);
		if (side === 'giver') giverFunding = funding;
		const wallet = made.wallet as unknown as Record<string, unknown>;
		if (!device && !era) wallet.keys = ring;
		wallet.anchor = funding.anchor;
		const getTransaction = async (txid: string): Promise<proof.MsgTx> => {
			const found = funding.coins.find((c) =>
				c.outpoint.startsWith(txid + ':')
			);
			if (!found) throw Error('no such transaction');
			return funding.transactions.get(txid) ?? found.tx;
		};
		if (!o.plan) wallet.chain = { getTransaction };
		else {
			// What T0 asks of the chain: the parent, the giver's coins and,
			// to an asset, the minted coin's anchor are unspent.
			const kept = era ?? device;
			const chain = (kept?.wallet.chain ?? {}) as Record<string, unknown>;
			const before = kept?.wallet.chain.isAnchorUnspent.bind(kept.wallet.chain);
			Object.assign(chain, {
				getTransaction,
				isAnchorUnspent: async (
					op: asset.OutPoint,
					script: Buffer
				): Promise<boolean> => {
					const at = point(op);
					const own = giverFunding?.coins.find((c) => c.outpoint === at);
					if (own)
						return !giverFunding!.spent.has(at) && own.script.equals(script);
					if (at === parentTxid + ':' + parent.index)
						return parent.tx.txOut[parent.index].pkScript.equals(script);
					return before
						? before(op, script)
						: coin.verification.isAnchorUnspent(op, script);
				}
			});
			wallet.chain = chain;
			if (!device && !era)
				wallet.freighter = {
					verifierContext: (): lightning.DualFundingVerification['context'] =>
						coin.verification.context
				};
		}
		if (!device && !era)
			// The store's own listing, so reservations show in it.
			delete (made.wallet.stores.assets as { listAssets?: unknown }).listAssets;
		const ctx = termsContext({
			channelId:
				converted?.channelId ?? channel?.attempt ?? termsContext().channelId,
			peer: hex(nodeKey(side === 'taker' ? 'giver' : 'taker')),
			attempt: Buffer.from(attempt),
			isOpener: opener,
			isInitiator: (side === 'giver') === (o.giverInitiates === true),
			direction: o.toAsset ? 'to-asset' : 'to-plain',
			parent: {
				txid: o.plan ? parentTxid : termsContext().parent.txid,
				outputIndex: o.plan ? parent.index : 1,
				stateNumber: converted
					? converted.stateNumber
					: channel
						? o.secured
							? '1'
							: '0'
						: (o.parentState ?? '7'),
				type: o.toAsset ? 'plain' : 'asset',
				channelType: o.parentChannelType ?? '00'
			},
			facts
		});
		const { facts: _facts, ...engine } = ctx;
		const copy = (): IAssetConversionContext => ({
			...engine,
			attempt: Buffer.from(engine.attempt),
			parent: { ...engine.parent }
		});
		const order = <V>(p: ByOpeningRole<V>): [V, V] =>
			engine.isInitiator === engine.isOpener
				? [p.opener, p.acceptor]
				: [p.acceptor, p.opener];
		const bitcoin = (): IAssetConversionBitcoin => ({
			fundingKeys: order(CANDIDATE_KEYS).map((k) => Buffer.from(k)) as [
				Buffer,
				Buffer
			],
			lockTime: 0,
			minimumDepth: agreed.terms.lockDepth,
			feeratePerKw: agreed.terms.fees.feeratePerKw,
			parent: {
				type: o.toAsset ? 'plain' : 'asset',
				channelType: o.parentChannelType ?? '00',
				valueSats: parent.value,
				fundingKeys: order(parent.keys).map((k) => Buffer.from(k)) as [
					Buffer,
					Buffer
				],
				...(parent.root && { root: Buffer.from(parent.root) })
			},
			candidate: {
				type: o.toAsset ? 'asset' : 'plain',
				channelType: agreed.terms.targetType,
				maxAcceptedHtlcs: order(agreed.terms.candidate.maxAcceptedHtlcs),
				dustLimitSats: order(agreed.terms.candidate.dustLimitSats).map(
					BigInt
				) as [bigint, bigint]
			}
		});
		const copies = (pair: AssetOpenPair<Buffer>): [Buffer, Buffer] => [
			Buffer.from(pair[0]),
			Buffer.from(pair[1])
		];
		const world = Object.assign(made, {
			ctx: engine,
			terms: ctx,
			ring:
				(era ?? device)
					? ((era ?? device)!.wallet.keys as unknown as TestKeys)
					: ring,
			funding,
			propose: async (): Promise<Buffer> =>
				made.host.proposeConversion(
					copy(),
					JSON.parse(JSON.stringify(agreed.terms)) as IAssetConversionTerms
				),
			reserved: async (): Promise<{ coins: string[]; units: string[] }> => {
				const tag = conversionReservation(attempt.toString('hex'));
				return {
					coins: [...funding.frozen]
						.filter(([, owner]) => owner === tag)
						.map(([outpoint]) => outpoint),
					units: (await made.wallet.stores.assets.listAssets())
						.filter((r) => r.reservedBy === tag)
						.map((r) => r.anchorOutPoint)
				};
			},
			bitcoin,
			describe: (
				pair: AssetOpenPair<Buffer>
			): Promise<IAssetConversionDescription> =>
				made.host.describeConversion(copy(), copies(pair), bitcoin()),
			prepare: (
				pair: AssetOpenPair<Buffer>,
				layoutDigest: Buffer
			): Promise<IAssetConversionPlan> =>
				made.host.prepareConversion(
					copy(),
					copies(pair),
					bitcoin(),
					Buffer.from(layoutDigest)
				)
		}) as WorldSide;
		await made.host.attach(made.wallet, undefined, {
			fetchProvenance: async (): Promise<never> => {
				throw Error('History must be supplied by the contributing wallet');
			}
		});
		return world;
	};
	const taker = await make('taker', new TestKeys(Buffer.alloc(32, 21)));
	const giver = await make('giver', new TestKeys(Buffer.from(coin.seed)));
	const rounds =
		channel && o.secured ? await securedRound(channel, devices) : undefined;
	taker.book.put(conversionAccepted(nodeKey('giver'), quote), 'peer');
	giver.book.put(conversionAccepted(nodeKey('taker'), quote), 'local');
	if (o.toAsset && !o.noUnits) {
		await giver.wallet.stores.assets.putAsset({ ...coin.record });
		await giver.wallet.stores.proofs.putProofFile(
			coin.record.assetId,
			coin.record.scriptKey,
			coin.file,
			coin.record.anchorOutPoint
		);
	}
	if (!o.toAsset && !channel && !converted) {
		taker.ledger(takerRole === 'opener', [
			{ assetId: ASSET, local: 500_000n, peer: 100_000n }
		]);
		giver.ledger(takerRole !== 'opener', [
			{ assetId: ASSET, local: 100_000n, peer: 500_000n }
		]);
	}
	const starter = o.giverInitiates ? giver : taker;
	const { attempt: _attempt, ...start } = starter.terms;
	agreed.terms = await starter.host.conversionTerms(
		start as Omit<IAssetConversionTermsContext, 'attempt'>,
		{
			reference: conversionRequest(quote).id
		}
	);
	const { terms } = agreed;
	const digest = conversionTermsDigest(JSON.stringify(terms));
	for (const side of o.giverInitiates ? [giver] : [taker, giver])
		if (!(await side.host.verifyConversionTerms(side.terms, terms, digest)))
			throw Error(
				'the world could not verify its terms: ' +
					String((side.errors[side.errors.length - 1] as Error)?.message)
			);
	if (o.giverInitiates && o.plan) {
		// The record and terms the taker's verify writes, which it refuses
		// to write for a start it did not make.
		const id = attempt.toString('hex');
		taker.store.transaction((tx) => {
			tx.put(
				conversionAttemptKey(id),
				JSON.stringify({
					version: 1,
					attempt: id,
					channelId: taker.ctx.channelId,
					peer: taker.ctx.peer,
					isInitiator: taker.ctx.isInitiator,
					isOpener: taker.ctx.isOpener,
					direction: conversionDirection(taker.ctx.direction),
					parent: taker.ctx.parent,
					state: 'verified',
					reference: agreed.terms.agreement.reference,
					termsDigest: digest.toString('hex'),
					role: 'taker'
				})
			);
			tx.put(conversionTermsKey(id), JSON.stringify(terms));
		});
	}
	const initiator = giver.ctx.isInitiator ? giver : taker;
	const acceptor = initiator === giver ? taker : giver;
	let proposals: Promise<[Buffer, Buffer]> | undefined;
	return {
		toAsset: o.toAsset,
		attempt,
		tag: conversionReservation(attempt.toString('hex')),
		terms,
		giver,
		taker,
		minted: coin,
		parent,
		candidateKeys: CANDIDATE_KEYS,
		initiator,
		acceptor,
		pair: (): Promise<[Buffer, Buffer]> =>
			(proposals ??= (async (): Promise<[Buffer, Buffer]> => [
				await initiator.propose(),
				await acceptor.propose()
			])()),
		...(rounds && { rounds }),
		...(spliced && {
			spliced: { holders: spliced.holders, keyIndex: spliced.keyIndex }
		}),
		// The era's own views at N stand where a splice's would (#2151 T5b4c).
		...(converted && {
			spliced: { holders: converted.holders, keyIndex: converted.keyIndex }
		})
	};
};

/** The digest of the opened channel's secured round at state 1. */
export const SECURED_DIGEST = Buffer.alloc(32, 0x5e);

/**
 * One update round at state 1 over the opened channel's devices, as UW runs
 * it (a fee change, no HTLC, generation 5), each device's view of it secured
 * in its store: the parent a to-bitcoin conversion at N = 1 reads (#2151
 * T3a, closing T2b's NOTE 5).
 */
const securedRound = async (
	channel: Awaited<ReturnType<typeof openingFixture>>,
	ds: OpenedDevice[]
): Promise<ByOpeningRole<UpdateRound>> => {
	const wallets = ds.map(
		(d) =>
			new DualFundingWallet(
				d.wallet,
				d.store,
				{
					contribution: (): undefined => undefined,
					selectContribution: async (): Promise<never> => {
						throw Error('Unexpected opening');
					}
				},
				{
					fetchProvenance: async (): Promise<never> => {
						throw Error('Unexpected external history');
					}
				}
			)
	);
	const tx = Transaction.fromBuffer(proof.encodeTx(channel.result.transaction));
	const rounds = await runRound(
		{ opened: channel, devices: ds, wallets, tx, outpoint: tx.getId() + ':0' },
		{
			state: 1,
			digest: SECURED_DIGEST,
			changes: () => [{ kind: 'fee', feeratePerKw: 250 }],
			htlcs: () => [],
			walletGeneration: 5
		}
	);
	return { opener: rounds[0], acceptor: rounds[1] };
};

/** The splice's exit trees of holder `i`, as the splice exits test builds them. */
const spliceTrees = (
	i: number
): {
	local: { output: Buffer };
	remote: { output: Buffer };
	keys: { revocationPubkey: Buffer; localDelayedPubkey: Buffer };
} => {
	const port = openingScripts();
	return {
		local: port.buildTaprootToLocalOutput(
			pub(53 + i),
			pub(51 + i),
			12,
			undefined,
			'final'
		),
		remote: port.buildTaprootToRemoteOutput(
			[pub(35), pub(36)][1 - i],
			undefined,
			'final'
		),
		keys: { revocationPubkey: pub(53 + i), localDelayedPubkey: pub(51 + i) }
	};
};

/**
 * A bitcoin-only splice of the opened channel on two fresh generation 5
 * devices (#2151 T3b, S3), as the splice exits test runs its `bitcoin`
 * mode: proposed, prepared, its exits signed, verified and retained over
 * views of 525-sat outputs, then the candidate confirmed and adopted at
 * state 0. Its candidate is the parent a spliced world converts. It spends
 * the opened channel's funding on the shared chain, so a process stages it
 * once for a channel. `initiator` is the device that starts the splice, the
 * channel's opener by default; every pair is in the splice's own order.
 */
export const adoptedSplice = async (
	channel: Awaited<ReturnType<typeof openingFixture>>,
	initiator: 0 | 1 = 0
): Promise<{
	devices: OpenedDevice[];
	parent: WorldParent;
	holders: [UpdateHolder, UpdateHolder][];
	keyIndex: [number, number];
}> => {
	const devices = [await channel.device(0, 5), await channel.device(1, 5)];
	await Promise.all(devices.map((d) => d.importConfirmed(true)));
	for (const device of devices)
		device.wallet.anchor = {
			protectAnchor: async (): Promise<undefined> => undefined,
			reserveSpliceBitcoin: async (
				_id: string,
				inputs: { hash: Buffer; index: number; script: Buffer; value: bigint }[]
			): Promise<string> => {
				const p = new Psbt();
				for (const input of inputs)
					p.addInput({
						hash: input.hash,
						index: input.index,
						witnessUtxo: { script: input.script, value: Number(input.value) }
					});
				return p.toBase64();
			},
			checkReservedSpliceBitcoin: (): undefined => undefined,
			signTransferInputs: async (): Promise<Map<number, Buffer[]>> => new Map()
		} as unknown as typeof device.wallet.anchor;
	const ctx = devices.map((d, i) => ({
		...d.query,
		...(initiator === 1 && { isInitiator: i === initiator }),
		attempt: Buffer.alloc(32, 0x5a),
		walletGeneration: 5 as const,
		currentParent: (): typeof d.query & { walletGeneration: 5 } => ({
			...d.query,
			walletGeneration: 5 as const
		})
	}));
	const wallets = devices.map(
		(d, i) =>
			new DualFundingWallet(
				d.wallet,
				d.store,
				{
					assetSpliceRecovery: true,
					contribution: (): undefined => undefined,
					selectContribution: async (): Promise<never> => {
						throw Error('Unexpected opening');
					},
					selectSplice: async (): Promise<{
						assets: [];
						relativeSatoshis: bigint;
						maximumFeeSats: bigint;
					}> => ({
						assets: [],
						relativeSatoshis: i === initiator ? -50n : 0n,
						maximumFeeSats: 50n
					})
				},
				{
					fetchProvenance: async (): Promise<never> => {
						throw Error('Unexpected external history');
					}
				}
			)
	);
	const pair = <T>(v: T[]): [T, T] => [v[initiator], v[1 - initiator]];
	const raw = pair(
		await Promise.all(wallets.map((w, i) => w.proposeSplice(ctx[i])))
	);
	const finalDigest = Buffer.alloc(32, 0x55);
	const plans = await Promise.all(
		wallets.map((w, i) =>
			w.prepareSplice(
				ctx[i],
				raw,
				{ fundingKeys: pair([pub(45), pub(46)]), lockTime: 0, minimumDepth: 2 },
				Buffer.alloc(32, 0x54)
			)
		)
	);
	const consent = pair(await Promise.all(plans.map((p) => p.consent())));
	const auth = pair(await Promise.all(plans.map((p) => p.authorize(consent))));
	const funded = await Promise.all(plans.map((p) => p.finalize(consent, auth)));
	const old = Transaction.fromBuffer(
		proof.encodeTx(channel.result.transaction)
	);
	const candidate = Transaction.fromBuffer(funded[0].transaction);
	/** Device `me`'s view of holder `holder`'s commitment on `tx`, as the splice exits test's. */
	const holderOf = (
		holder: number,
		tx: Transaction,
		amount: number,
		balance: number
	): UpdateHolder => {
		const t = spliceTrees(holder);
		const commitment = new Transaction();
		commitment.version = 2;
		commitment.locktime = 0x2000000a;
		commitment.addInput(tx.getHash(), 0, 0x80000000);
		commitment.addOutput(t.local.output, amount);
		commitment.addOutput(t.remote.output, amount);
		return {
			tx: commitment,
			point: pub(61 + holder),
			localBalanceMsat: BigInt(balance) * 1000n,
			remoteBalanceMsat: BigInt(balance) * 1000n,
			htlcs: [],
			htlcOutputs: [],
			outputMap: {
				toLocal: 0,
				toRemote: 1,
				htlcs: [],
				htlcOriginalIndices: []
			},
			keys: t.keys as UpdateHolder['keys'],
			toSelfDelay: 12
		};
	};
	const views = devices.map((_, i) => {
		const branch = (
			tx: Transaction,
			keys: number[],
			amount: number,
			balance: number
		): {
			funding: {
				fundingTxHex: string;
				fundingOutputIndex: number;
				localFundingPubkey: string;
				remoteFundingPubkey: string;
				localFundingKeyIndex: number;
			};
			local: UpdateHolder;
			remote: UpdateHolder;
		} => ({
			funding: {
				fundingTxHex: tx.toHex(),
				fundingOutputIndex: 0,
				localFundingPubkey: hex(pub(keys[i])),
				remoteFundingPubkey: hex(pub(keys[1 - i])),
				localFundingKeyIndex: 11 + i
			},
			local: holderOf(i, tx, amount, balance),
			remote: holderOf(1 - i, tx, amount, balance)
		});
		return {
			layoutDigest: Buffer.alloc(32, 0x54),
			finalDigest,
			paymentBasepoints: pair([pub(35), pub(36)]),
			fundingFeeratePerkw: 250,
			parent: branch(old, OPENED_KEYS, 550, 600),
			candidate: branch(candidate, [45, 46], 525, 575)
		};
	});
	const signatures = pair(
		await Promise.all(
			wallets.map((w, i) => w.signSpliceExits(ctx[i], views[i]))
		)
	);
	const verified = await Promise.all(
		wallets.map((w, i) => w.verifySpliceExits(ctx[i], views[i], signatures))
	);
	for (const [i, w] of wallets.entries()) {
		const exact = (
			b: 'parent' | 'candidate',
			side: 'local' | 'remote'
		): Transaction => {
			const funding = b === 'parent' ? old : candidate;
			const tx = Transaction.fromHex(views[i][b][side].tx.toHex());
			const c = tapchannelmsg.decodeCommitment(
				Buffer.from(verified[i][b][side].proofs, 'hex')
			);
			tx.outs = (
				c.localAssets[0] ?? c.remoteAssets[0]
			).proof.anchorTx.txOut.map((o) => ({
				value: Number(o.value),
				script: Buffer.from(o.pkScript)
			}));
			if (side === 'local') {
				const prev = funding.outs[0];
				const key =
					b === 'parent'
						? fundingPrivateKey(OPENED_KEYS, channel.result.fundingRoot)
						: fundingPrivateKey([45, 46], funded[i].fundingRoot);
				tx.setWitness(0, [
					Buffer.from(
						ecc.signSchnorr(
							tx.hashForWitnessV1(0, [prev.script], [prev.value], 0),
							key
						)
					)
				]);
			}
			return tx;
		};
		await w.retainSpliceExits(ctx[i], views[i], {
			parent: {
				local: exact('parent', 'local'),
				remote: exact('parent', 'remote')
			},
			candidate: {
				local: exact('candidate', 'local'),
				remote: exact('candidate', 'remote')
			}
		});
	}
	const msg = proof.decodeTx(candidate.toBuffer());
	await channel.env.wallet.broadcast(msg);
	const block = await channel.env.chain.waitForConfirmation(msg, 2);
	const blockHash = Buffer.from(proof.blockHash(block.header))
		.reverse()
		.toString('hex');
	for (const [i, w] of wallets.entries()) {
		const anchor = {
			channelId: ctx[i].channelId,
			finalDigest: hex(finalDigest),
			fundingTxid: candidate.getId(),
			fundingOutputIndex: 0,
			blockHash,
			blockHeight: block.height
		};
		const state = {
			...anchor,
			localBlockHash: blockHash,
			peerFundingTxid: candidate.getId(),
			adopted: true,
			needsReconciliation: false
		};
		const chain = devices[i].wallet.chain;
		const before = chain.isAnchorUnspent.bind(chain);
		chain.isAnchorUnspent = async (op, script): Promise<boolean> =>
			op.hash.equals(candidate.getHash())
				? !!candidate.outs[op.index]?.script.equals(script)
				: before(op, script);
		const observation = {
			...anchor,
			currentLock: (): typeof state => state
		};
		await w.verifySpliceFunding(observation);
		await w.confirmSpliceFunding(observation);
	}
	return {
		devices,
		parent: {
			tx: msg,
			index: 0,
			value: BigInt(candidate.outs[0].value),
			keys: { opener: pub(45), acceptor: pub(46) },
			root: Buffer.from(funded[0].fundingRoot)
		},
		holders: views.map((v): [UpdateHolder, UpdateHolder] => [
			v.candidate.local,
			v.candidate.remote
		]),
		keyIndex: [11, 12]
	};
};

/** The layout digest the plan worlds hand prepare, as T2b's cases do. */
export const LAYOUT_DIGEST = createHash('sha256')
	.update(Buffer.from('the engine layout digest'))
	.digest();

/** Both plans of a world through finalize, as the engine drives them. */
export interface Finalized {
	layoutDigest: Buffer;
	pair: [Buffer, Buffer];
	plans: [IAssetConversionPlan, IAssetConversionPlan];
	consents: [Buffer, Buffer];
	authorizations: [Buffer, Buffer];
	/** Equal at both hosts. */
	funding: IAssetConversionFunding;
	/** The layout, as either host describes it. */
	description: IAssetConversionDescription;
}

/** A world's two plans through finalize, initiator first (as PT's P2). */
export const finalized = async (
	w: World,
	layoutDigest: Buffer = LAYOUT_DIGEST
): Promise<Finalized> => {
	const pair = await w.pair();
	const description = await w.initiator.describe(pair);
	const plans: [IAssetConversionPlan, IAssetConversionPlan] = [
		await w.initiator.prepare(pair, layoutDigest),
		await w.acceptor.prepare(pair, layoutDigest)
	];
	const consents: [Buffer, Buffer] = [
		await plans[0].consent(),
		await plans[1].consent()
	];
	const authorizations: [Buffer, Buffer] = [
		await plans[0].authorize(consents),
		await plans[1].authorize(consents)
	];
	const funding = await plans[0].finalize(consents, authorizations);
	await plans[1].finalize(consents, authorizations);
	return {
		layoutDigest: Buffer.from(layoutDigest),
		pair,
		plans,
		consents,
		authorizations,
		funding,
		description
	};
};

/**
 * The engine's final digest of a finalized world, written out here from
 * LAY:824-850 rather than through the host's helper, which E2 pins
 * against the engine's own.
 */
export const finalDigestOf = (w: World, f: Finalized): Buffer => {
	const sha = (b: Buffer): Buffer => createHash('sha256').update(b).digest();
	return sha(
		Buffer.concat([
			Buffer.from('beignet/asset-conversion/final/v1\0', 'ascii'),
			f.layoutDigest,
			sha(Buffer.from(w.terms.targetType, 'hex')),
			Transaction.fromBuffer(f.funding.transaction).getHash(),
			f.funding.fundingRoot ?? Buffer.alloc(32),
			sha(f.authorizations[0]),
			sha(f.authorizations[1]),
			f.funding.proofDigest
		])
	);
};

/** The commitment fee with no HTLC and the two anchors, the opener's output's cost. */
export const openerCostSats = (feeratePerKw: number): number =>
	Math.floor((968 * feeratePerKw) / 1000) + 660;

/**
 * A holder's view of a commitment at state `n` over `funding`'s output
 * `index`, as an engine's view gives it: device `me`'s view of holder
 * `holder`'s commitment, keys from UW's basepoints and points, its own
 * output `values[0]` and its peer's `values[1]` in sats (an output of 0
 * left out), two anchors, and `balances` in msat.
 */
export const holderView = (o: {
	me: number;
	holder: number;
	n: number;
	funding: Transaction;
	index: number;
	values: [number, number];
	balances: { local: bigint; remote: bigint };
	/** The holder's point, UW's at `n` when left out. */
	point?: Buffer;
}): UpdateHolder => {
	const p = o.point ?? updatePoint(o.holder, o.n);
	const k = engineChannel.deriveCommitmentKeys(
		bp(o.me),
		bp(1 - o.me),
		p,
		o.me === o.holder
	);
	const s = openingScripts();
	const tx = new Transaction();
	tx.version = 2;
	tx.locktime = 0x20000000 + o.n;
	tx.addInput(o.funding.getHash(), o.index, 0x80000000);
	const remotePayment = bp(1 - o.holder).paymentBasepoint;
	const outputs: { script: Buffer; value: number; name: string }[] = [
		{
			script: s.buildTaprootToLocalOutput(
				k.revocationPubkey,
				k.localDelayedPubkey,
				12,
				undefined,
				'final'
			).output,
			value: o.values[0],
			name: 'toLocal'
		},
		{
			script: s.buildTaprootToRemoteOutput(remotePayment, undefined, 'final')
				.output,
			value: o.values[1],
			name: 'toRemote'
		},
		{
			script: s.buildTaprootAnchorOutput(k.localDelayedPubkey).output,
			value: 330,
			name: 'anchorLocal'
		},
		{
			script: s.buildTaprootAnchorOutput(remotePayment).output,
			value: 330,
			name: 'anchorRemote'
		}
	].filter((out) => out.value > 0);
	const outputMap: Record<string, number> = {};
	for (const out of outputs)
		outputMap[out.name] = tx.addOutput(out.script, out.value);
	return {
		point: p,
		keys: k,
		toSelfDelay: 12,
		localBalanceMsat: o.balances.local,
		remoteBalanceMsat: o.balances.remote,
		tx,
		outputMap: { ...outputMap, htlcs: [], htlcOriginalIndices: [] },
		htlcs: [],
		htlcOutputs: []
	};
};

/** The opened channel's funding key index, as UW's rounds name it. */
const OPENED_KEY_INDEX = 1;

/**
 * The views both hosts sign and verify a finalized world's exits against,
 * as the engine's `hostViews` builds them for `s` (fact 2): the channel's
 * terms in UW's basepoints at the terms' commitment feerate, the parent's
 * holders at N on its funding (a secured world's the round's own views),
 * the candidate's at the same points on `final`'s funding with the terms'
 * balances and carriers, and to bitcoin the layout's withdrawals.
 */
export const exitViews = (
	w: World,
	s: WorldSide,
	f: Finalized
): IAssetConversionHostExitViews => {
	const t = w.terms;
	const me = s.ctx.isOpener ? 0 : 1;
	const mine: 'opener' | 'acceptor' = s.ctx.isOpener ? 'opener' : 'acceptor';
	const theirs: 'opener' | 'acceptor' = s.ctx.isOpener ? 'acceptor' : 'opener';
	const n = Number(s.ctx.parent.stateNumber);
	const F = t.firstCommitment.commitmentFeeratePerKw;
	const points = (i: number, funding: Buffer): Record<string, string> => ({
		fundingPubkey: hex(funding),
		...base(i),
		firstPerCommitmentPoint: hex(updatePoint(i, 0))
	});
	const terms = {
		localBasepoints: points(me, w.parent.keys[mine]),
		remoteBasepoints: points(1 - me, w.parent.keys[theirs]),
		localToSelfDelay: 12,
		remoteToSelfDelay: 12,
		localDustLimitSatoshis: Number(t.candidate.dustLimitSats[mine]),
		remoteDustLimitSatoshis: Number(t.candidate.dustLimitSats[theirs]),
		commitmentFeeratePerKw: F
	} as IAssetConversionHostExitViews['terms'];
	const parentTx = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
	// To bitcoin at state 0 the parent's commitments are the opening's, whose
	// exits SF builds with two 550-sat outputs (#2151 T3b reads them).
	const parentHolder = (holder: number): UpdateHolder =>
		w.spliced
			? w.spliced.holders[me][holder === me ? 0 : 1]
			: view(
					me,
					holder,
					n,
					parentTx,
					[],
					!w.toAsset && n === 0 ? 550 : undefined
				);
	const candidateTx = Transaction.fromBuffer(f.funding.transaction);
	const index = f.description.outputs.findIndex((x) => x.kind === 'funding');
	const balance = {
		opener: BigInt(t.firstCommitment.balanceMsat.opener),
		acceptor: BigInt(t.firstCommitment.balanceMsat.acceptor)
	};
	/** A role's output in every commitment: the opener pays the fee and anchors. */
	const carrier = (role: 'opener' | 'acceptor'): number =>
		Number(balance[role] / 1000n) - (role === 'opener' ? openerCostSats(F) : 0);
	const candidateHolder = (holder: number): UpdateHolder => {
		const own = holder === 0 ? 'opener' : 'acceptor';
		const other = holder === 0 ? 'acceptor' : 'opener';
		return holderView({
			me,
			holder,
			n,
			funding: candidateTx,
			index,
			values: [carrier(own), carrier(other)],
			balances: { local: balance[mine], remote: balance[theirs] },
			// The candidate's points are the parent's at N.
			...(w.spliced && { point: parentHolder(holder).point })
		});
	};
	const keys = (k: ByOpeningRole<Buffer>): [string, string] => [
		hex(k[mine]),
		hex(k[theirs])
	];
	const [parentLocal, parentRemote] = keys(w.parent.keys);
	const [candidateLocal, candidateRemote] = keys(w.candidateKeys);
	const parent = {
		channelType: s.ctx.parent.channelType,
		funding: {
			fundingTxHex: parentTx.toHex(),
			fundingOutputIndex: w.parent.index,
			localFundingPubkey: parentLocal,
			remoteFundingPubkey: parentRemote,
			localFundingKeyIndex: w.spliced?.keyIndex[me] ?? OPENED_KEY_INDEX
		},
		local: parentHolder(me),
		remote: parentHolder(1 - me)
	};
	const candidate = {
		channelType: t.targetType,
		funding: {
			fundingTxHex: candidateTx.toHex(),
			fundingOutputIndex: index,
			localFundingPubkey: candidateLocal,
			remoteFundingPubkey: candidateRemote,
			localFundingKeyIndex: 9
		},
		local: candidateHolder(me),
		remote: candidateHolder(1 - me)
	};
	const own = s.ctx.isInitiator ? 0n : 1n;
	const payments = [bp(me).paymentBasepoint, bp(1 - me).paymentBasepoint] as [
		Buffer,
		Buffer
	];
	return {
		terms,
		originalInitiator: s.ctx.isOpener,
		finalDigest: finalDigestOf(w, f),
		layoutDigest: Buffer.from(f.layoutDigest),
		fundingFeeratePerkw: t.fees.feeratePerKw,
		paymentBasepoints: s.ctx.isInitiator
			? payments
			: [payments[1], payments[0]],
		...(w.toAsset
			? {
					parent: { type: 'plain', ...parent },
					candidate: {
						type: 'asset',
						...candidate,
						fundingRoot: Buffer.from(f.funding.fundingRoot!)
					}
				}
			: {
					parent: {
						type: 'asset',
						...parent,
						fundingRoot: Buffer.from(w.parent.root!)
					},
					candidate: { type: 'plain', ...candidate },
					withdrawals: f.description.movements.map((m) => ({
						assetId: m.assetId,
						from: m.from,
						outputSerial: m.outputSerial,
						outputIndex: f.description.outputs.findIndex(
							(o) => o.serialId === m.outputSerial
						),
						units: m.units,
						owner: ((m.outputSerial & 1n) === own ? 'local' : 'remote') as
							'local' | 'remote'
					}))
				})
	};
};

/** The four exact commitments of a branch pair, by branch and holder. */
export type ExactCommitments = Record<
	'parent' | 'candidate',
	Record<'local' | 'remote', Transaction>
>;

/**
 * The exact commitments the engine hands `s`'s retain (#2151 T3b), as UW's
 * `exactCommitment` builds a round's: each holder view of `views`, an asset
 * branch's with the outputs its evidence's proofs anchor, the local one
 * signed by `fundingPrivateKey` over its funding output: the candidate's
 * keys with `final`'s root (none to bitcoin), the parent's with its root
 * (none for a plain parent).
 */
export const exactOf = (
	w: World,
	s: WorldSide,
	f: Finalized,
	evidence: IAssetConversionExitEvidence,
	views: IAssetConversionHostExitViews = exitViews(w, s, f)
): ExactCommitments => {
	const ids = (k: ByOpeningRole<Buffer>): number[] =>
		[k.opener, k.acceptor].map((key) => {
			for (let n = 1; n < 256; n++) if (pub(n).equals(key)) return n;
			throw Error('a world key of no fixture byte');
		});
	const keys = {
		parent: fundingPrivateKey(
			ids(w.parent.keys),
			w.toAsset ? Buffer.alloc(0) : w.parent.root!
		),
		candidate: fundingPrivateKey(
			ids(w.candidateKeys),
			w.toAsset ? f.funding.fundingRoot! : Buffer.alloc(0)
		)
	};
	const build = (
		b: 'parent' | 'candidate',
		side: 'local' | 'remote'
	): Transaction => {
		const v = views[b];
		const tx = Transaction.fromBuffer(v[side].tx.toBuffer());
		const exit = evidence[b]?.[side];
		if (exit) {
			const c = tapchannelmsg.decodeCommitment(Buffer.from(exit.proofs, 'hex'));
			const anchor = (c.localAssets[0] ?? c.remoteAssets[0]).proof.anchorTx;
			tx.outs = anchor.txOut.map((o) => ({
				script: Buffer.from(o.pkScript),
				value: Number(o.value)
			}));
		}
		if (side === 'local') {
			const funding = Transaction.fromHex(v.funding.fundingTxHex);
			const prev = funding.outs[v.funding.fundingOutputIndex];
			tx.setWitness(0, [
				Buffer.from(
					ecc.signSchnorr(
						tx.hashForWitnessV1(0, [prev.script], [prev.value], 0),
						keys[b]
					)
				)
			]);
		}
		return tx;
	};
	return {
		parent: {
			local: build('parent', 'local'),
			remote: build('parent', 'remote')
		},
		candidate: {
			local: build('candidate', 'local'),
			remote: build('candidate', 'remote')
		}
	};
};

const defaultCoins = (toAsset: boolean): CoinSpec[] => [
	{ kind: 'p2wpkh', value: toAsset ? 50_000n : 200_000n }
];
