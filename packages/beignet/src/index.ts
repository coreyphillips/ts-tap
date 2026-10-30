import type { Wallet } from 'beignet';
import { tapgarden, tapfreighter } from 'ts-tap';
import { BeignetKeys, MemoryKeyIndexStore, type KeyIndexStore } from './keys';
import { BeignetWallet } from './wallet';
import { BeignetChain, type ChainOptions } from './chain';

export * from './keys';
export * from './wallet';
export * from './chain';
export * from './courier';
export * from './lightning';

export interface BeignetAdapterOptions extends ChainOptions {
	/** Reuse these stores and keyIndexes when rebuilding the adapter. */
	stores?: tapfreighter.FreighterStores;
	keyIndexes?: KeyIndexStore;
	activationHeight?: number;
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
}

/** One adapter for one live wallet. Keep one writer per set of stores. */
export const createBeignetAdapter = (
	wallet: Wallet,
	options: BeignetAdapterOptions = {}
): BeignetAdapter => {
	const stores = options.stores ?? tapfreighter.memoryFreighterStores();
	const keyIndexes = options.keyIndexes ?? new MemoryKeyIndexStore();
	const keys = new BeignetKeys(wallet, keyIndexes);
	const anchor = new BeignetWallet(wallet, keys);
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
		network,
		activationHeight: options.activationHeight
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
		freighter: new tapfreighter.Freighter({
			...shared,
			hrp,
			courier: options.courier,
			groupProofResolver: options.groupProofResolver
		})
	};
};
