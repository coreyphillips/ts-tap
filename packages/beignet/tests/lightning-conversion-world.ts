import { Psbt } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import {
	asset,
	proof,
	TapError,
	tapgarden,
	WalletErrorCode,
	type tapfreighter,
	type tapsend
} from 'ts-tap';
import {
	fixture as fundingFixture,
	pub
} from '../../../tests/unit/dual_funding_fixtures';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import { conversionReservation } from '../src/lightning-dual-conversion-store';
import { hex, point } from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionContext,
	IAssetConversionParentFacts,
	IAssetConversionTerms,
	IAssetConversionTermsContext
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
	GIVER_HEX,
	TAKER,
	TAKER_HEX,
	termsContext,
	type ConversionSide
} from './lightning-conversion-fixture';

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
			seed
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
}

export interface World {
	toAsset: boolean;
	attempt: Buffer;
	tag: string;
	terms: IAssetConversionTerms;
	giver: WorldSide;
	taker: WorldSide;
	minted: MintedCoin;
}

/** A conversion both hosts verified, ready to propose. */
export const conversionWorld = async (o: WorldOptions): Promise<World> => {
	const coin = await mintedCoin();
	const takerRole = o.takerRole ?? 'opener';
	const attempt = Buffer.alloc(32, o.attempt ?? 0xa1);
	const quote = {
		toAsset: o.toAsset,
		feeratePerKw: o.feeratePerKw ?? 1_000,
		...(o.toAsset && { asset: { assetId: coin.assetId }, rate: DEAR })
	};
	const make = async (
		side: 'taker' | 'giver',
		ring: TestKeys
	): Promise<WorldSide> => {
		const made = await conversionSide({ attached: false });
		const funding = fakeFunding(
			side === 'giver' ? (o.coins ?? defaultCoins(o.toAsset)) : []
		);
		const wallet = made.wallet as unknown as Record<string, unknown>;
		wallet.keys = ring;
		wallet.anchor = funding.anchor;
		wallet.chain = {
			getTransaction: async (txid: string): Promise<proof.MsgTx> => {
				const found = funding.coins.find((c) =>
					c.outpoint.startsWith(txid + ':')
				);
				if (!found) throw Error('no such transaction');
				return funding.transactions.get(txid) ?? found.tx;
			}
		};
		// The store's own listing, so reservations show in it.
		delete (made.wallet.stores.assets as { listAssets?: unknown }).listAssets;
		const ctx = termsContext({
			peer: side === 'taker' ? GIVER_HEX : TAKER_HEX,
			attempt: Buffer.from(attempt),
			isOpener: (side === 'taker') === (takerRole === 'opener'),
			isInitiator: (side === 'giver') === (o.giverInitiates === true),
			direction: o.toAsset ? 'to-asset' : 'to-plain',
			parent: {
				txid: termsContext().parent.txid,
				outputIndex: 1,
				stateNumber: '7',
				type: o.toAsset ? 'plain' : 'asset',
				channelType: '00'
			},
			facts: parentFacts(o.facts)
		});
		const { facts: _facts, ...engine } = ctx;
		const world = Object.assign(made, {
			ctx: engine,
			terms: ctx,
			ring,
			funding,
			propose: async (): Promise<Buffer> =>
				made.host.proposeConversion(
					{
						...engine,
						attempt: Buffer.from(engine.attempt),
						parent: { ...engine.parent }
					},
					JSON.parse(JSON.stringify(terms)) as IAssetConversionTerms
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
			}
		}) as WorldSide;
		await made.host.attach(made.wallet);
		return world;
	};
	const taker = await make('taker', new TestKeys(Buffer.alloc(32, 21)));
	const giver = await make('giver', new TestKeys(Buffer.from(coin.seed)));
	taker.book.put(conversionAccepted(GIVER, quote), 'peer');
	giver.book.put(conversionAccepted(TAKER, quote), 'local');
	if (o.toAsset && !o.noUnits) {
		await giver.wallet.stores.assets.putAsset({ ...coin.record });
		await giver.wallet.stores.proofs.putProofFile(
			coin.record.assetId,
			coin.record.scriptKey,
			coin.file,
			coin.record.anchorOutPoint
		);
	}
	if (!o.toAsset) {
		taker.ledger(takerRole === 'opener', [
			{ assetId: ASSET, local: 500_000n, peer: 100_000n }
		]);
		giver.ledger(takerRole !== 'opener', [
			{ assetId: ASSET, local: 100_000n, peer: 500_000n }
		]);
	}
	const starter = o.giverInitiates ? giver : taker;
	const { attempt: _attempt, ...start } = starter.terms;
	const terms = await starter.host.conversionTerms(
		start as Omit<IAssetConversionTermsContext, 'attempt'>,
		{
			reference: conversionRequest(quote).id
		}
	);
	const digest = conversionTermsDigest(JSON.stringify(terms));
	for (const side of o.giverInitiates ? [giver] : [taker, giver])
		if (!(await side.host.verifyConversionTerms(side.terms, terms, digest)))
			throw Error(
				'the world could not verify its terms: ' +
					String((side.errors[side.errors.length - 1] as Error)?.message)
			);
	return {
		toAsset: o.toAsset,
		attempt,
		tag: conversionReservation(attempt.toString('hex')),
		terms,
		giver,
		taker,
		minted: coin
	};
};

const defaultCoins = (toAsset: boolean): CoinSpec[] => [
	{ kind: 'p2wpkh', value: toAsset ? 50_000n : 200_000n }
];
