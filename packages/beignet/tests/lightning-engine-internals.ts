import * as native from 'beignet/lightning';
import { mkdtempSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import path from 'path';

export interface Features {
	hasBit(bit: number): boolean;
}
/**
 * The engine's internals these pins read, by deep requires: no public entry
 * builds a final wallet or runs the host's check. Undefined on an engine
 * without them.
 */
export interface Internals {
	completeAssetSpliceRecoveryHost(host: unknown): boolean;
	completeAssetSplicePaymentsHost(host: unknown): boolean;
	/** Undefined on an engine before the conversion splice (0.47.0). */
	completeAssetConversionHost?(host: unknown): boolean;
	check: (this: { request(): unknown }, host: unknown) => void;
	refused: new (...args: never[]) => Error;
	/**
	 * A node of `generation`, 5 by default, over `auxiliaryChannels`: its
	 * features and its action log.
	 */
	node(
		auxiliaryChannels: unknown,
		generation?: 5 | 6
	): { features: Features; log: unknown[] };
}
export const internals = (): Internals | undefined => {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const dist = path.dirname(lib);
		const transport = load(
			path.join(lib, 'channel/asset-splice-update-transport.js')
		);
		const batch = load(path.join(lib, 'channel/asset-splice-update-batch.js'));
		// An engine before the conversion splice still runs the other pins.
		let conversion: { completeAssetConversionHost?(host: unknown): boolean } =
			{};
		try {
			conversion = load(
				path.join(lib, 'channel/asset-conversion-transport.js')
			);
		} catch {}
		const { generateFinalDaemonWallet } = load(
			path.join(lib, 'storage/final-wallet-generation.js')
		);
		const { SqliteStorage } = load(path.join(lib, 'storage/sqlite-storage.js'));
		const { nodeStorageView } = load(
			path.join(dist, 'cli/node-storage-view.js')
		);
		const { bip32RootFromSeed } = load(path.join(lib, 'keys/wallet-keys.js'));
		const { bindFinalDaemonView } = load(
			path.join(lib, 'storage/final-daemon-admission.js')
		);
		const { LightningNode } = load(path.join(lib, 'node/lightning-node.js'));
		const { mnemonicToSeedSync } = load(
			load.resolve('bip39', { paths: [path.dirname(dist)] })
		);
		const check = batch.AssetSpliceUpdateBatch?.prototype?.check;
		if (
			typeof transport.completeAssetSplicePaymentsHost !== 'function' ||
			typeof check !== 'function' ||
			typeof batch.AssetUpdateRefused !== 'function'
		)
			return undefined;
		// A chain that answers nothing, and a funding provider that funds
		// nothing: the node is only built, never started.
		const chainBackend = new Proxy(
			{},
			{
				get: (_t, key): unknown =>
					key === 'then' ? undefined : async (): Promise<undefined> => undefined
			}
		);
		const fundingProvider = {
			buildFundingTransaction: async (): Promise<never> => {
				throw Error('No funding');
			},
			broadcastTransaction: async (): Promise<string> => 'none',
			resolveFinalOpeningInputs: async (): Promise<never> => {
				throw Error('No funding');
			},
			supportsFixedOutputFees: (): boolean => true,
			sponsorCoinsReady: (): number => 1_000_000
		};
		return {
			completeAssetSpliceRecoveryHost:
				transport.completeAssetSpliceRecoveryHost,
			completeAssetSplicePaymentsHost:
				transport.completeAssetSplicePaymentsHost,
			completeAssetConversionHost: conversion.completeAssetConversionHost,
			check,
			refused: batch.AssetUpdateRefused,
			node: (
				auxiliaryChannels,
				generation = 5
			): { features: Features; log: unknown[] } => {
				const dir = mkdtempSync(path.join(tmpdir(), 'ts-tap-profile-'));
				try {
					const fresh =
						generation === 6
							? generateFinalDaemonWallet(false, false, false, false, true)
							: generateFinalDaemonWallet(false, false, false, true);
					const db = SqliteStorage.createFinalWallet(
						path.join(dir, 'lightning.db'),
						fresh.binding
					);
					try {
						const seed = mnemonicToSeedSync(fresh.mnemonic);
						const storage = nodeStorageView(db);
						bindFinalDaemonView(
							storage,
							bip32RootFromSeed(seed),
							fundingProvider,
							chainBackend
						);
						const node = LightningNode.fromMnemonic(fresh.mnemonic, {
							network: native.invoice.Network.REGTEST,
							seed,
							storage,
							chainBackend,
							fundingProvider,
							peerStorageEnabled: false,
							auxiliaryChannels
						});
						const features = node.getLocalFeatures() as Features;
						const log = (node.getActionLog?.() ?? []) as unknown[];
						node.destroy?.();
						return { features, log };
					} finally {
						db.close();
					}
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			}
		};
	} catch {
		return undefined;
	}
};
