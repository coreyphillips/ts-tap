import type { Wallet } from 'beignet';
import { tapgarden, tapfreighter } from 'ts-tap';
import { BeignetKeys, MemoryKeyIndexStore, type KeyIndexStore } from './keys';
import { BeignetWallet } from './wallet';
import { BeignetChain, type ChainOptions } from './chain';
import {
	NativeAssetLightning,
	type NativeAssetLightningOptions
} from './lightning-service';
import {
	PersistentKeyIndexStore,
	persistentFreighterStores
} from './persistent-stores';

export * from './keys';
export * from './wallet';
export * from './chain';
export * from './courier';
export * from './lightning';
export * from './lightning-store';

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

export * from './lightning-channel';

export * from './lightning-recovery';

export * from './lightning-payments';

export * from './persistent-stores';
export * from './lightning-recovery-service';

export * from './lightning-service';

export * from './lightning-funding-proof';
export * from './lightning-watchtower';
export * from './lightning-blinded-invoice';
export * from './lightning-upstream-recovery';

export interface NativeBeignetAdapterOptions extends BeignetAdapterOptions {
	lightningStore: NativeAssetLightningOptions['store'];
	fetchProvenance: NativeAssetLightningOptions['fetchProvenance'];
	acceptIncoming?: NativeAssetLightningOptions['acceptIncoming'];
	validateAcceptedChannel?: NativeAssetLightningOptions['validateAcceptedChannel'];
	allowLegacyHtlcSignatures?: NativeAssetLightningOptions['allowLegacyHtlcSignatures'];
	openingCsvPolicy?: NativeAssetLightningOptions['openingCsvPolicy'];
	/** Allow a selected tower to hold revoked asset HTLC children in custody. */
	allowRevokedChildCustody?: boolean;
	price?: NativeAssetLightningOptions['price'];
	offlineReceive?: NativeAssetLightningOptions['offlineReceive'];
	interactiveFunding?: NativeAssetLightningOptions['interactiveFunding'];
	watchtowers?: NativeAssetLightningOptions['watchtowers'];
	watchtowerFeeRates?: NativeAssetLightningOptions['watchtowerFeeRates'];
	noAssetAllocations?: NativeAssetLightningOptions['noAssetAllocations'];
	now?: NativeAssetLightningOptions['now'];
	onError?: NativeAssetLightningOptions['onError'];
}

/** Share durable onchain, key, quote and funding state with the native host. */
export const createNativeBeignetAdapter = (
	wallet: Wallet,
	options: NativeBeignetAdapterOptions
): BeignetAdapter & { lightning: NativeAssetLightning } => {
	const adapter = createBeignetAdapter(wallet, {
		...options,
		stores: options.stores ?? persistentFreighterStores(options.lightningStore),
		keyIndexes:
			options.keyIndexes ?? new PersistentKeyIndexStore(options.lightningStore)
	});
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
	return {
		...adapter,
		lightning: new NativeAssetLightning({
			keyRing: adapter.keys,
			signer: adapter.keys,
			wallet: adapter.anchor,
			chain: adapter.chain,
			stores: adapter.stores,
			network,
			hrp,
			activationHeight: options.activationHeight,
			courier: options.courier,
			groupProofResolver: options.groupProofResolver,
			store: options.lightningStore,
			fetchProvenance: options.fetchProvenance,
			acceptIncoming: options.acceptIncoming,
			validateAcceptedChannel: options.validateAcceptedChannel,
			allowLegacyHtlcSignatures: options.allowLegacyHtlcSignatures,
			openingCsvPolicy: options.openingCsvPolicy,
			allowRevokedChildCustody: options.allowRevokedChildCustody,
			price: options.price,
			offlineReceive: options.offlineReceive,
			interactiveFunding: options.interactiveFunding,
			watchtowers: options.watchtowers,
			watchtowerFeeRates: options.watchtowerFeeRates,
			noAssetAllocations:
				options.noAssetAllocations ??
				(async (transaction) => adapter.anchor.noAssetAllocations(transaction)),
			now: options.now,
			onError: options.onError
		})
	};
};

export * from './lightning-interactive';
export * from './lightning-offline';
