import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	createMemoryStorage,
	EAddressType,
	err,
	Network,
	ok,
	Wallet,
	type IGetTransactions,
	type TTxDetails
} from 'beignet';
import * as native from 'beignet/lightning';
import { BIP32Factory } from 'bip32';
import {
	address,
	crypto as bitcoinCrypto,
	initEccLib,
	networks,
	payments,
	Psbt,
	script as bitcoinScript,
	Transaction
} from 'bitcoinjs-lib';
import net from 'net';
import tls from 'tls';
import {
	proof,
	TapError,
	tappsbt,
	WalletErrorCode,
	type tapfreighter,
	type tapsend
} from 'ts-tap';
import {
	BeignetKeys,
	BeignetWallet,
	MemoryKeyIndexStore,
	unwrap
} from '../src';
import { BeignetErrorCode, TAP_KEY_PURPOSE, tapKeyPath } from '../src/keys';
import type { ConversionProposal } from '../src/lightning-conversion-propose';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionReleaseKey
} from '../src/lightning-dual-conversion-store';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { hex, point, unbytes } from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionContext,
	IAssetConversionExitEvidence,
	IAssetConversionHostExitViews,
	IAssetNode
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
import { internals } from './lightning-engine-internals';
import type { TestKeys } from '../../../tests/unit/tapgarden_fixtures';

// An engine resolved outside the checkout brings its own bitcoinjs-lib.
initEccLib(ecc);

/*
 * signConversionFunding of #2151 T4a1 over two hosts: the giver's
 * witnesses for its own coins and anchors of the frozen candidate, signed
 * by a wallet that refuses where Beignet's refuses (and once by Beignet's
 * own over an offline wallet), the taker's `[]`; the record `signed` with
 * its `funding` part written before every answer (T3's M1); each refusal;
 * the abandon race and the first attach's step; and, on 0.47.0 to 0.47.4,
 * the engine's own candidate handed to the host and its own funding
 * witness check over the answer (E6).
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Asset conversion context differs from its record',
	abandoned: 'Asset conversion attempt was abandoned',
	expired: 'Asset conversion agreement has expired',
	retained: 'Asset conversion funding needs the retained exits',
	frozen: 'Asset conversion funding differs from the frozen funding',
	reservation: 'Asset conversion funding reservation was lost',
	signature: 'Asset conversion funding signature is invalid',
	restart: 'Asset conversion ended by a restart'
};

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
const refused = (text: string): string => `${R} ${text}`;
/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
/** The engine's surfaces name the conversion from 0.47.0. */
const named = (surface: string): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;
const ctxOf = (s: WorldSide): IAssetConversionContext => ({
	...s.ctx,
	attempt: Buffer.from(s.ctx.attempt),
	parent: { ...s.ctx.parent }
});
const partKey = (w: World, name: string): string =>
	conversionAttemptKey(hex(w.attempt)) + '/' + name;
const recordOf = (s: WorldSide, w: World): Record<string, unknown> =>
	JSON.parse(s.conversionRows()[conversionAttemptKey(hex(w.attempt))]);
const partsOf = (s: WorldSide, w: World): string[] =>
	Object.keys(s.conversionRows()).filter((k) =>
		k.startsWith(conversionAttemptKey(hex(w.attempt)) + '/')
	);
const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));
const proposalOf = (raw: Buffer): ConversionProposal =>
	JSON.parse(raw.toString('utf8')) as ConversionProposal;
/** The engine's rule of one local witness: one or two items of at most 73 bytes (FSF:150-159). */
const itemRule = (stack: Buffer[]): boolean =>
	stack.length >= 1 && stack.length <= 2 && stack.every((b) => b.length <= 73);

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
const ROOT = bip32.fromSeed(Buffer.alloc(32, 0x5c));
/** Beignet's funding reservation key in the PSBT's global map. */
const FUNDING_KEY = Buffer.concat([
	Buffer.from([0xfc, 6]),
	Buffer.from('ts-tap'),
	Buffer.from([0])
]);
/** A TAP key's path, as Beignet's keys derive it on regtest. */
const TAP_PATH = new RegExp(`^m/${TAP_KEY_PURPOSE}'/1'/0'/(\\d+)'/0/(\\d+)$`);
const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');

/** What a test reads of the signing wallet, and sets to change what it does. */
interface Signing {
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
}

