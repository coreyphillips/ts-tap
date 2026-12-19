import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import { BIP32Factory } from 'bip32';
import {
	crypto as bitcoinCrypto,
	payments,
	Psbt,
	script as bitcoinScript,
	Transaction
} from 'bitcoinjs-lib';
import {
	proof,
	TapError,
	tappsbt,
	WalletErrorCode,
	type tapfreighter,
	type tapsend
} from 'ts-tap';
import { BeignetErrorCode, TAP_KEY_PURPOSE, tapKeyPath } from '../src/keys';
import type { ConversionProposal } from '../src/lightning-conversion-propose';
import { conversionAttemptKey } from '../src/lightning-dual-conversion-store';
import { hex, point, unbytes } from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionContext,
	IAssetConversionExitEvidence,
	IAssetConversionHostExitViews
} from '../src/lightning-engine';
import {
	bip86,
	coinTx,
	conversionWorld,
	exactOf,
	exitViews,
	finalDigestOf,
	finalized,
	type CoinSpec,
	type ExactCommitments,
	type Finalized,
	type World,
	type WorldCoin,
	type WorldOptions,
	type WorldSide
} from './lightning-conversion-world';
import type { TestKeys } from '../../../tests/unit/tapgarden_fixtures';

/*
 * T4a1's signing wallet and its retained worlds, shared by the funding
 * signature's tests (#2151 T4a1) and the cancel's (T4b1): moved here from
 * lightning-conversion-funding.test.ts unchanged, then given what the
 * cancel reads of Beignet's wallet: each coin's height, coins added after
 * the proposal, `walletCoins` through the world's anchor and
 * `reserveSpliceBitcoin`, each refusing where Beignet's refuses.
 */

export const ctxOf = (s: WorldSide): IAssetConversionContext => ({
	...s.ctx,
	attempt: Buffer.from(s.ctx.attempt),
	parent: { ...s.ctx.parent }
});
export const proposalOf = (raw: Buffer): ConversionProposal =>
	JSON.parse(raw.toString('utf8')) as ConversionProposal;
const recordOf = (s: WorldSide, w: World): Record<string, unknown> =>
	JSON.parse(s.conversionRows()[conversionAttemptKey(hex(w.attempt))]);
/*
 * The signing wallet: a fake of Beignet's Bitcoin wallet whose coins have
 * BIP 32 keys (P2WPKH at m/84', BIP 86 at m/86') and whose anchors are
 * signed with their TAP key, tweaked by the PSBT's merkle root. Its
 * fundTransfer writes the reservation and each input's derivations as
 * Beignet's does, and its checkReservedSpliceBitcoin and
 * signTransferInputs refuse where Beignet's checkFunding and
 * signSelectedInputs refuse.
 */

const bip32 = BIP32Factory(ecc);
export const ROOT = bip32.fromSeed(Buffer.alloc(32, 0x5c));
/** Beignet's funding reservation key in the PSBT's global map. */
export const FUNDING_KEY = Buffer.concat([
	Buffer.from([0xfc, 6]),
	Buffer.from('ts-tap'),
	Buffer.from([0])
]);
/** A TAP key's path, as Beignet's keys derive it on regtest. */
export const TAP_PATH = new RegExp(
	`^m/${TAP_KEY_PURPOSE}'/1'/0'/(\\d+)'/0/(\\d+)$`
);
export const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');

/** What a test reads of the signing wallet, and sets to change what it does. */
export interface Signing {
	/** The fake chain: every transaction a PSBT input may spend, by display txid. */
	chain: Map<string, Transaction>;
	/** How many times signTransferInputs was called, before any of its checks. */
	asked: number;
	/** The indices of each signTransferInputs call that signed. */
	signed: number[][];
	/** Whether the wallet lock was held at each signing. */
	locked: boolean[];
	/** Each release, reservation and funding call the wallet was asked for. */
	calls: string[];
	/** While set, signTransferInputs waits for it once its checks passed. */
	gate?: Promise<void>;
	/** While set, changes input `n`'s stack before it is returned. */
	corrupt?: (n: number, stack: Buffer[]) => Buffer[];
	/** While set, adds a stack for input `extra`, which was not asked for. */
	extra?: number;
	/** The coins, as the world's fake chain lists them. */
	coins: WorldCoin[];
	/**
	 * Adds a coin of `spec` the wallet holds from now on, after the
	 * proposal (#2151 T4b1): its own BIP 32 key and its transaction on the
	 * fake chain, listed by `walletCoins` and selectable by `fundTransfer`.
	 */
	addCoin(spec: CoinSpec): WorldCoin & { path: string };
	/** While set, `reserveSpliceBitcoin` refuses with it once it has frozen its first coin. */
	refuseReserve?: Error;
}

