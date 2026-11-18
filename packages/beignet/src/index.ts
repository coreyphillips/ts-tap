import type { Wallet } from 'beignet';
import { TapError, proof, tapgarden, tapfreighter, type address } from 'ts-tap';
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
	/**
	 * The Taproot Assets network the wallet is on. Required for a Beignet
	 * `testnet` wallet, which may be on testnet3 or testnet4: the two have
	 * different activation heights, and the adapter does not guess. Any other
	 * wallet may leave it out, and one that sets it must name its own network.
	 */
	tapNetwork?: address.TapNetwork;
	/**
	 * Overrides the network's activation height, the block from which the
	 * stricter transfer proof rules apply. Only for a chain whose height is
	 * not in `proof.ACTIVATION_HEIGHTS`.
	 */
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
	/** The Taproot Assets network of the wallet, as given to both flows. */
	network: address.TapNetwork;
	keys: BeignetKeys;
	anchor: BeignetWallet;
	chain: BeignetChain;
	stores: tapfreighter.FreighterStores;
	keyIndexes: KeyIndexStore;
	minter: tapgarden.Minter;
	freighter: tapfreighter.Freighter;
	/**
	 * The lock the Minter and the Freighter run their flows under: the one
	 * given as `lock`, or the one shared by everything over `stores`.
	 */
	lock: tapgarden.FlowLock;
	/**
	 * Satoshis held in the anchor outputs of live assets. Beignet does not see
	 * those outputs, so its balance leaves them out. An anchor holding only a
	 * tombstone or a burn is not counted, though its sats are the wallet's.
	 */
	tapLockedSats(): Promise<bigint>;
	/**
	 * The satoshis each anchor output of live assets holds, by its outpoint
	 * (`txid:index`, as `freighter.listUtxos()` names it), read from the
	 * stored proofs: what `tapLockedSats()` adds up. An anchor holds what
	 * its output pays, which is more than the 1,000 sats of a mint output
	 * where the output also carries Bitcoin of the wallet's, as the sweep of
	 * a channel closed by force does.
	 */
	tapAnchorValues(): Promise<Map<string, bigint>>;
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

/** The Taproot Assets networks a wallet on each Beignet network can be on. */
const TAP_NETWORKS: Record<string, readonly address.TapNetwork[]> = {
	bitcoin: ['mainnet'],
	testnet: ['testnet3', 'testnet4'],
	signet: ['signet'],
	regtest: ['regtest']
};

/**
 * The Taproot Assets network of a wallet on Beignet's `walletNetwork`.
 * Beignet's `testnet` is testnet3 or testnet4 depending on the Electrum
 * server it is pointed at, so it needs `tapNetwork` to say which. Throws
 * BeignetErrorCode.Network when the choice is missing or impossible.
 */
export const resolveTapNetwork = (
	walletNetwork: string,
	tapNetwork?: address.TapNetwork
): address.TapNetwork => {
	const candidates = Object.prototype.hasOwnProperty.call(
		TAP_NETWORKS,
		walletNetwork
	)
		? TAP_NETWORKS[walletNetwork]
		: [];
	if (candidates.length === 0)
		throw new TapError(
			BeignetErrorCode.Network,
			`no Taproot Assets network for Beignet network "${walletNetwork}"`
		);
	if (tapNetwork === undefined) {
		if (candidates.length > 1)
			throw new TapError(
				BeignetErrorCode.Network,
				`Beignet's "${walletNetwork}" is ${candidates.join(' or ')}: pass tapNetwork to say which`
			);
		return candidates[0];
	}
	if (!candidates.includes(tapNetwork))
		throw new TapError(
			BeignetErrorCode.Network,
			`tapNetwork "${tapNetwork}" is not a network of Beignet's "${walletNetwork}" (${candidates.join(', ')})`
		);
	return tapNetwork;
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
	// The address prefix, activation height and confirmation depth follow it.
	const network = resolveTapNetwork(wallet.network, options.tapNetwork);
	const stores = options.stores ?? tapfreighter.memoryFreighterStores();
	const keyIndexes = options.keyIndexes ?? new MemoryKeyIndexStore();
	const keys = new BeignetKeys(wallet, keyIndexes);
	const anchor = new BeignetWallet(wallet, keys, options);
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
	const lock = options.lock ?? tapgarden.storesLock(stores);
	const shared = {
		keyRing: keys,
		signer: keys,
		wallet: anchor,
		chain,
		stores,
		lock,
		network,
		activationHeight: options.activationHeight,
		minConfirmations: options.minConfirmations,
		reorgSafeDepth: options.reorgSafeDepth
	};
	const freighter = new tapfreighter.Freighter({
		...shared,
		courier: options.courier,
		groupProofResolver: options.groupProofResolver,
		randomBytes: options.randomBytes
	});
	const anchorValues = async (): Promise<Map<string, bigint>> => {
		const values = new Map<string, bigint>();
		for (const utxo of await freighter.listUtxos())
			values.set(utxo.outPoint, await anchorValue(stores, utxo));
		return values;
	};
	return {
		network,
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
		lock,
		tapAnchorValues: anchorValues,
		async tapLockedSats(): Promise<bigint> {
			let total = 0n;
			for (const value of (await anchorValues()).values()) total += value;
			return total;
		}
	};
};
