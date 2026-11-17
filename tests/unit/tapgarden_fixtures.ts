import { ecc } from '../../src/crypto/keys';
import { sha256, taggedHash } from '../../src/encoding';
import type { AnchorBlock } from '../../src/proof/create';
import { anchorOutputKey } from '../../src/proof/create';
import {
	blockHash,
	decodeTx,
	encodeTx,
	txid,
	type BlockHeader,
	type MsgTx
} from '../../src/proof/tx';
import { computeTaprootScript } from '../../src/tapscript/tx';
import {
	memoryMintStores,
	Minter,
	type AssetSigner,
	type ChainBridge,
	type FundedGenesis,
	type FlowLock,
	type FundGenesisRequest,
	type KeyDescriptor,
	type KeyLocator,
	type KeyRing,
	type MinterConfig,
	type MintStores,
	type SignVirtualTxRequest,
	type WalletAnchor
} from '../../src/tapgarden';

const N = BigInt(
	'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);
const modN = (b: Buffer): Buffer =>
	Buffer.from(
		(BigInt('0x' + b.toString('hex')) % N).toString(16).padStart(64, '0'),
		'hex'
	);
const u32 = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
};

/**
 * A seed-backed key ring and signer, standing in for the wallet. The private
 * keys live here, in the test, and never cross into ts-tap.
 */
export class TestKeys implements KeyRing, AssetSigner {
	private readonly next = new Map<number, number>();
	private readonly seed: Buffer;

	constructor(seed = Buffer.alloc(32, 7)) {
		this.seed = seed;
	}

	priv(loc: KeyLocator): Buffer {
		return modN(sha256(this.seed, u32(loc.family), u32(loc.index)));
	}

	async deriveNextKey(family: number): Promise<KeyDescriptor> {
		const index = this.next.get(family) ?? 0;
		this.next.set(family, index + 1);
		const d = this.priv({ family, index });
		return {
			pubKey: Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array),
			locator: { family, index }
		};
	}

	async isLocalKey(key: KeyDescriptor): Promise<boolean> {
		const d = this.priv(key.locator);
		return Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array).equals(
			key.pubKey
		);
	}

	async signVirtualTx(req: SignVirtualTxRequest): Promise<Buffer> {
		let d = this.priv(req.key.locator);
		const pub = Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array);
		if (!pub.equals(req.key.pubKey))
			throw new Error('key does not match locator');
		if (req.singleTweak) {
			d = Buffer.from(ecc.privateAdd(d, modN(req.singleTweak)) as Uint8Array);
		}
		if (req.leafScript) {
			return Buffer.from(ecc.signSchnorr(req.sigHash, d, Buffer.alloc(32)));
		}
		const p = Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array);
		if (p[0] === 0x03) d = Buffer.from(ecc.privateNegate(d));
		const x = p.subarray(1);
		const t = req.tapscriptRoot
			? taggedHash('TapTweak', x, req.tapscriptRoot)
			: taggedHash('TapTweak', x);
		d = Buffer.from(ecc.privateAdd(d, t) as Uint8Array);
		return Buffer.from(ecc.signSchnorr(req.sigHash, d, Buffer.alloc(32)));
	}
}

const CHANGE_KEY = Buffer.from(
	ecc.pointFromScalar(Buffer.alloc(32, 0x42), true) as Uint8Array
);
const p2tr = (key: Buffer): Buffer => computeTaprootScript(key.subarray(1));

/**
 * A wallet that funds every genesis transaction from a fresh outpoint, with
 * the anchor at output 0 and a BIP 86 change output at 1. It counts what it
 * is asked to do.
 */
export class FakeWallet implements WalletAnchor {
	funds = 0;
	signs = 0;
	readonly broadcasts: MsgTx[] = [];

	async fundGenesis(req: FundGenesisRequest): Promise<FundedGenesis> {
		this.funds++;
		const genesisPoint = {
			hash: sha256(Buffer.from(`funding ${this.funds}`)),
			index: 1
		};
		const tx: MsgTx = {
			version: 2,
			txIn: [
				{
					prevOut: genesisPoint,
					signatureScript: Buffer.alloc(0),
					witness: [],
					sequence: 0xfffffffd
				}
			],
			txOut: [
				{ value: req.anchorValue, pkScript: p2tr(CHANGE_KEY) },
				{
					value: 50_000n,
					pkScript: p2tr(
						anchorOutputKey({ outputIndex: 1, internalKey: CHANGE_KEY })
					)
				}
			],
			lockTime: 0
		};
		return {
			psbt: encodeTx(tx).toString('hex'),
			genesisPoint,
			anchorOutputIndex: 0,
			p2trOutputs: [{ outputIndex: 1, internalKey: CHANGE_KEY }]
		};
	}

	async setAnchorScript(
		psbt: string,
		outputIndex: number,
		pkScript: Buffer
	): Promise<string> {
		const tx = decodeTx(Buffer.from(psbt, 'hex'));
		tx.txOut[outputIndex] = { ...tx.txOut[outputIndex], pkScript };
		return encodeTx(tx).toString('hex');
	}

	async signGenesis(psbt: string): Promise<MsgTx> {
		this.signs++;
		const tx = decodeTx(Buffer.from(psbt, 'hex'));
		tx.txIn[0] = { ...tx.txIn[0], witness: [Buffer.alloc(64, 1)] };
		return tx;
	}

	async broadcast(tx: MsgTx): Promise<void> {
		this.broadcasts.push(tx);
	}