/** A key pair that signs a taproot key path of `priv` under `root`. */
export const tweaked = (
	priv: Buffer,
	root?: Buffer
): {
	publicKey: Buffer;
	sign(h: Buffer): Buffer;
	signSchnorr(h: Buffer): Buffer;
} => {
	const P = Buffer.from(ecc.pointFromScalar(priv, true)!);
	const d = P[0] === 3 ? Buffer.from(ecc.privateNegate(priv)) : priv;
	const t = bitcoinCrypto.taggedHash(
		'TapTweak',
		Buffer.concat([P.subarray(1), root ?? Buffer.alloc(0)])
	);
	const k = Buffer.from(ecc.privateAdd(d, t)!);
	return {
		publicKey: Buffer.from(ecc.pointFromScalar(k, true)!),
		sign: (h): Buffer => Buffer.from(ecc.sign(h, k)),
		signSchnorr: (h): Buffer => Buffer.from(ecc.signSchnorr(h, k))
	};
};

/**
 * The giver's wallet of `w` made a signing one, before it proposes: its
 * coins of `specs` with BIP 32 keys, in place of the world's, and its
 * funding anchor wrapped around the world's fake, whose selection and
 * freezing it keeps.
 */
export const signingWallet = (
	w: World,
	specs: readonly CoinSpec[]
): Signing => {
	const s = w.giver;
	const ring = s.ring as TestKeys;
	/** A coin of `spec` at key `n`: P2WPKH at m/84', P2PKH at m/44', BIP 86 at m/86'. */
	const coinAt = (spec: CoinSpec, n: number): WorldCoin & { path: string } => {
		const purpose =
			spec.kind === 'p2wpkh' ? 84 : spec.kind === 'p2pkh' ? 44 : 86;
		const path = `m/${purpose}'/1'/0'/0/${n}`;
		const key = ROOT.derivePath(path).publicKey;
		const script =
			spec.kind === 'p2wpkh'
				? payments.p2wpkh({ pubkey: key }).output!
				: spec.kind === 'p2pkh'
					? payments.p2pkh({ pubkey: key }).output!
					: bip86(key);
		const tx = coinTx(script, spec.value, n);
		return {
			outpoint: point({ hash: proof.txid(tx), index: 0 }),
			tx,
			vout: 0,
			script,
			value: spec.value,
			path,
			...(spec.kind === 'p2tr' && { internalKey: key }),
			...(spec.height !== undefined && { height: spec.height })
		};
	};
	const coins: (WorldCoin & { path: string })[] = specs.map(coinAt);
	const signing: Signing = {
		chain: new Map(),
		asked: 0,
		signed: [],
		locked: [],
		calls: [],
		coins,
		addCoin: (spec) => {
			// Keys past the proposal's, each its own transaction.
			const coin = coinAt(spec, 100 + coins.length);
			coins.push(coin);
			onChain(coin.tx);
			return coin;
		}
	};
	const onChain = (tx: proof.MsgTx): void => {
		const t = Transaction.fromBuffer(proof.encodeTx(tx));
		signing.chain.set(t.getId(), t);
	};
	for (const c of coins) onChain(c.tx);
	onChain(w.parent.tx);
	onChain(w.minted.anchorTx);
	s.funding.coins = coins;
	// Who holds the wallet lock: the host holds it while it signs.
	let holders = 0;
	const wallet = s.wallet as unknown as Record<string, unknown>;
	const lock = s.wallet.lock;
	wallet.lock = <V>(scope: string, fn: () => Promise<V>): Promise<V> =>
		lock(scope, async () => {
			holders += scope === 'wallet' ? 1 : 0;
			try {
				return await fn();
			} finally {
				holders -= scope === 'wallet' ? 1 : 0;
			}
		});
	const assets = s.wallet.stores.assets as unknown as Record<
		string,
		(...args: unknown[]) => unknown
	>;
	for (const name of ['reserveAssets', 'releaseAssets']) {
		const inner = assets[name].bind(assets);
		assets[name] = (...args: unknown[]): unknown => {
			signing.calls.push(name);
			return inner(...args);
		};
	}
	/** The key of a derivation path: TAP's from the ring, a coin's from the root. */
	const keyAt = (path: string): { publicKey: Buffer; privateKey: Buffer } => {
		const tap = TAP_PATH.exec(path);
		if (!tap) {
			const node = ROOT.derivePath(path);
			return { publicKey: node.publicKey, privateKey: node.privateKey! };
		}
		const privateKey = ring.priv({
			family: Number(tap[1]),
			index: Number(tap[2])
		});
		return {
			publicKey: Buffer.from(ecc.pointFromScalar(privateKey, true)!),
			privateKey
		};
	};
	/** Beignet's checkFunding: the reservation, each of its coins an input frozen under its id. */
	const checkFunding = (psbt: Psbt): void => {
		const record = psbt.data.globalMap.unknownKeyVals?.find((v) =>
			v.key.equals(FUNDING_KEY)
		);
		if (!record)
			throw new TapError(
				WalletErrorCode.FundingLost,
				'PSBT has no funding reservation'
			);
		const reservation = JSON.parse(record.value.toString()) as {
			id: string;
			coins: string[];
		};
		const inputs = new Set(psbt.txInputs.map((i) => point(i)));
		if (
			!Array.isArray(reservation.coins) ||
			!reservation.coins.length ||
			reservation.coins.some(
				(coin) =>
					!inputs.has(coin) || s.funding.frozen.get(coin) !== reservation.id
			)
		)
			throw new TapError(
				WalletErrorCode.FundingLost,
				'fee input reservation is no longer owned'
			);
	};
	const world = s.wallet.anchor;
	const anchor = {
		...world,
		fundTransfer: async (
			template: tapsend.AnchorTemplate,
			feeRate: number,
			tag?: string,
			limits?: tapfreighter.FundingLimits
		): Promise<tapfreighter.FundedTransfer> => {
			signing.calls.push('fundTransfer');
			const funded = await world.fundTransfer(template, feeRate, tag, limits);
			const raw = Psbt.fromBase64(funded.psbt);
			const psbt = new Psbt();
			psbt.setVersion(raw.version);
			psbt.setLocktime(raw.locktime);
			const anchors = template.inputs.length;
			psbt.addUnknownKeyValToGlobal({
				key: FUNDING_KEY,
				value: Buffer.from(
					JSON.stringify({
						id: tag,
						coins: raw.txInputs.slice(anchors).map((i) => point(i))
					})
				)
			});
			raw.txInputs.forEach((input, i) => {
				const data = raw.data.inputs[i];
				const coin = coins.find((c) => c.outpoint === point(input));
				let derived: Partial<Psbt['data']['inputs'][number]>;
				if (i < anchors) {
					// As Beignet's fundTransfer: the anchor's own TAP key, its root.
					const a = template.inputs[i].anchor;
					if (!a.internalKey || a.bip32Derivation.length !== 1)
						throw new TapError(
							BeignetErrorCode.Key,
							'anchor has no owned key derivation'
						);
					const desc = tappsbt.keyDescFromBip32Derivation(a.bip32Derivation[0]);
					const path = tapKeyPath(1, desc.family, desc.index);
					if (!keyAt(path).publicKey.equals(a.internalKey))
						throw new TapError(
							BeignetErrorCode.Key,
							'anchor key does not belong to this wallet'
						);
					derived = {
						tapInternalKey: a.internalKey.subarray(1),
						tapMerkleRoot: a.merkleRoot,
						tapBip32Derivation: [
							{
								pubkey: a.internalKey.subarray(1),
								masterFingerprint: ROOT.fingerprint,
								path,
								leafHashes: []
							}
						]
					};
				} else {
					const key = keyAt(coin!.path).publicKey;
					derived = coin!.internalKey
						? {
								tapInternalKey: key.subarray(1),
								tapBip32Derivation: [
									{
										pubkey: key.subarray(1),
										masterFingerprint: ROOT.fingerprint,
										path: coin!.path,
										leafHashes: []
									}
								]
							}
						: {
								bip32Derivation: [
									{
										pubkey: key,
										masterFingerprint: ROOT.fingerprint,
										path: coin!.path
									}
								]
							};
				}
				psbt.addInput({
					hash: input.hash,
					index: input.index,
					sequence: input.sequence,
					witnessUtxo: data.witnessUtxo,
					...derived
				});
			});
			for (const out of raw.txOutputs)
				psbt.addOutput({ script: out.script, value: out.value });
			checkFunding(psbt);
			return { ...funded, psbt: psbt.toBase64() };
		},
		releaseFunding: async (tag: string): Promise<void> => {
			signing.calls.push('releaseFunding');
			return world.releaseFunding!(tag);
		},
		checkReservedSpliceBitcoin: (base64: string): void =>
			checkFunding(Psbt.fromBase64(base64)),
		/**
		 * Beignet's reserveSpliceBitcoin (#2151 T4b1): exact listed coins,
		 * native witness only, each frozen under the id unless another holds
		 * it, in a PSBT with each coin's derivation and the reservation
		 * record; any failure releases the whole id, as fundingAttempt does.
		 */
		reserveSpliceBitcoin: async (
			id: string,
			inputs: readonly {
				hash: Buffer;
				index: number;
				script: Buffer;
				value: bigint;
			}[]
		): Promise<string> => {
			signing.calls.push('reserveSpliceBitcoin');
			if (!inputs.length || inputs.length > 251)
				throw Error('Invalid local splice Bitcoin input count');
			const wanted = inputs.map((i) => point(i));
			if (new Set(wanted).size !== wanted.length)
				throw Error('Duplicate local splice Bitcoin input');
			try {
				const psbt = new Psbt();
				for (const [n, input] of inputs.entries()) {
					const own = coins.find((c) => c.outpoint === wanted[n]);
					if (
						!own ||
						own.value !== input.value ||
						!own.script.equals(input.script)
					)
						throw Error(
							'Splice Bitcoin input differs from the local wallet UTXO'
						);
					const key = keyAt(own.path).publicKey;
					const taproot = bip86(key).equals(input.script);
					if (
						!taproot &&
						!payments.p2wpkh({ pubkey: key }).output!.equals(input.script)
					)
						throw Error('Splice requires an owned native witness input');
					psbt.addInput({
						hash: input.hash,
						index: input.index,
						sequence: 0xfffffffd,
						witnessUtxo: { script: input.script, value: Number(input.value) },
						...(taproot
							? {
									tapInternalKey: key.subarray(1),
									tapBip32Derivation: [
										{
											pubkey: key.subarray(1),
											masterFingerprint: ROOT.fingerprint,
											path: own.path,
											leafHashes: []
										}
									]
								}
							: {
									bip32Derivation: [
										{
											pubkey: key,
											masterFingerprint: ROOT.fingerprint,
											path: own.path
										}
									]
								})
					});
					const owner = s.funding.frozen.get(own.outpoint);
					if (
						(owner !== undefined && owner !== id) ||
						s.funding.other.has(own.outpoint)
					)
						throw Error('Splice Bitcoin input was reserved elsewhere');
					s.funding.frozen.set(own.outpoint, id);
					if (signing.refuseReserve) throw signing.refuseReserve;
				}
				psbt.addUnknownKeyValToGlobal({
					key: FUNDING_KEY,
					value: Buffer.from(JSON.stringify({ id, coins: wanted }))
				});
				checkFunding(psbt);
				return psbt.toBase64();
			} catch (error) {
				await world.releaseFunding!(id);
				throw error;
			}
		},
		signTransferInputs: async (
			base64: string,
			indices: readonly number[]
		): Promise<Map<number, Buffer[]>> => {
			signing.asked++;
			const psbt = Psbt.fromBase64(base64);
			checkFunding(psbt);
			if (
				new Set(indices).size !== indices.length ||
				indices.some(
					(i) => !Number.isInteger(i) || i < 0 || i >= psbt.inputCount
				)
			)
				throw new TapError(
					BeignetErrorCode.Funding,
					'Invalid interactive signing input indexes'
				);
			const selected = new Set(indices);
			for (let i = 0; i < psbt.inputCount; i++) {
				const input = psbt.data.inputs[i];
				const prev = signing.chain.get(display(psbt.txInputs[i].hash));
				const spent = prev?.outs[psbt.txInputs[i].index];
				if (
					!spent ||
					!input.witnessUtxo ||
					!spent.script.equals(input.witnessUtxo.script) ||
					spent.value !== input.witnessUtxo.value
				)
					throw new TapError(
						BeignetErrorCode.Funding,
						'PSBT previous output does not match chain'
					);
				if (!selected.has(i)) continue;
				if (input.tapInternalKey) {
					const d = input.tapBip32Derivation?.find((x) =>
						keyAt(x.path).publicKey.subarray(1).equals(x.pubkey)
					);
					if (!d)
						throw new TapError(
							BeignetErrorCode.Key,
							'no owned taproot derivation'
						);
					const key = tweaked(keyAt(d.path).privateKey, input.tapMerkleRoot);
					if (
						!payments
							.p2tr({ pubkey: key.publicKey.subarray(1) })
							.output!.equals(spent.script)
					)
						throw new TapError(
							BeignetErrorCode.Key,
							'taproot tweak does not match previous output'
						);
					psbt.signInput(i, key);
				} else {
					const d = input.bip32Derivation?.find((x) =>
						keyAt(x.path).publicKey.equals(x.pubkey)
					);
					if (!d)
						throw new TapError(
							BeignetErrorCode.Key,
							'no owned input derivation'
						);
					psbt.signInput(i, ROOT.derivePath(d.path));
				}
			}
			checkFunding(psbt);
			signing.signed.push([...indices]);
			signing.locked.push(holders > 0);
			if (signing.gate) await signing.gate;
			const witnesses = new Map<number, Buffer[]>();
			for (const i of indices) {
				const input = psbt.data.inputs[i];
				const stack = input.tapKeySig
					? [Buffer.from(input.tapKeySig)]
					: [
							Buffer.from(input.partialSig![0].signature),
							Buffer.from(input.partialSig![0].pubkey)
						];
				witnesses.set(i, signing.corrupt ? signing.corrupt(i, stack) : stack);
			}
			if (signing.extra !== undefined)
				witnesses.set(signing.extra, [Buffer.alloc(64)]);
			return witnesses;
		}
	};
	wallet.anchor = anchor;
	return signing;
};

