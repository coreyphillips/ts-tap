import type { Wallet } from 'beignet';
import { TapError, courier, tapgarden, tapfreighter } from 'ts-tap';
import {
	BeignetErrorCode,
	BeignetKeys,
	MemoryKeyIndexStore,
	TAP_KEY_PURPOSE,
	type KeyIndexStore
} from './keys';
import { BeignetWallet, type FeeLimits } from './wallet';
import { BeignetChain, type ChainOptions } from './chain';
import {
	recoverFromUniverse,
	type RecoveryOptions,
	type RecoveryResult
} from './backup';

export * from './keys';
export * from './wallet';
export * from './chain';
export * from './courier';
export * from './backup';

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
	 * Key counters, owned unspent assets with their proofs, groups and
	 * receive addresses, as one versioned JSON blob. No private keys.
	 */
	exportBackup(): Promise<Buffer>;
	/** Verifies all of a backup before writing any of it. */
	importBackup(blob: Buffer | string): Promise<tapfreighter.BackupImportResult>;
	/** Rediscovers published assets from the seed alone. */
	recoverFromUniverse(
		universe: courier.UniverseRpcCourier,
		options?: RecoveryOptions
	): Promise<RecoveryResult>;
}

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
	const chain = new BeignetChain(wallet, options);
	const network =
		wallet.network === 'bitcoin'
			? 'mainnet'
			: wallet.network === 'testnet'
			? 'testnet3'
			: wallet.network;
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
		groupProofResolver: options.groupProofResolver
	});
	const backup: tapfreighter.BackupContext = {
		freighter,
		stores,
		keyRing: keys,
		keyIndexes,
		keyScheme: {
			network,
			purpose: TAP_KEY_PURPOSE,
			coinType: keys.coinType,
			account: keys.account
		}
	};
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
		exportBackup: () => tapfreighter.exportBackup(backup),
		importBackup: (blob) => tapfreighter.importBackup(backup, blob),
		recoverFromUniverse: (universe, recovery) =>
			recoverFromUniverse(keys, keyIndexes, freighter, universe, recovery)
	};
};