	/** Distinct txids broadcast. */
	broadcastTxids(): Set<string> {
		return new Set(this.broadcasts.map((t) => txid(t).toString('hex')));
	}
}

const filler: MsgTx = {
	version: 2,
	txIn: [
		{
			prevOut: { hash: Buffer.alloc(32, 0xee), index: 0 },
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0xffffffff
		}
	],
	txOut: [{ value: 1n, pkScript: Buffer.from([0x6a]) }],
	lockTime: 0
};

/** Mines each broadcast transaction into its own block of [filler, tx]. */
export class FakeChain implements ChainBridge {
	private tip = 100;
	private readonly heights = new Map<string, number>();
	private readonly headers = new Map<string, number>();
	private readonly wallet: FakeWallet;
	private reorgs = 0;
	/** The depth asked for by each wait, in order. */
	readonly depths: number[] = [];
	/** When set, waits resolve at one confirmation whatever depth is asked. */
	shallow = false;
	/** Broadcasts before this index have left the mempool. */
	private mempoolStart = 0;

	constructor(wallet: FakeWallet) {
		this.wallet = wallet;
	}

	/** Drops every block; each transaction confirms again under a new header. */
	reorg(): void {
		this.reorgs++;
		this.headers.clear();
	}

	/**
	 * Replaces the block that holds `tx` with another at the same height that
	 * holds it too, as a reorg of one block may. Proofs that name the old
	 * block no longer verify, and the next wait for `tx` answers with the new
	 * one.
	 */
	replace(tx: MsgTx): void {
		const height = this.heights.get(txid(tx).toString('hex'));
		if (height === undefined)
			throw new Error('replacing the block of an unconfirmed transaction');
		this.reorgs++;
		for (const [hash, h] of this.headers)
			if (h === height) this.headers.delete(hash);
	}

	/** Forgets every unconfirmed transaction, as an eviction or node restart would. */
	evictMempool(): void {
		this.mempoolStart = this.wallet.broadcasts.length;
	}

	async currentHeight(): Promise<number> {
		return this.tip;
	}

	async txBlockHeight(id: Buffer): Promise<number> {
		const h = this.heights.get(id.toString('hex'));
		if (h === undefined) throw new Error('unknown tx');
		return h;
	}

	async meanBlockTimestamp(): Promise<number> {
		return 1_700_000_000;
	}

	/**
	 * Replaces the block of each given transaction with an empty one and
	 * moves the tip past it. The transactions confirm again in later blocks
	 * the next time they are waited on.
	 */
	reorgOut(...txs: MsgTx[]): void {
		this.reorgs++;
		for (const tx of txs) {
			const id = txid(tx).toString('hex');
			const height = this.heights.get(id);
			for (const [hash, h] of this.headers)
				if (h === height) this.headers.delete(hash);
			this.heights.delete(id);
		}
		this.tip++;
		this.mempoolStart = 0;
	}

	/** Mines `n` empty blocks. */
	mine(n = 1): void {
		this.tip += n;
	}

	/** Every wait mines the transaction and then enough blocks to bury it. */
	async waitForConfirmation(
		tx: MsgTx,
		minConfirmations = 1
	): Promise<AnchorBlock> {
		this.depths.push(minConfirmations);
		const id = txid(tx).toString('hex');
		let height = this.heights.get(id);
		if (height === undefined) {
			if (
				!this.wallet.broadcasts
					.slice(this.mempoolStart)
					.some((t) => txid(t).toString('hex') === id)
			) {
				throw new Error('waiting on a transaction that is not in the mempool');
			}
			height = ++this.tip;
			this.heights.set(id, height);
		}
		if (!this.shallow)
			this.tip = Math.max(this.tip, height + minConfirmations - 1);
		const d = (b: Buffer): Buffer => sha256(sha256(b));
		const header: BlockHeader = {
			version: 0x20000000,
			prevBlock: Buffer.alloc(32, height),
			merkleRoot: d(Buffer.concat([txid(filler), txid(tx)])),
			timestamp: 1_700_000_000,
			bits: 0x207fffff,
			nonce: this.reorgs
		};
		this.headers.set(blockHash(header).toString('hex'), height);
		return { header, height, transactions: [filler, tx], txIndex: 1 };
	}

	async verifyHeader(header: BlockHeader, height: number): Promise<void> {
		if (this.headers.get(blockHash(header).toString('hex')) !== height) {
			throw new Error('header not on the best chain');
		}
	}
}

export interface Env {
	keys: TestKeys;
	wallet: FakeWallet;
	chain: FakeChain;
	stores: MintStores;
	config: MinterConfig;
	minter: Minter;
}

export const newEnv = (opts: Partial<MinterConfig> = {}): Env => {
	const keys = new TestKeys();
	const wallet = new FakeWallet();
	const chain = new FakeChain(wallet);
	const stores = memoryMintStores();
	const config: MinterConfig = {
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		network: 'regtest',
		...opts
	};
	return { keys, wallet, chain, stores, config, minter: new Minter(config) };
};

/**
 * A host lock written only against the FlowLock contract, standing in for
 * a database or cross-process mutex. Records every scope it is asked for.
 */
export const hostLock = (): { lock: FlowLock; scopes: string[] } => {
	const tails = new Map<string, Promise<unknown>>();
	const scopes: string[] = [];
	const lock: FlowLock = (scope, fn) => {
		scopes.push(scope);
		const run = (tails.get(scope) ?? Promise.resolve()).then(() => fn());
		tails.set(
			scope,
			run.catch(() => undefined)
		);
		return run;
	};
	return { lock, scopes };
};
