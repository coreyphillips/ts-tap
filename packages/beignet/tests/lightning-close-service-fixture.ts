import * as native from 'beignet/lightning';
import { createRequire } from 'module';
import path from 'path';
import type { proof } from '../../../src';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningEvent,
	type AssetLightningHostOptions
} from '../src/lightning';
import { p2trKey } from '../src/lightning-channel';
import {
	closeAttemptKey,
	importCloseAttempt,
	type CloseAttempt
} from '../src/lightning-close-store';
import type { DualCloseHost } from '../src/lightning-dual-close';
import {
	fakeBackend,
	fakeNode,
	fakeWallet,
	KEY,
	type FakeBackend,
	type FakeChannel,
	type Started
} from './lightning-fakes';

/** What an engine states of itself. */
export interface StatedApi {
	version: number;
	surfaces: readonly string[];
	declared?: unknown;
}
/** The surfaces of the private splice profile, which only some engines name. */
export const PROFILE_SURFACES = [
	'dualFunding:v1',
	'assetSplice:v1',
	'assetSpliceRecovery:v1',
	'assetSplicePayments:v1'
];
export const CLOSE = 'assetClose:v1';

/**
 * Makes the engine under test state `change` of its own contract, until the
 * returned call. The module that holds the statement is written, since the
 * contract itself is frozen and the package reads it live.
 */
export const statesApi = (
	change: (own: StatedApi) => StatedApi
): (() => void) => {
	const load = createRequire(__filename);
	const held = load(
		path.join(
			path.dirname(load.resolve('beignet/lightning')),
			'channel/auxiliary-api.js'
		)
	) as { AUXILIARY_CHANNELS_API: StatedApi };
	const own = held.AUXILIARY_CHANNELS_API;
	held.AUXILIARY_CHANNELS_API = change(own);
	const now = (
		native.channel as unknown as { AUXILIARY_CHANNELS_API: StatedApi }
	).AUXILIARY_CHANNELS_API;
	if (now !== held.AUXILIARY_CHANNELS_API)
		throw Error('The engine under test does not read its statement live');
	// The dev pin has no builders for an asset opening's scripts, which a host
	// with dual funding is refused without. Only the names: none is called.
	const script = native.script as unknown as Record<string, unknown>;
	const added = [
		'buildTaprootToLocalOutput',
		'buildTaprootToRemoteOutput',
		'buildTaprootAnchorOutput'
	].filter((name) => !(name in script));
	for (const name of added)
		Object.defineProperty(script, name, {
			value: () => {
				throw Error('not in this engine');
			},
			configurable: true
		});
	return () => {
		for (const name of added) delete script[name];
		held.AUXILIARY_CHANNELS_API = own;
	};
};
/** The engine's own statement with the profile's surfaces, and the close where `at` puts it. */
export const statesClose = (
	at: 'declared' | 'surfaces' | 'neither' = 'declared'
): (() => void) =>
	statesApi((own) => ({
		version: own.version,
		surfaces: [
			...new Set([
				...own.surfaces.filter((name) => name !== CLOSE),
				...PROFILE_SURFACES
			]),
			...(at === 'surfaces' ? [CLOSE] : [])
		],
		declared: at === 'declared' ? [CLOSE] : []
	}));

/** The least dual funding policy with splice recovery, and `more`. */
export const closePolicy = (
	more: Record<string, unknown> = {}
): AssetLightningHostOptions['dualFunding'] =>
	({
		contribution: (): bigint => 50_000n,
		selectContribution: async (): Promise<{
			assets: [];
			maximumFeeSats: bigint;
		}> => ({ assets: [], maximumFeeSats: 700n }),
		selectSplice: async (): Promise<never> => {
			throw Error('No fixture spend');
		},
		assetSpliceRecovery: true,
		assetSplicePayments: true,
		...more
	}) as AssetLightningHostOptions['dualFunding'];

export interface CloseService extends Started {
	/** The close host the service was given; undefined with the option off. */
	closes?: DualCloseHost;
}
/**
 * A started service whose host has the close opt-in (`policy` changes it),
 * over `backend`'s rows. Its wallet knows its own taproot key. Call it with
 * the engine's statement in place (`statesClose`).
 */
export const closeService = (
	o: {
		policy?: Record<string, unknown>;
		backend?: FakeBackend;
		peer?: string;
		/** What the engine holds when the service starts. */
		channels?: FakeChannel[];
	} = {}
): CloseService => {
	const backend = o.backend ?? fakeBackend();
	const store = lightningStore(backend, 'tap/ln/');
	const clock = { now: 1_000n };
	const host = createAssetLightningHost<unknown>({
		store,
		hrp: 'taprt',
		allowLegacyHtlcSignatures: (): boolean => true,
		now: (): bigint => clock.now,
		dualFunding: closePolicy({ assetClose: true, ...o.policy })
	});
	const node = fakeNode(
		[{ pubkey: o.peer ?? KEY.toString('hex'), remoteInit: {} }],
		() => clock.now
	);
	node.channels.push(...(o.channels ?? []));
	host.attachment.bind(node);
	const events: AssetLightningEvent[] = [];
	const errors: unknown[] = [];
	const wallet = fakeWallet();
	Object.assign(wallet.anchor, {
		noAssetAllocations: (tx: proof.MsgTx): { internalKey: Buffer }[] =>
			tx.txOut
				.filter((out) => out.pkScript.equals(p2trKey(KEY)))
				.map(() => ({ internalKey: KEY }))
	});
	const service = host.start(wallet, {
		fetchProvenance: async (): Promise<never> => {
			throw new Error('not reached in this test');
		},
		now: (): bigint => clock.now,
		onEvent: (event): number => events.push(event),
		onError: (error): number => errors.push(error)
	});
	const { closes } = (
		service as unknown as { options: { closes?: DualCloseHost } }
	).options;
	return {
		backend,
		store,
		host,
		node,
		wallet,
		events,
		errors,
		clock,
		service,
		closes
	};
};

/** Writes `count` retained closes of `channelId`, as their retains leave them. */
export const retainedCloses = (
	made: Started,
	channelId: string,
	count: number
): void =>
	made.store.transaction((tx) => {
		for (let n = 1; n <= count; n++) {
			const row: CloseAttempt = {
				version: 1,
				peer: KEY.toString('hex'),
				isInitiator: true,
				outpoint: 'ab'.repeat(32) + ':0',
				stateNumber: '1',
				retained: {
					finalDigest: Buffer.alloc(32, n).toString('hex'),
					txid: 'cd'.repeat(32)
				}
			};
			tx.put(
				closeAttemptKey(channelId, Buffer.alloc(32, n).toString('hex')),
				JSON.stringify(row)
			);
		}
	});
/** The import row of `channelId`, as the import writes it, and the service told of it with `tell`. */
export const importedClose = (
	made: CloseService,
	channelId: string,
	tell = true
): void => {
	made.store.transaction((tx) =>
		importCloseAttempt(
			tx,
			{ channelId, attempt: '01'.repeat(32), peer: KEY.toString('hex') },
			{
				finalDigest: '02'.repeat(32),
				txid: '03'.repeat(32),
				blockHash: '04'.repeat(32),
				blockHeight: 7
			}
		)
	);
	if (tell)
		(
			made.closes as unknown as { tellImported(channelId: string): void }
		).tellImported(channelId);
};