/** A key pair that signs a taproot key path of `priv` under `root`. */
const tweaked = (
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
const signingWallet = (w: World, specs: readonly CoinSpec[]): Signing => {
	const s = w.giver;
	const ring = s.ring as TestKeys;
	const coins: (WorldCoin & { path: string })[] = specs.map((spec, n) => {
		const path = `m/${spec.kind === 'p2wpkh' ? 84 : 86}'/1'/0'/0/${n}`;
		const key = ROOT.derivePath(path).publicKey;
		const script =
			spec.kind === 'p2wpkh'
				? payments.p2wpkh({ pubkey: key }).output!
				: bip86(key);
		const tx = coinTx(script, spec.value, n);
		return {
			outpoint: point({ hash: proof.txid(tx), index: 0 }),
			tx,
			vout: 0,
			script,
			value: spec.value,
			path,
			...(spec.kind === 'p2tr' && { internalKey: key })
		};
	});
	const signing: Signing = {
		chain: new Map(),
		asked: 0,
		signed: [],
		locked: [],
		calls: [],
		coins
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
const N = BigInt(
	'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);
/** A P2WPKH stack with its signature's S negated: valid, but high. */
const highS = (stack: Buffer[]): Buffer[] => {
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
interface FundingArgs {
	finalDigest: Buffer;
	unsigned: Transaction;
	indices: number[];
	prevouts: { scripts: Buffer[]; values: bigint[] };
}
/** One side of a world through retain. */
interface Side {
	s: WorldSide;
	views: IAssetConversionHostExitViews;
	evidence: IAssetConversionExitEvidence;
	exact: ExactCommitments;
	/** The engine's arguments for this side's sign. */
	args: FundingArgs;
}
interface Retained {
	w: World;
	f: Finalized;
	sides: [Side, Side];
	giver: Side;
	taker: Side;
	/** The giver's signing wallet; undefined over Beignet's own. */
	signing: Signing;
}

/** The coins a world's giver signs with when a case names none: one of each kind. */
const COINS: CoinSpec[] = [
	{ kind: 'p2wpkh', value: 1_200n },
	{ kind: 'p2tr', value: 200_000n }
];

/**
 * The engine's arguments for `s`'s sign, written out from the world: the
 * candidate's inputs whose outpoints are this side's proposal inputs, and
 * each input's prevout, the parent's output for the shared one.
 */
const argsOf = (w: World, f: Finalized, s: WorldSide): FundingArgs => {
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
const copyArgs = (a: FundingArgs): FundingArgs => ({
	finalDigest: Buffer.from(a.finalDigest),
	unsigned: Transaction.fromBuffer(a.unsigned.toBuffer()),
	indices: [...a.indices],
	prevouts: {
		scripts: a.prevouts.scripts.map((b) => Buffer.from(b)),
		values: [...a.prevouts.values]
	}
});
/** Sign at `x`'s side, over fresh copies of its arguments, each changed as given. */
const sign = (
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
const retained = async (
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
const validStack = (a: FundingArgs, n: number, stack: Buffer[]): boolean => {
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
/** The funding part a side's sign writes for `stacks`. */
const partFor = (
	a: FundingArgs,
	stacks: Buffer[][]
): Record<string, unknown> => ({
	version: 1,
	finalDigest: hex(a.finalDigest),
	txid: a.unsigned.getId(),
	indices: a.indices,
	stacks: stacks.map((stack) => stack.map(hex))
});
/** The keys whose rows differ between two listings. */
const changedKeys = (
	before: Record<string, string>,
	after: Record<string, string>
): string[] =>
	[...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((k) => before[k] !== after[k])
		.sort();
/**
 * The giver's funding anchor made Beignet's own over an offline Wallet
 * (as adapter.test.ts does): one P2WPKH coin of 200,000 sats, the chain's
 * transactions served from the coin's and the world's parent, and the
 * world's fake chain listing the coin.
 */
const offlineWallet = async (w: World): Promise<Wallet> => {
	const wallet = unwrap(
		await Wallet.create({
			mnemonic:
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
			network: Network.regtest,
			addressType: EAddressType.p2wpkh,
			storage: createMemoryStorage(),
			electrumOptions: { net, tls },
			remainOffline: true
		})
	);
	await wallet.refreshWallet({});
	const previous = new Map<string, Transaction>();
	wallet.fetchTransactionDetails = async (
		id
	): ReturnType<Wallet['fetchTransactionDetails']> =>
		previous.has(id)
			? ok({ hex: previous.get(id)!.toHex() } as TTxDetails)
			: err('unknown tx');
	wallet.electrum.getTransactions = async ({
		txHashes
	}): ReturnType<Wallet['electrum']['getTransactions']> =>
		ok({
			error: false,
			id: 0,
			method: 'getTransactions',
			network: Network.regtest,
			data: txHashes.map(({ tx_hash }) => ({
				data: { tx_hash },
				result: { hex: previous.get(tx_hash)!.toHex() }
			}))
		} as IGetTransactions);
	const src = wallet.data.addressIndex[EAddressType.p2wpkh];
	const tx = new Transaction();
	tx.addInput(Buffer.alloc(32, 8), 0);
	tx.addOutput(address.toOutputScript(src.address, networks.regtest), 200_000);
	previous.set(tx.getId(), tx);
	const parent = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
	previous.set(parent.getId(), parent);
	unwrap(
		await wallet.updateData({
			utxos: [
				{ ...src, tx_hash: tx.getId(), tx_pos: 0, value: 200_000, height: 1 }
			],
			balance: 200_000
		})
	);
	w.giver.funding.coins = [
		{
			outpoint: tx.getId() + ':0',
			tx: proof.decodeTx(tx.toBuffer()),
			vout: 0,
			script: tx.outs[0].script,
			value: 200_000n
		}
	];
	(w.giver.wallet as unknown as Record<string, unknown>).anchor =
		new BeignetWallet(
			wallet,
			new BeignetKeys(wallet, new MemoryKeyIndexStore())
		);
	return wallet;
};
/** A second host over `s`'s store, as the next process makes it. */
const nextHost = (s: WorldSide): DualConversionHost => {
	const host = new DualConversionHost(s.store, { feerateMarginPerKw: 250 });
	const node = {
		listChannels: (): unknown[] => [],
		getAuxiliaryChannelInfo: (): undefined => undefined
	} as unknown as IAssetNode;
	host.link({ quotes: s.book, node: () => node, now: () => s.clock.now });
	return host;
};

describe('signConversionFunding of the wallet host (#2151 T4a1)', function () {
	this.timeout(180000);

	describe('FS1: the giver signs its own inputs', () => {
		for (const toAsset of [true, false])
			for (const takerRole of ['opener', 'acceptor'] as const)
				it(`${toAsset ? 'to an asset (its anchor and both kinds of coin)' : 'to bitcoin (both kinds of coin)'}, the taker the ${takerRole}: one valid stack per index, signed with its funding part, under the wallet lock, a replay byte for byte, and nothing else written or released`, async function () {
					if (!revocable()) return this.skip();
					const v = await retained({ toAsset, takerRole });
					const { w } = v;
					const g = v.giver;
					const engine = internals();
					const before = g.s.conversionRows();
					const reserved = await g.s.reserved();
					const calls = [...v.signing.calls];
					const stacks = await sign(g);
					// The anchor and both coins to an asset, both coins to bitcoin.
					expect(g.args.indices).to.have.length(toAsset ? 3 : 2);
					expect(stacks).to.have.length(g.args.indices.length);
					for (const [i, n] of g.args.indices.entries()) {
						expect(itemRule(stacks[i]), `input ${n}`).to.equal(true);
						expect(validStack(g.args, n, stacks[i]), `input ${n}`).to.equal(
							true
						);
						if (engine?.funding)
							expect(
								engine.funding.validateFundingWitness(
									g.args.unsigned,
									n,
									stacks[i],
									g.args.prevouts
								),
								`input ${n}`
							).to.equal(null);
					}
					// Signed with its funding part, and nothing else written.
					const after = g.s.conversionRows();
					const key = conversionAttemptKey(hex(w.attempt));
					expect(changedKeys(before, after)).to.deep.equal(
						[key, partKey(w, 'funding')].sort()
					);
					expect(JSON.parse(after[key])).to.deep.equal({
						...JSON.parse(before[key]),
						state: 'signed'
					});
					expect(after[partKey(w, 'funding')]).to.equal(
						JSON.stringify(partFor(g.args, stacks))
					);
					// Inside the wallet lock, once; nothing released or reserved.
					expect(v.signing.locked).to.deep.equal([true]);
					expect(v.signing.signed).to.deep.equal([g.args.indices]);
					expect(v.signing.calls).to.deep.equal(calls);
					expect(await g.s.reserved()).to.deep.equal(reserved);
					expect(reserved.coins).to.have.length(2);
					// A replay: the same stacks, nothing signed or written.
					expect(await sign(g)).to.deep.equal(stacks);
					expect(v.signing.asked).to.equal(1);
					expect(g.s.conversionRows()).to.deep.equal(after);
				});

		it("to bitcoin through Beignet's own wallet over an offline Wallet: the local PSBT its fundTransfer made, its signTransferInputs over the frozen candidate, the coin's stack valid", async function () {
			if (!revocable()) return this.skip();
			let wallet: Wallet | undefined;
			try {
				const v = await retained({ toAsset: false }, [], async (w) => {
					wallet = await offlineWallet(w);
					return undefined as unknown as Signing;
				});
				const g = v.giver;
				expect(g.args.indices).to.have.length(1);
				const stacks = await sign(g);
				expect(stacks).to.have.length(1);
				const [n] = g.args.indices;
				expect(stacks[0]).to.have.length(2);
				expect(validStack(g.args, n, stacks[0])).to.equal(true);
				const engine = internals();
				if (engine?.funding)
					expect(
						engine.funding.validateFundingWitness(
							g.args.unsigned,
							n,
							stacks[0],
							g.args.prevouts
						)
					).to.equal(null);
				expect(recordOf(g.s, v.w)).to.include({ state: 'signed' });
				expect(g.s.conversionRows()[partKey(v.w, 'funding')]).to.equal(
					JSON.stringify(partFor(g.args, stacks))
				);
				// The coin stays frozen under the attempt's tag.
				expect(wallet!.listFrozenUtxos().map((u) => u.freezeTag)).to.deep.equal(
					['ts-tap-fee:' + v.w.tag]
				);
			} finally {
				await wallet?.stop();
			}
		});
	});

	describe('FS2: the taker answers [] (M1)', () => {
		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: signed with an empty funding part before its answer resolves, a replay [] again, and the first attach after a bind leaves it signed`, async function () {
				if (!revocable()) return this.skip();
				const v = await retained({ toAsset, attempt: toAsset ? 0xb1 : 0xb2 });
				const { w } = v;
				const t = v.taker;
				expect(t.args.indices).to.deep.equal([]);
				const before = t.s.conversionRows();
				// Read as the answer resolves, before anything else runs.
				const seen = await sign(t).then((answer) => ({
					answer,
					rows: t.s.conversionRows()
				}));
				expect(seen.answer).to.deep.equal([]);
				const key = conversionAttemptKey(hex(w.attempt));
				expect(changedKeys(before, seen.rows)).to.deep.equal(
					[key, partKey(w, 'funding')].sort()
				);
				expect(JSON.parse(seen.rows[key])).to.deep.equal({
					...JSON.parse(before[key]),
					state: 'signed'
				});
				expect(seen.rows[partKey(w, 'funding')]).to.equal(
					JSON.stringify(partFor(t.args, []))
				);
				expect(await sign(t)).to.deep.equal([]);
				expect(t.s.conversionRows()).to.deep.equal(seen.rows);
				t.s.host.detach();
				t.s.host.bound();
				await t.s.host.attach(t.s.wallet);
				expect(t.s.conversionRows()).to.deep.equal(seen.rows);
			});

		it('with the wallet lock held, the taker still answers [] and is signed', async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: true, attempt: 0xb3 });
			const t = v.taker;
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			let entered!: () => void;
			const inside = new Promise<void>((resolve) => (entered = resolve));
			const holding = t.s.wallet.lock('wallet', async () => {
				entered();
				await held;
			});
			await inside;
			const answer = await Promise.race([
				sign(t),
				new Promise((resolve) =>
					setTimeout(() => resolve('waited for the wallet lock'), 3000)
				)
			]);
			expect(answer).to.deep.equal([]);
			expect(recordOf(t.s, v.w)).to.include({ state: 'signed' });
			release();
			await holding;
		});
	});

	describe('FS3: each refusal, with its text, nothing written and nothing signed', () => {
		/**
		 * `call` refused with `text`, said to `onError`, and nothing written,
		 * nothing asked of the wallet's signing unless `asked` says so.
		 */
		const refuses = async (
			v: Retained,
			x: Side,
			name: string,
			call: () => Promise<unknown>,
			text: string,
			asked = false
		): Promise<void> => {
			const rows = x.s.conversionRows();
			const before = v.signing.asked;
			const said = x.s.errors.length;
			expect(await outcome(call), name).to.equal(refused(text));
			expect(x.s.conversionRows(), name).to.deep.equal(rows);
			expect(v.signing.asked - before, name).to.equal(asked ? 1 : 0);
			expect(x.s.errors.length, name).to.equal(said + 1);
			expect((x.s.errors[said] as Error).message, name).to.equal(
				`${R}: ${text}`
			);
		};
		/** `x`'s candidate with one change made. */
		const changed = (
			x: Side,
			change: (t: Transaction) => void
		): Transaction => {
			const t = Transaction.fromBuffer(x.args.unsigned.toBuffer());
			change(t);
			return t;
		};
		/** `x`'s prevouts with one change made. */
		const prevouts = (
			x: Side,
			change: (p: FundingArgs['prevouts']) => void
		): FundingArgs['prevouts'] => {
			const p = copyArgs(x.args).prevouts;
			change(p);
			return p;
		};
		/** Runs `call` with the store's `key` row as `value` (undefined removes it), then puts it back. */
		const withRow = async (
			x: Side,
			key: string,
			value: string | undefined,
			call: () => Promise<void>
		): Promise<void> => {
			const was = x.s.store.transaction((tx) => tx.get(key));
			const put = (v: string | undefined): void =>
				x.s.store.transaction((tx) =>
					v === undefined ? tx.remove(key) : tx.put(key, v)
				);
			put(value);
			try {
				await call();
			} finally {
				put(was);
			}
		};

		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: the scope, the frozen funding, the indices, the prevouts, the expiry, the reservations and the witnesses`, async function () {
				if (!revocable()) return this.skip();
				const v = await retained({ toAsset, attempt: toAsset ? 0xe1 : 0xe2 });
				const { w } = v;
				const g = v.giver;
				const t = v.taker;
				const key = conversionAttemptKey(hex(w.attempt));
				const record = recordOf(g.s, w);
				const own = g.args.indices;
				const last = g.args.unsigned.ins.length - 1;
				const shared = g.args.unsigned.ins.findIndex(
					(i) =>
						display(i.hash) === g.s.ctx.parent.txid &&
						i.index === g.s.ctx.parent.outputIndex
				);
				expect(shared).to.equal(0);
				expect(own).to.have.length(toAsset ? 3 : 2);
				// The scope: another context, a state, the exits, the digest.
				await refuses(
					v,
					g,
					'another context',
					() => sign(g, { ctx: { ...ctxOf(g.s), peer: t.s.ctx.peer } }),
					T.context
				);
				for (const state of ['prepared', 'proposed'])
					await withRow(g, key, JSON.stringify({ ...record, state }), () =>
						refuses(v, g, state, () => sign(g), T.retained)
					);
				await withRow(g, partKey(w, 'exits'), undefined, () =>
					refuses(v, g, 'no exits', () => sign(g), T.retained)
				);
				await withRow(g, partKey(w, 'exits'), '{"version":1}', () =>
					refuses(v, g, 'unreadable exits', () => sign(g), T.retained)
				);
				await withRow(
					g,
					key,
					JSON.stringify({ ...record, state: 'signed' }),
					() =>
						refuses(v, g, 'signed without its part', () => sign(g), T.retained)
				);
				await refuses(
					v,
					g,
					'another digest',
					() => sign(g, { finalDigest: Buffer.alloc(32, 0xdd) }),
					T.frozen
				);
				// The frozen funding, byte for byte.
				for (const [name, change] of [
					['an output', (c: Transaction): unknown => (c.outs[0].value += 1)],
					[
						'a sequence',
						(c: Transaction): unknown => (c.ins[last].sequence -= 1)
					],
					['the lock time', (c: Transaction): unknown => (c.locktime += 1)],
					['the version', (c: Transaction): unknown => (c.version = 1)],
					[
						"an input's outpoint",
						(c: Transaction): unknown => (c.ins[last].index += 1)
					],
					[
						"the shared input's outpoint",
						(c: Transaction): unknown =>
							(c.ins[shared].hash = Buffer.alloc(32, 7))
					]
				] as const)
					await refuses(
						v,
						g,
						name,
						() => sign(g, { unsigned: changed(g, change) }),
						T.frozen
					);
				// The indices: this side's proposal inputs, in order.
				for (const [name, indices] of [
					['one missing', own.slice(0, -1)],
					['one extra', [...own, shared].sort()],
					['the shared input', [shared, ...own.slice(1)]],
					['reordered', [own[1], own[0], ...own.slice(2)]],
					['none at the giver', []]
				] as const)
					await refuses(
						v,
						g,
						name,
						() => sign(g, { indices: [...indices] }),
						T.frozen
					);
				await refuses(
					v,
					t,
					'an index at the taker',
					() => sign(t, { indices: [own[0]] }),
					T.frozen
				);
				// The prevouts: every input's, the shared one's from the exits.
				for (const [name, given] of [
					[
						"an own input's script",
						prevouts(g, (p) => (p.scripts[own[0]] = p.scripts[own[1]]))
					],
					[
						"an own input's value",
						prevouts(g, (p) => (p.values[own[1]] += 1n))
					],
					[
						"the shared input's script",
						prevouts(g, (p) => (p.scripts[shared] = p.scripts[own[0]]))
					],
					[
						"the shared input's value",
						prevouts(g, (p) => (p.values[shared] -= 1n))
					],
					['a script short', prevouts(g, (p) => p.scripts.pop())],
					['a value short', prevouts(g, (p) => p.values.pop())],
					[
						'a script too many',
						prevouts(g, (p) => p.scripts.push(p.scripts[0]))
					],
					['a value too many', prevouts(g, (p) => p.values.push(1n))]
				] as const)
					await refuses(
						v,
						g,
						name,
						() => sign(g, { prevouts: given }),
						T.frozen
					);
				await refuses(
					v,
					t,
					"the shared input's value at the taker",
					() =>
						sign(t, {
							prevouts: prevouts(t, (p) => (p.values[shared] += 1n))
						}),
					T.frozen
				);
				// The parent funding the exits retained, and to bitcoin the parent part.
				const exits = g.s.conversionRows()[partKey(w, 'exits')];
				const other = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
				other.locktime += 1;
				await withRow(
					g,
					partKey(w, 'exits'),
					exits.replace(
						JSON.parse(exits).parent.funding.fundingTxHex,
						other.toHex()
					),
					() =>
						refuses(v, g, "the exits' parent funding", () => sign(g), T.frozen)
				);
				if (!toAsset) {
					const part = g.s.conversionRows()[partKey(w, 'parent')];
					await withRow(
						g,
						partKey(w, 'parent'),
						part.replace(JSON.parse(part).funding.fundingTxHex, other.toHex()),
						() =>
							refuses(
								v,
								g,
								"the parent part's funding",
								() => sign(g),
								T.frozen
							)
					);
				}
				// The expiry, against the host's clock in seconds.
				const expiresAt = BigInt(w.terms.agreement.expiresAt);
				for (const x of [g, t]) {
					x.s.clock.now = expiresAt;
					await refuses(v, x, 'at expiresAt', () => sign(x), T.expired);
					x.s.clock.now = expiresAt - 1n;
				}
				// The reservations, before the wallet signs: a coin, a unit, an input spent.
				const [coin] = (await g.s.reserved()).coins;
				g.s.funding.frozen.delete(coin);
				await refuses(
					v,
					g,
					'a coin no longer reserved',
					() => sign(g),
					T.reservation
				);
				g.s.funding.frozen.set(coin, w.tag);
				if (toAsset) {
					const assets = g.s.wallet.stores.assets;
					const units = (await assets.listAssets()).filter(
						(r) => r.reservedBy === w.tag
					);
					expect(units).to.have.length(1);
					await assets.releaseAssets!(w.tag);
					await refuses(
						v,
						g,
						'a unit no longer reserved',
						() => sign(g),
						T.reservation
					);
					expect(
						await assets.reserveAssets!(w.tag, units, Date.now())
					).to.equal(true);
				}
				const chain = g.s.wallet.chain as unknown as Record<string, unknown>;
				const unspent = g.s.wallet.chain.isAnchorUnspent.bind(g.s.wallet.chain);
				for (const n of own) {
					const spent = point(g.args.unsigned.ins[n]);
					chain.isAnchorUnspent = async (
						op: { hash: Buffer; index: number },
						script: Buffer
					): Promise<boolean> => point(op) !== spent && unspent(op, script);
					await refuses(v, g, `input ${n} spent`, () => sign(g), T.reservation);
				}
				chain.isAnchorUnspent = unspent;
				// The witnesses the wallet gives, checked before anything is written.
				const corrupt = (
					name: string,
					change: (n: number, stack: Buffer[]) => Buffer[]
				): Promise<void> => {
					v.signing.corrupt = change;
					return refuses(v, g, name, () => sign(g), T.signature, true).finally(
						() => (v.signing.corrupt = undefined)
					);
				};
				const isP2wpkh = (n: number): boolean =>
					g.args.prevouts.scripts[n].length === 22;
				const p2wpkh = own.find(isP2wpkh)!;
				const p2tr = own.filter((n) => !isP2wpkh(n));
				await corrupt('a high-S signature', (n, s) =>
					n === p2wpkh ? highS(s) : s
				);
				await corrupt('another key', (n, s) =>
					n === p2wpkh
						? [s[0], ROOT.derivePath("m/84'/1'/0'/0/9").publicKey]
						: s
				);
				for (const at of p2tr)
					await corrupt(`a Schnorr signature changed at ${at}`, (n, s) =>
						n === at ? [Buffer.from(s[0].map((b, i) => (i ? b : b ^ 1)))] : s
					);
				await corrupt('an extra item', (n, s) =>
					n === p2tr[0] ? [...s, Buffer.alloc(1)] : s
				);
				await corrupt('an empty stack', (n, s) => (n === p2wpkh ? [] : s));
				v.signing.extra = shared;
				await refuses(
					v,
					g,
					'a stack it was not asked for',
					() => sign(g),
					T.signature,
					true
				);
				v.signing.extra = undefined;
				// Any other refusal of the wallet keeps its own text.
				const parentTx = v.signing.chain.get(g.s.ctx.parent.txid)!;
				v.signing.chain.delete(g.s.ctx.parent.txid);
				await refuses(
					v,
					g,
					'the wallet missing the parent',
					() => sign(g),
					'PSBT previous output does not match chain',
					true
				);
				v.signing.chain.set(g.s.ctx.parent.txid, parentTx);
				// A wallet without the coins check: its own signing refuses.
				const anchor = g.s.wallet.anchor as {
					checkReservedSpliceBitcoin?: unknown;
				};
				const check = anchor.checkReservedSpliceBitcoin;
				delete anchor.checkReservedSpliceBitcoin;
				g.s.funding.frozen.delete(coin);
				await refuses(
					v,
					g,
					'a coin no longer reserved, said by the signing',
					() => sign(g),
					T.reservation,
					true
				);
				g.s.funding.frozen.set(coin, w.tag);
				// Signed at last, at a second before the expiry, by that wallet.
				expect(g.s.clock.now).to.equal(expiresAt - 1n);
				const stacks = await sign(g);
				expect(recordOf(g.s, w)).to.include({ state: 'signed' });
				anchor.checkReservedSpliceBitcoin = check;
				// A replay naming another digest, candidate or indices.
				const part = g.s.conversionRows()[partKey(w, 'funding')];
				const stored = JSON.parse(part) as {
					indices: number[];
					stacks: string[][];
				};
				for (const [name, value] of [
					['other indices', { ...stored, indices: [...own].reverse() }],
					[
						'fewer indices',
						{
							...stored,
							indices: own.slice(0, -1),
							stacks: stored.stacks.slice(0, -1)
						}
					],
					['another digest', { ...stored, finalDigest: 'dd'.repeat(32) }],
					['another candidate', { ...stored, txid: 'dd'.repeat(32) }]
				] as const)
					await withRow(g, partKey(w, 'funding'), JSON.stringify(value), () =>
						refuses(v, g, `a replay of ${name}`, () => sign(g), T.frozen)
					);
				// A part that does not read is no answer.
				for (const [name, value] of [
					['another version', { ...stored, version: 2 }],
					['a digest not 64 hex', { ...stored, finalDigest: 'dd' }],
					['a txid not 64 hex', { ...stored, txid: 'DD'.repeat(32) }],
					['indices not a list', { ...stored, indices: 1 }],
					[
						'an index not an integer',
						{ ...stored, indices: [0.5, ...own.slice(1)] }
					],
					['stacks not a list', { ...stored, stacks: {} }],
					['a stack short', { ...stored, stacks: stored.stacks.slice(1) }],
					[
						'a stack not a list',
						{ ...stored, stacks: ['00', ...stored.stacks.slice(1)] }
					],
					[
						'an item not hex',
						{ ...stored, stacks: [['0g'], ...stored.stacks.slice(1)] }
					]
				] as const)
					await withRow(g, partKey(w, 'funding'), JSON.stringify(value), () =>
						refuses(
							v,
							g,
							`a funding part of ${name}`,
							() => sign(g),
							T.retained
						)
					);
				expect(await sign(g)).to.deep.equal(stacks);
				// A replay answers before the expiry is read.
				g.s.clock.now = expiresAt + 600n;
				expect(await sign(g)).to.deep.equal(stacks);
				// And an abandoned attempt.
				await t.s.host.abandonConversion(ctxOf(t.s), 'gone');
				await refuses(v, t, 'abandoned', () => sign(t), T.abandoned);
			});

		it("a record whose role is not its side's proposals: the giver's read as the taker's, the taker's as the giver's, each the frozen-funding text", async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: false, attempt: 0xe3 });
			const { w } = v;
			const key = conversionAttemptKey(hex(w.attempt));
			for (const [x, role] of [
				[v.giver, 'taker'],
				[v.taker, 'giver']
			] as const)
				await withRow(
					x,
					key,
					JSON.stringify({ ...recordOf(x.s, w), role }),
					() => refuses(v, x, `read as the ${role}`, () => sign(x), T.frozen)
				);
			// Read as their own again, both answer.
			expect(await sign(v.giver)).to.have.length(v.giver.args.indices.length);
			expect(await sign(v.taker)).to.deep.equal([]);
		});
	});

	describe('FS4: the abandon race', () => {
		interface Tx {
			get(key: string): string | undefined;
			put(key: string, value: string): void;
			remove(key: string): void;
			keys(prefix: string): string[];
		}
		/**
		 * `land` runs as its own transaction right before the first
		 * transaction after one that read `key` (AR's helper): for the
		 * taker, which reads and writes with no await between, it lands
		 * while it computes.
		 */
		const between = (s: WorldSide, key: string, land: () => void): void => {
			const store = s.store as unknown as {
				transaction<V>(run: (tx: Tx) => V): V;
			};
			const original = store.transaction;
			let armed = false;
			store.transaction = <V>(run: (tx: Tx) => V): V => {
				if (armed) {
					store.transaction = original;
					land();
					return original.call(store, run) as V;
				}
				return original.call(store, (tx: Tx) =>
					run({
						get: (k: string): string | undefined => {
							if (k === key) armed = true;
							return tx.get(k);
						},
						put: (k: string, value: string): void => tx.put(k, value),
						remove: (k: string): void => tx.remove(k),
						keys: (prefix: string): string[] => tx.keys(prefix)
					})
				) as V;
			};
		};

		it("the taker's write reads the tombstone: an abandon that lands while it computes refuses it, and a signed answer another call wrote first stands", async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: false, attempt: 0xf5 });
			const { w } = v;
			const t = v.taker;
			const key = conversionAttemptKey(hex(w.attempt));
			const before = t.s.conversionRows();
			// Another call's answer lands first: the record signed, its part.
			const first = JSON.stringify({
				...partFor(t.args, []),
				txid: 'ee'.repeat(32)
			});
			const signed = JSON.stringify({ ...recordOf(t.s, w), state: 'signed' });
			between(t.s, partKey(w, 'exits'), () =>
				t.s.store.transaction((tx) => {
					tx.put(key, signed);
					tx.put(partKey(w, 'funding'), first);
				})
			);
			expect(await outcome(() => sign(t))).to.equal(refused(T.retained));
			expect(t.s.conversionRows()[key]).to.equal(signed);
			expect(t.s.conversionRows()[partKey(w, 'funding')]).to.equal(first);
			// Back to retained; then an abandon lands while it computes.
			t.s.store.transaction((tx) => {
				tx.put(key, before[key]);
				tx.remove(partKey(w, 'funding'));
			});
			let told: Promise<void> | undefined;
			between(t.s, partKey(w, 'exits'), () => {
				told = t.s.host.abandonConversion(ctxOf(t.s), 'while answering');
			});
			expect(await outcome(() => sign(t))).to.equal(refused(T.abandoned));
			await told;
			expect(recordOf(t.s, w)).to.include({
				state: 'abandoned',
				reason: 'while answering'
			});
			expect(partsOf(t.s, w)).to.deep.equal([]);
		});

		it('an abandon while the wallet signs: its tombstone lands at once, the write refuses, nothing is answered or kept, and the release follows the lock', async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: true, attempt: 0xf1 });
			const { w } = v;
			const g = v.giver;
			let open!: () => void;
			v.signing.gate = new Promise<void>((resolve) => (open = resolve));
			let answer: unknown;
			const pending = outcome(async () => (answer = await sign(g)));
			for (let i = 0; i < 1000 && !v.signing.signed.length; i++) await tick();
			expect(v.signing.signed).to.have.length(1);
			const told = g.s.host.abandonConversion(ctxOf(g.s), 'while signing');
			// Written before its first await: the tombstone and the marker.
			expect(recordOf(g.s, w)).to.include({
				state: 'abandoned',
				reason: 'while signing'
			});
			expect(partsOf(g.s, w)).to.deep.equal([]);
			expect((await g.s.reserved()).coins).to.have.length(2);
			open();
			expect(await pending).to.equal(refused(T.abandoned));
			expect(answer).to.equal(undefined);
			await told;
			expect(partsOf(g.s, w)).to.deep.equal([]);
			expect(g.s.conversionRows()).not.to.have.property(
				conversionReleaseKey(hex(w.attempt))
			);
			expect(await g.s.reserved()).to.deep.equal({ coins: [], units: [] });
		});

		it('an abandon after the write deletes the funding part with every other, and releases, at the giver and the taker', async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: false, attempt: 0xf2 });
			const { w } = v;
			for (const x of [v.giver, v.taker]) {
				await sign(x);
				expect(partsOf(x.s, w)).to.include(partKey(w, 'funding'));
				await x.s.host.abandonConversion(ctxOf(x.s), 'after the write');
				expect(recordOf(x.s, w)).to.include({
					state: 'abandoned',
					reason: 'after the write'
				});
				expect(partsOf(x.s, w)).to.deep.equal([]);
				expect(x.s.conversionRows()).not.to.have.property(
					conversionReleaseKey(hex(w.attempt))
				);
				expect(await x.s.reserved()).to.deep.equal({ coins: [], units: [] });
				expect(await outcome(() => sign(x))).to.equal(refused(T.abandoned));
			}
		});
	});

	describe('FS5: the restart', () => {
		it('a crash after the wallet signed and before the write leaves the attempt retained, which the next bind ends and releases', async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: true, attempt: 0xf3 });
			const { w } = v;
			const g = v.giver;
			// The process ends inside the write: the transaction rolls back.
			interface Tx {
				get(key: string): string | undefined;
				put(key: string, value: string): void;
				remove(key: string): void;
				keys(prefix: string): string[];
			}
			const store = g.s.store as unknown as {
				transaction<V>(run: (tx: Tx) => V): V;
			};
			const original = store.transaction;
			store.transaction = <V>(run: (tx: Tx) => V): V =>
				original.call(store, (tx: Tx) =>
					run({
						get: (k: string): string | undefined => tx.get(k),
						put: (k: string, value: string): void => {
							if (k === partKey(w, 'funding')) throw Error('the process ended');
							tx.put(k, value);
						},
						remove: (k: string): void => tx.remove(k),
						keys: (prefix: string): string[] => tx.keys(prefix)
					})
				) as V;
			expect(await outcome(() => sign(g))).to.equal(
				refused('the process ended')
			);
			store.transaction = original;
			expect(v.signing.signed).to.have.length(1);
			expect(recordOf(g.s, w)).to.include({ state: 'retained' });
			expect(partsOf(g.s, w)).not.to.include(partKey(w, 'funding'));
			g.s.host.detach();
			const next = nextHost(g.s);
			next.bound();
			await next.attach(g.s.wallet);
			expect(recordOf(g.s, w)).to.include({
				state: 'abandoned',
				reason: T.restart
			});
			expect(partsOf(g.s, w)).to.deep.equal([]);
			expect(await g.s.reserved()).to.deep.equal({ coins: [], units: [] });
		});

		it('a crash after the write leaves the attempt signed, which the next bind keeps with its parts and reservations', async function () {
			if (!revocable()) return this.skip();
			const v = await retained({ toAsset: true, attempt: 0xf4 });
			for (const x of [v.giver, v.taker]) {
				await sign(x);
				const rows = x.s.conversionRows();
				const reserved = await x.s.reserved();
				x.s.host.detach();
				const next = nextHost(x.s);
				next.bound();
				await next.attach(x.s.wallet);
				expect(x.s.conversionRows()).to.deep.equal(rows);
				expect(await x.s.reserved()).to.deep.equal(reserved);
			}
			expect((await v.giver.s.reserved()).coins).to.have.length(2);
		});
	});

	describe("E6: the engine's own candidate and funding witness check over the host's answer (0.47.0 to 0.47.4)", () => {
		/** A role pair of the terms in `side`'s initiator order. */
		const ordered = <V>(
			side: WorldSide,
			p: { opener: V; acceptor: V }
		): [V, V] =>
			side.ctx.isInitiator === side.ctx.isOpener
				? [p.opener, p.acceptor]
				: [p.acceptor, p.opener];
		const sha = (raw: Buffer): Buffer => bitcoinCrypto.sha256(raw);
		/** The layout fields the engine fills from the attempt and the terms (PT's E1). */
		const layoutBase = (
			engine: NonNullable<ReturnType<typeof internals>>,
			w: World,
			pair: [Buffer, Buffer]
		): Record<string, unknown> => {
			const s = w.initiator;
			const t = w.terms;
			const b = s.bitcoin();
			const order = <V>(p: { opener: V; acceptor: V }): [V, V] => ordered(s, p);
			const big = (p: { opener: string; acceptor: string }): [bigint, bigint] =>
				order(p).map(BigInt) as [bigint, bigint];
			const digest = conversionTermsDigest(JSON.stringify(t));
			const conversion = {
				termsDigest: digest,
				targetType: Buffer.from(t.targetType, 'hex')
			};
			const channelId = Buffer.from(t.channelId, 'hex');
			const [r0, r1] = big(t.contributions);
			return {
				attempt: Buffer.from(w.attempt),
				chainHash: Buffer.from(engine.chainHashes!.REGTEST_CHAIN_HASH),
				channelId,
				init: engine.spliceMessages!.encodeSpliceMessage({
					channelId,
					fundingPubkey: b.fundingKeys[0],
					relativeSatoshis: r0,
					fundingFeeratePerkw: t.fees.feeratePerKw,
					locktime: b.lockTime,
					lockDepth: t.lockDepth,
					conversion
				}),
				ack: engine.spliceMessages!.encodeSpliceAckMessage({
					channelId,
					fundingPubkey: b.fundingKeys[1],
					relativeSatoshis: r1,
					lockDepth: t.lockDepth,
					conversion
				}),
				termsDigest: digest,
				targetType: conversion.targetType,
				direction: t.direction,
				parent: Transaction.fromBuffer(proof.encodeTx(w.parent.tx)),
				parentIndex: w.parent.index,
				parentKeys: b.parent.fundingKeys,
				parentType: b.parent.type,
				...(w.parent.root && { parentRoot: Buffer.from(w.parent.root) }),
				stateNumber: BigInt(t.parent.stateNumber),
				parentBalancesMsat: big(s.terms.facts.balanceMsat),
				feeratePerKw: t.fees.feeratePerKw,
				feeBudgets: big(t.fees.budgets),
				candidateMaxAcceptedHtlcs: order(t.candidate.maxAcceptedHtlcs),
				candidateDustSats: big(t.candidate.dustLimitSats),
				firstCommitment: {
					balanceMsat: big(t.firstCommitment.balanceMsat),
					units: (t.firstCommitment.units ?? []).map((u) => {
						const [initiator, acceptor] = big(u);
						return { assetId: u.assetId, initiator, acceptor };
					})
				},
				proposalDigests: [sha(pair[0]), sha(pair[1])]
			};
		};
		/** To bitcoin, balances that leave the giver short of its reserve, so it brings coin (PT's BRINGS). */
		const BRINGS = {
			balanceMsat: { opener: '90000000', acceptor: '10000000' }
		};
		const BRINGS_OPENER = {
			balanceMsat: { opener: '10000000', acceptor: '90000000' }
		};

		for (const [toAsset, giverInitiates, takerRole] of [
			[true, false, 'opener'],
			[true, false, 'acceptor'],
			[true, true, 'opener'],
			[true, true, 'acceptor'],
			[false, false, 'opener'],
			[false, false, 'acceptor'],
			[false, true, 'opener'],
			[false, true, 'acceptor']
		] as const)
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}, the giver ${giverInitiates ? 'initiating' : 'accepting'}${!toAsset && giverInitiates ? ' and bringing coin' : ''}, the taker the ${takerRole}: the host signs the engine's own frozen candidate, its local inputs and prevouts as the transport hands them, and the engine's funding witness check takes every stack; the taker answers []`, async function () {
				const engine = internals();
				if (
					!engine?.layout ||
					!engine.spliceMessages ||
					!engine.chainHashes ||
					!engine.funding ||
					!named('assetConversion:v1') ||
					!revocable()
				)
					return this.skip();
				const w = await conversionWorld({
					plan: true,
					toAsset,
					giverInitiates,
					takerRole,
					...(!toAsset &&
						giverInitiates && {
							facts: takerRole === 'opener' ? BRINGS : BRINGS_OPENER
						})
				});
				signingWallet(w, COINS);
				const sides: [WorldSide, WorldSide] = [w.initiator, w.acceptor];
				const pair = await w.pair();
				const descriptions = [
					await w.initiator.describe(pair),
					await w.acceptor.describe(pair)
				];
				const base = layoutBase(engine, w, pair);
				const layouts = sides.map((s, i) => {
					const relativeSatoshis = ordered(s, w.terms.contributions).map(
						BigInt
					) as [bigint, bigint];
					const layout = engine.layout!.describedConversionLayout(
						base,
						relativeSatoshis,
						descriptions[i]
					);
					engine.layout!.checkConversionLayout(layout, {
						terms: JSON.parse(JSON.stringify(w.terms)),
						isInitiator: s.ctx.isInitiator,
						isOpener: s.ctx.isOpener,
						parentValueSats: w.parent.value,
						relativeSatoshis
					});
					return layout;
				});
				const digest = engine.layout.assetConversionLayoutDigest(layouts[0]);
				const plans = [
					await w.initiator.prepare(pair, digest),
					await w.acceptor.prepare(pair, digest)
				];
				const consents: [Buffer, Buffer] = [
					await plans[0].consent(),
					await plans[1].consent()
				];
				const authorizations: [Buffer, Buffer] = [
					await plans[0].authorize(consents),
					await plans[1].authorize(consents)
				];
				const funding = [
					await plans[0].finalize(consents, authorizations),
					await plans[1].finalize(consents, authorizations)
				];
				const fs = sides.map((_, i): Finalized => ({
					layoutDigest: digest,
					pair,
					plans: [plans[0], plans[1]],
					consents,
					authorizations,
					funding: funding[i],
					description: descriptions[i]
				}));
				const verified = sides.map((s, i) =>
					engine.layout!.verifyConversionCandidate(
						layouts[i],
						{
							layoutDigest: digest,
							agreement: engine.layout!.assetConversionAgreementDigest(
								digest,
								plans[i].digest
							),
							planDigest: plans[i].digest
						},
						s.ctx.isInitiator,
						Transaction.fromBuffer(funding[i].transaction),
						funding[i] as unknown as Record<string, unknown>,
						authorizations
					)
				);
				// The exits at both sides over the engine's final digest, then retained.
				const shares = [] as unknown as [Buffer, Buffer];
				for (const [i, s] of sides.entries()) {
					const views = exitViews(w, s, fs[i]);
					expect(views.finalDigest).to.deep.equal(verified[i].finalDigest);
					shares.push(await s.host.signConversionExits(ctxOf(s), views));
				}
				for (const [i, s] of sides.entries()) {
					const evidence = await s.host.verifyConversionExits(
						ctxOf(s),
						exitViews(w, s, fs[i]),
						[Buffer.from(shares[0]), Buffer.from(shares[1])]
					);
					await s.host.retainConversionExits(
						ctxOf(s),
						exitViews(w, s, fs[i]),
						exactOf(w, s, fs[i], evidence, exitViews(w, s, fs[i]))
					);
				}
				for (const [i, s] of sides.entries()) {
					const c = verified[i].candidate;
					const final = JSON.parse(s.conversionRows()[partKey(w, 'final')]) as {
						transaction: string;
					};
					// The engine's candidate is the host's frozen funding.
					expect(c.tx.toBuffer()).to.deep.equal(unbytes(final.transaction));
					// As the transport hands them (ACT:5661-5670, FSF:510-517).
					const prevouts = {
						scripts: c.scripts.map((b) => Buffer.from(b)),
						values: c.values.map(BigInt)
					};
					const answer = await s.host.signConversionFunding(
						ctxOf(s),
						Buffer.from(verified[i].finalDigest),
						c.tx.constructor.fromBuffer(c.tx.toBuffer()),
						[...c.localInputs],
						prevouts
					);
					expect(recordOf(s, w)).to.include({ state: 'signed' });
					if (s === w.taker) {
						expect(c.localInputs).to.deep.equal([]);
						expect(answer).to.deep.equal([]);
						continue;
					}
					expect(c.localInputs).to.deep.equal(argsOf(w, fs[i], s).indices);
					expect(c.localInputs).to.have.length(toAsset ? 3 : 2);
					expect(answer).to.have.length(c.localInputs.length);
					for (const [k, n] of c.localInputs.entries()) {
						expect(itemRule(answer[k]), `input ${n}`).to.equal(true);
						expect(
							engine.funding.validateFundingWitness(
								c.tx,
								n,
								answer[k],
								prevouts
							),
							`input ${n}`
						).to.equal(null);
					}
				}
			});
	});
});
