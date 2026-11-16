import type { Wallet } from 'beignet';
import { TapError, proof, tapgarden, tapfreighter } from 'ts-tap';
import {
	BeignetErrorCode,
	BeignetKeys,
	MemoryKeyIndexStore,
	type KeyIndexStore
} from './keys';
import { BeignetWallet, type FeeLimits } from './wallet';
import { BeignetChain, type ChainOptions } from './chain';

export * from './keys';
export * from './wallet';
export * from './chain';
export * from './courier';
export * from './build';

export interface BeignetAdapterOptions extends ChainOptions, FeeLimits {
	/**
	 * Durable stores and key indexes travel together: `keyIndexes` is required
	 * whenever `stores` is given. Leave both out only for throwaway in-memory use.
	 */
	stores?: tapfreighter.FreighterStores;
	keyIndexes?: KeyIndexStore;
	/**
	 * Shared by the minter and the freighter. Without one, only adapters
	 * given this same `stores` object exclude each other.
	 */
	lock?: tapgarden.FlowLock;
	activationHeight?: number;
	/** Confirmations before proofs are built and delivered. 1 on regtest, 6 elsewhere. */
	minConfirmations?: number;
	/** Depth below which repairProofs() re-checks proofs. 6 by default. */
	reorgSafeDepth?: number;
	courier?: tapfreighter.FreighterConfig['courier'];
	groupProofResolver?: tapfreighter.FreighterConfig['groupProofResolver'];
	/** Randomness for V2 alt leaf keys. Defaults to crypto.getRandomValues. */
	randomBytes?: tapfreighter.FreighterConfig['randomBytes'];
	proofPublisher?: tapgarden.MinterConfig['proofPublisher'];
}

export interface BeignetAdapter {
	keys: BeignetKeys;
	anchor: BeignetWallet;
	chain: BeignetChain;
	stores: tapfreighter.FreighterStores;
	keyIndexes: KeyIndexStore;
	minter: tapgarden.Minter;
	freighter: tapfreighter.Freighter;
	/**
	 * Satoshis held in the anchor outputs of live assets. Beignet does not see
	 * those outputs, so its balance leaves them out. An anchor holding only a
	 * tombstone or a burn is not counted, though its sats are the wallet's.
	 */
	tapLockedSats(): Promise<bigint>;
}

const anchorValue = async (
	stores: tapfreighter.FreighterStores,
	utxo: tapgarden.UtxoView
): Promise<bigint> => {
	for (const a of utxo.assets) {
		const file = await stores.proofs.getProofFile(
			a.assetId,
			a.scriptKey,
			utxo.outPoint
		);
		if (!file) continue;
		const { proofs } = proof.decodeFile(file);
		const last = proof.decodeProof(proofs[proofs.length - 1].proofBytes);
		const op = proof.proofOutPoint(last);
		const out = last.anchorTx.txOut[op.index];
		if (
			out &&
			`${Buffer.from(op.hash).reverse().toString('hex')}:${op.index}` ===
				utxo.outPoint
		)
			return out.value;
	}
	throw new TapError(
		BeignetErrorCode.Chain,
		`no stored proof for anchor ${utxo.outPoint}`
	);
};

/**
 * One adapter for one live wallet. Adapters given the same `stores` object
 * serialize their flows. Stores reachable another way need `lock`.
 */
export const createBeignetAdapter = (
	wallet: Wallet,
	options: BeignetAdapterOptions = {}
): BeignetAdapter => {
	// Parcel and batch ids are derived keys, so a fresh counter over old
	// stores would hand out ids that are already in use.
	if (options.stores && !options.keyIndexes) {
		throw new TapError(
			BeignetErrorCode.Key,
			'keyIndexes is required when stores is supplied'
		);
	}
	const stores = options.stores ?? tapfreighter.memoryFreighterStores();
	const keyIndexes = options.keyIndexes ?? new MemoryKeyIndexStore();
	const keys = new BeignetKeys(wallet, keyIndexes);
	const anchor = new BeignetWallet(wallet, keys, options);
	const network =
		wallet.network === 'bitcoin'
			? 'mainnet'
			: wallet.network === 'testnet'
				? 'testnet3'
				: wallet.network;
	// The flows treat a block as safe from reorgs only at the larger of the
	// two depths, so no shallower header is cached.
	const chain = new BeignetChain(wallet, {
		...options,
		headerCacheDepth:
			options.headerCacheDepth ??
			Math.max(
				options.minConfirmations ?? tapgarden.defaultMinConfirmations(network),
				options.reorgSafeDepth ?? tapgarden.DEFAULT_REORG_SAFE_DEPTH
			)
	});
	const hrp =
		wallet.network === 'bitcoin'
			? 'tapbc'
			: wallet.network === 'regtest'
				? 'taprt'
				: 'taptb';
	const shared = {
		keyRing: keys,
		signer: keys,
		wallet: anchor,
		chain,
		stores,
		lock: options.lock,
		network,
		activationHeight: options.activationHeight,
		minConfirmations: options.minConfirmations,
		reorgSafeDepth: options.reorgSafeDepth
	};
	const freighter = new tapfreighter.Freighter({
		...shared,
		hrp,
		courier: options.courier,
		groupProofResolver: options.groupProofResolver,
		randomBytes: options.randomBytes
	});
	return {
		keys,
		anchor,
		chain,
		stores,
		keyIndexes,
		minter: new tapgarden.Minter({
			...shared,
			proofPublisher: options.proofPublisher
		}),
		freighter,
		async tapLockedSats(): Promise<bigint> {
			let total = 0n;
			for (const utxo of await freighter.listUtxos())
				total += await anchorValue(stores, utxo);
			return total;
		}
	};
};
