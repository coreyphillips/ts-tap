import { Psbt } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import {
	asset,
	lightning,
	proof,
	TapError,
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
import {
	conversionAttemptKey,
	conversionReservation,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import { hex, normalized, point } from '../src/lightning-dual-funding-data';
import { delayedAssetPayout } from '../src/lightning-dual-revocation';
import {
	scripts,
	type AssetOpenPair,
	type ByOpeningRole,
	type IAssetConversionBitcoin,
	type IAssetConversionContext,
	type IAssetConversionDescription,
	type IAssetConversionParentFacts,
	type IAssetConversionPlan,
	type IAssetConversionTerms,
	type IAssetConversionTermsContext,
	type IAssetNode
} from '../src/lightning-engine';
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
import { fundingInternal } from './lightning-dual-splice-test-keys';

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
}

export interface CoinSpec {
	kind: 'p2wpkh' | 'p2tr' | 'p2sh' | 'p2wsh';
	value: bigint;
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
		...(internalKey && !spec.noKey && { internalKey })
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
				: f.coins.filter((c) => !f.frozen.has(c.outpoint));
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
			verification: fx.verification as unknown as MintedCoin['verification']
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

let opened: ReturnType<typeof openingFixture> | undefined;
/**
 * SF's single-issuance opening, generation 5 and confirmed, its funding
 * key the engine's own: made once per process, each world taking two fresh
 * devices of it. Its exits need the engine's payout revocation keys.
 */
export const openedChannel = (): ReturnType<typeof openingFixture> =>
	(opened ??= openingFixture(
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
	));
type OpenedDevice = Awaited<
	ReturnType<Awaited<ReturnType<typeof openingFixture>>['device']>
>;

/** A side over an opened device's own store, wallet and ring. */
const openedSide = (device: OpenedDevice): ConversionSide => {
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
	const channel = o.plan && !o.toAsset ? await openedChannel() : undefined;
	const facts = parentFacts({
		...(channel && {
			parentValueSats: '100000',
			balanceMsat: { opener: '60000000', acceptor: '40000000' }
		}),
		// An asset candidate holds at most 83 HTLCs a side, which the
		// engine's record limits check: CF's 483 suit a plain one only.
		...(o.plan &&
			o.toAsset && { maxAcceptedHtlcs: { opener: 30, acceptor: 40 } }),
		...o.facts
	});
	const parent: WorldParent = channel
		? {
				tx: channel.result.transaction,
				index: 0,
				value: 100_000n,
				keys: { opener: pub(OPENED_KEYS[0]), acceptor: pub(OPENED_KEYS[1]) },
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
	const make = async (
		side: 'taker' | 'giver',
		ring: TestKeys
	): Promise<WorldSide> => {
		const opener = (side === 'taker') === (takerRole === 'opener');
		const device = channel && (await channel.device(opener ? 0 : 1, 5));
		if (device) await device.importConfirmed();
		const made = device
			? openedSide(device)
			: await conversionSide({ attached: false });
		const funding = fakeFunding(
			side === 'giver' ? (o.coins ?? defaultCoins(o.toAsset)) : []
		);
		if (side === 'giver') giverFunding = funding;
		const wallet = made.wallet as unknown as Record<string, unknown>;
		if (!device) wallet.keys = ring;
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
			const chain = (device?.wallet.chain ?? {}) as Record<string, unknown>;
			const before = device?.wallet.chain.isAnchorUnspent.bind(
				device.wallet.chain
			);
			Object.assign(chain, {
				getTransaction,
				isAnchorUnspent: async (
					op: asset.OutPoint,
					script: Buffer
				): Promise<boolean> => {
					const at = point(op);
					const own = giverFunding?.coins.find((c) => c.outpoint === at);
					if (own) return own.script.equals(script);
					if (at === parentTxid + ':' + parent.index)
						return parent.tx.txOut[parent.index].pkScript.equals(script);
					return before
						? before(op, script)
						: coin.verification.isAnchorUnspent(op, script);
				}
			});
			wallet.chain = chain;
			if (!device)
				wallet.freighter = {
					verifierContext: (): lightning.DualFundingVerification['context'] =>
						coin.verification.context
				};
		}
		if (!device)
			// The store's own listing, so reservations show in it.
			delete (made.wallet.stores.assets as { listAssets?: unknown }).listAssets;
		const ctx = termsContext({
			channelId: channel?.attempt ?? termsContext().channelId,
			peer: hex(nodeKey(side === 'taker' ? 'giver' : 'taker')),
			attempt: Buffer.from(attempt),
			isOpener: opener,
			isInitiator: (side === 'giver') === (o.giverInitiates === true),
			direction: o.toAsset ? 'to-asset' : 'to-plain',
			parent: {
				txid: o.plan ? parentTxid : termsContext().parent.txid,
				outputIndex: o.plan ? parent.index : 1,
				stateNumber: channel ? '0' : '7',
				type: o.toAsset ? 'plain' : 'asset',
				channelType: '00'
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
				channelType: '00',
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
			ring: device ? (device.wallet.keys as unknown as TestKeys) : ring,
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
	if (!o.toAsset && !channel) {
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
			])())
	};
};

const defaultCoins = (toAsset: boolean): CoinSpec[] => [
	{ kind: 'p2wpkh', value: toAsset ? 50_000n : 200_000n }
];
