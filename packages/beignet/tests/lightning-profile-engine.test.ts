import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { mkdtempSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import path from 'path';
import { lightning } from 'ts-tap';
import { createAssetLightningHost } from '../src/lightning';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import type { UpdateChange } from '../src/lightning-dual-update-types';
import { exerciseUpdate } from './lightning-dual-update-world';
import { fakeNode, withAssetEngine } from './lightning-fakes';
import {
	checkAnsweredRun,
	overlayOutcomes
} from './lightning-profile-fixture';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve for the generation 5 world's claims.
initEccLib(ecc);

type Host = Parameters<typeof createAssetLightningHost>[0];
interface Features {
	hasBit(bit: number): boolean;
}
/**
 * The engine's internals these pins read, by deep requires: no public entry
 * builds a final wallet or runs the host's check. Undefined on an engine
 * without them.
 */
interface Internals {
	completeAssetSpliceRecoveryHost(host: unknown): boolean;
	completeAssetSplicePaymentsHost(host: unknown): boolean;
	check: (this: { request(): unknown }, host: unknown) => void;
	refused: new (...args: never[]) => Error;
	/** A generation 5 node over `auxiliaryChannels`: its features and its action log. */
	node(auxiliaryChannels: unknown): { features: Features; log: unknown[] };
}
const internals = (): Internals | undefined => {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const dist = path.dirname(lib);
		const transport = load(
			path.join(lib, 'channel/asset-splice-update-transport.js')
		);
		const batch = load(path.join(lib, 'channel/asset-splice-update-batch.js'));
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
			check,
			refused: batch.AssetUpdateRefused,
			node: (auxiliaryChannels): { features: Features; log: unknown[] } => {
				const dir = mkdtempSync(path.join(tmpdir(), 'ts-tap-profile-'));
				try {
					const fresh = generateFinalDaemonWallet(false, false, false, true);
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
const payments = (): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes('assetSplicePayments:v1') ===
	true;
const policy = (extra: Record<string, unknown>): Host['dualFunding'] =>
	({
		contribution: (): undefined => undefined,
		selectContribution: async (): Promise<never> => {
			throw Error('No fixture opening');
		},
		selectSplice: async (): Promise<never> => {
			throw Error('No fixture splice');
		},
		assetSpliceRecovery: true,
		...extra
	}) as Host['dualFunding'];

describe('the wallet host and an engine that runs routed asset payments on the private splice profile', function () {
	this.timeout(60000);

	for (const optIn of [false, true])
		it(`I1: over the real attachment ${optIn ? 'with' : 'without'} the opt-in, the engine advertises bit 461 and ${optIn ? '' : 'not '}bit 465, and logs nothing`, function () {
			const engine = internals();
			if (!engine || !payments()) return this.skip();
			const host = createAssetLightningHost({
				store: new lightning.MemoryLightningStore(),
				hrp: 'taprt',
				fixedOutputFees: {},
				dualFunding: policy(optIn ? { assetSplicePayments: true } : {})
			});
			const channels = host.attachment.auxiliaryChannels;
			expect(
				engine.completeAssetSpliceRecoveryHost(channels.dualFunding)
			).to.equal(true);
			expect(
				engine.completeAssetSplicePaymentsHost(channels.dualFunding)
			).to.equal(optIn);
			const { features, log } = engine.node(channels);
			expect(features.hasBit(461), 'bit 461').to.equal(true);
			expect(features.hasBit(465), 'bit 465').to.equal(optIn);
			expect(
				log.filter((entry) =>
					JSON.stringify(entry).includes('asset_payments_not_advertised')
				)
			).to.deep.equal([]);
		});

	it("I2: the engine's own check runs the attachment's member over a round: it returns for a good round, refuses a bad one with the host's text, and builds no round for a host that does not declare the version", async function () {
		const engine = internals();
		if (!engine || !payments()) return this.skip();
		const restore = withAssetEngine();
		let ran = false;
		try {
			await exerciseUpdate.call(this, false, 0, undefined, {
				version2: true,
				beforeMembers: (world): void => {
					// The host reads side 0's store as that side's wallet.
					const host = createAssetLightningHost({
						store: world.devices[0].store,
						hrp: 'taprt',
						dualFunding: policy({ assetSplicePayments: true })
					});
					host.attachment.bind(fakeNode());
					// The world's wallet keeps no anchor reader, which the
					// service only asks for when it imports.
					const service = host.start(
						{ ...world.devices[0].wallet, anchor: {} } as never,
						{
							fetchProvenance: async (): Promise<never> => {
								throw Error('Unexpected external history');
							}
						}
					);
					try {
						const member = (
							host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig
						).dualFunding!;
						const r0 = world.rounds[0];
						const add = r0.changes[0] as Extract<UpdateChange, { kind: 'add' }>;
						const run = (given: unknown, round: unknown): unknown =>
							engine.check.call({ request: (): unknown => round }, given);
						expect(run(member, r0)).to.equal(undefined);
						for (const [round, text] of [
							[
								{
									...r0,
									changes: [{ ...add, hostRecord: Buffer.alloc(33) }]
								},
								'Invalid asset update host record'
							],
							[
								{
									...r0,
									changes: [{ ...add, htlc: { ...add.htlc, id: 1n } }]
								},
								'Unexpected HTLC id for offerer'
							],
							[
								{ ...r0, channelId: 'ab'.repeat(32) },
								'Missing original opening'
							]
						] as const) {
							let refused: unknown;
							try {
								run(member, round);
							} catch (error) {
								refused = error;
							}
							expect(refused).to.be.instanceOf(engine.refused);
							expect((refused as Error).message).to.equal(text);
						}
						// Without the version, or without the check, no round is built.
						for (const undeclared of [
							{ checkAssetUpdate: member.checkAssetUpdate },
							{ assetSplicePaymentsVersion: 1 }
						])
							expect(
								engine.check.call(
									{
										request: (): never => {
											throw Error('The round was built');
										}
									},
									undeclared
								)
							).to.equal(undefined);
						ran = true;
					} finally {
						service.close();
					}
				}
			});
		} finally {
			restore();
		}
		expect(ran).to.equal(true);
	});

	it('I3: on this engine, a profile channel whose info is answered and whose ledger the store does not hold shows no units and is refused by ID with T10, and closes and resumes as with that info undefined', async function () {
		if (!payments()) return this.skip();
		const restore = withAssetEngine();
		try {
			checkAnsweredRun(
				await overlayOutcomes('answered'),
				await overlayOutcomes('undefined')
			);
		} finally {
			restore();
		}
	});
});