/** The order of the secp256k1 group, for a high-S signature. */
export const N = BigInt(
	'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);
/** A P2WPKH stack with its signature's S negated: valid, but high. */
export const highS = (stack: Buffer[]): Buffer[] => {
	const { signature, hashType } = bitcoinScript.signature.decode(stack[0]);
	const s = BigInt('0x' + hex(signature.subarray(32)));
	const high = Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex');
	return [
		bitcoinScript.signature.encode(
			Buffer.concat([signature.subarray(0, 32), high]),
			hashType
		),
		stack[1]
	];
};

/** What the engine hands a side's sign: the digest, the frozen candidate, this side's inputs and every prevout. */
export interface FundingArgs {
	finalDigest: Buffer;
	unsigned: Transaction;
	indices: number[];
	prevouts: { scripts: Buffer[]; values: bigint[] };
}
/** One side of a world through retain. */
export interface Side {
	s: WorldSide;
	views: IAssetConversionHostExitViews;
	evidence: IAssetConversionExitEvidence;
	exact: ExactCommitments;
	/** The engine's arguments for this side's sign. */
	args: FundingArgs;
}
export interface Retained {
	w: World;
	f: Finalized;
	sides: [Side, Side];
	giver: Side;
	taker: Side;
	/** The giver's signing wallet; undefined over Beignet's own. */
	signing: Signing;
}

/** The coins a world's giver signs with when a case names none: one of each kind. */
export const COINS: CoinSpec[] = [
	{ kind: 'p2wpkh', value: 1_200n },
	{ kind: 'p2tr', value: 200_000n }
];

/**
 * The engine's arguments for `s`'s sign, written out from the world: the
 * candidate's inputs whose outpoints are this side's proposal inputs, and
 * each input's prevout, the parent's output for the shared one.
 */
export const argsOf = (w: World, f: Finalized, s: WorldSide): FundingArgs => {
	const unsigned = Transaction.fromBuffer(f.funding.transaction);
	const parent = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
	const mine = s.ctx.isInitiator ? 0 : 1;
	const inputs = f.pair.flatMap((raw, side) =>
		proposalOf(raw).inputs.map((input) => {
			const prev = Transaction.fromBuffer(unbytes(input.prevTx));
			return {
				at: point({ hash: prev.getHash(), index: input.vout }),
				out: prev.outs[input.vout],
				own: side === mine
			};
		})
	);
	const indices: number[] = [];
	const scripts: Buffer[] = [];
	const values: bigint[] = [];
	unsigned.ins.forEach((input, n) => {
		const found = inputs.find((i) => i.at === point(input));
		const out = found
			? found.out
			: parent.getHash().equals(input.hash)
				? parent.outs[input.index]
				: undefined;
		if (!out) throw Error('an input of no proposal');
		if (found?.own) indices.push(n);
		scripts.push(Buffer.from(out.script));
		values.push(BigInt(out.value));
	});
	return {
		finalDigest: finalDigestOf(w, f),
		unsigned,
		indices,
		prevouts: { scripts, values }
	};
};
/** Fresh copies of `a`, as the engine hands each call its own. */
export const copyArgs = (a: FundingArgs): FundingArgs => ({
	finalDigest: Buffer.from(a.finalDigest),
	unsigned: Transaction.fromBuffer(a.unsigned.toBuffer()),
	indices: [...a.indices],
	prevouts: {
		scripts: a.prevouts.scripts.map((b) => Buffer.from(b)),
		values: [...a.prevouts.values]
	}
});
/** Sign at `x`'s side, over fresh copies of its arguments, each changed as given. */
export const sign = (
	x: Side,
	o: Partial<FundingArgs> & { ctx?: IAssetConversionContext } = {}
): Promise<Buffer[][]> => {
	const a = copyArgs({ ...x.args, ...o });
	return x.s.host.signConversionFunding(
		o.ctx ?? ctxOf(x.s),
		a.finalDigest,
		a.unsigned,
		a.indices,
		a.prevouts
	);
};

/**
 * A plan world finalized, its exits signed, verified and retained at both
 * sides, its giver's wallet a signing one over `coins` unless `install`
 * gives it another.
 */
export const retained = async (
	o: Omit<WorldOptions, 'plan' | 'coins'>,
	coins: readonly CoinSpec[] = COINS,
	install: (w: World) => Promise<Signing> = async (w) => signingWallet(w, coins)
): Promise<Retained> => {
	const w = await conversionWorld({ plan: true, ...o });
	const signing = await install(w);
	const f = await finalized(w);
	const shares: [Buffer, Buffer] = [
		await w.initiator.host.signConversionExits(
			ctxOf(w.initiator),
			exitViews(w, w.initiator, f)
		),
		await w.acceptor.host.signConversionExits(
			ctxOf(w.acceptor),
			exitViews(w, w.acceptor, f)
		)
	];
	const sides = [] as unknown as [Side, Side];
	for (const s of [w.initiator, w.acceptor]) {
		const views = exitViews(w, s, f);
		const evidence = await s.host.verifyConversionExits(
			ctxOf(s),
			exitViews(w, s, f),
			[Buffer.from(shares[0]), Buffer.from(shares[1])]
		);
		const exact = exactOf(w, s, f, evidence, views);
		await s.host.retainConversionExits(ctxOf(s), exitViews(w, s, f), exact);
		sides.push({ s, views, evidence, exact, args: argsOf(w, f, s) });
	}
	expect(recordOf(w.giver, w)).to.include({ state: 'retained' });
	return {
		w,
		f,
		sides,
		giver: sides.find((x) => x.s === w.giver)!,
		taker: sides.find((x) => x.s === w.taker)!,
		signing
	};
};

/**
 * Whether `stack` spends input `n` of the candidate, written out here: a
 * 64-byte key-path signature of a P2TR prevout at SIGHASH_DEFAULT, or a
 * P2WPKH signature at SIGHASH_ALL, low S, with the prevout's key.
 */
export const validStack = (
	a: FundingArgs,
	n: number,
	stack: Buffer[]
): boolean => {
	const script = a.prevouts.scripts[n];
	const values = a.prevouts.values.map(Number);
	if (script.length === 34 && script[0] === 0x51)
		return (
			stack.length === 1 &&
			stack[0].length === 64 &&
			ecc.verifySchnorr(
				a.unsigned.hashForWitnessV1(n, a.prevouts.scripts, values, 0),
				script.subarray(2),
				stack[0]
			)
		);
	if (
		stack.length !== 2 ||
		!bitcoinCrypto.hash160(stack[1]).equals(script.subarray(2))
	)
		return false;
	const { signature, hashType } = bitcoinScript.signature.decode(stack[0]);
	return (
		hashType === Transaction.SIGHASH_ALL &&
		ecc.verify(
			a.unsigned.hashForWitnessV0(
				n,
				payments.p2pkh({ pubkey: stack[1] }).output!,
				values[n],
				hashType
			),
			stack[1],
			signature,
			true
		)
	);
};
