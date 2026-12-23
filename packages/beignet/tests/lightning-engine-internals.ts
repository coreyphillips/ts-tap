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
	/** The engine's conversion terms checks: undefined before 0.47.0. */
	terms?: {
		canonicalAssetConversionTerms(terms: unknown): unknown;
		assetConversionTermsDigest(terms: unknown): Buffer;
		assetConversionTermsFailure(
			terms: unknown,
			expected: unknown,
			nowMs: number
		): string | undefined;
	};
	/** The engine's final reserve check: undefined on an engine without it. */
	reserves?: {
		validateFinalSpliceReserves(
			capacity: bigint,
			terms: {
				localDustLimitSatoshis: number;
				remoteDustLimitSatoshis: number;
				commitmentFeeratePerKw: number;
			},
			balances: { localBalanceMsat: bigint; remoteBalanceMsat: bigint },
			htlcs: readonly { amountMsat: bigint }[],
			localIsOpener: boolean,
			outputOwners: readonly [boolean, boolean]
		): void;
	};
	/** The engine's carrier check of an asset channel: undefined on an engine without it. */
	carrier?: {
		auxiliaryCarrierError(opening: {
			feeratePerKw: number;
			fundingSatoshis: bigint;
			pushMsat: bigint;
			dustLimitSatoshis: bigint;
			openerAssetBalance: bigint;
			acceptorAssetBalance: bigint;
		}): string | undefined;
	};
	/** The texts a start is refused with: undefined before 0.47.0. */
	startTexts?: Record<string, string>;
	/** The engine's frozen-candidate rebuild of a splice: undefined on an engine without it. */
	splice?: {
		buildFinalSpliceCandidate(
			terms: Record<string, unknown>,
			inputs: readonly Record<string, unknown>[],
			outputs: readonly {
				serialId: bigint;
				amountSats: bigint;
				scriptPubkey: Buffer;
			}[]
		): {
			tx: {
				ins: { hash: Buffer }[];
				weight(): number;
				clone(): {
					setWitness(index: number, witness: Buffer[]): void;
					weight(): number;
				};
			};
		};
	};
	/** The engine's taproot funding script: undefined on an engine without it. */
	fundingScript?: {
		createTaprootFundingScript(
			first: Buffer,
			second: Buffer,
			tweak?: Buffer,
			root?: Buffer
		): { p2trOutput: Buffer };
	};
	/** The engine's fee floor: undefined on an engine without it. */
	fees?: {
		checkFeeSufficiency(
			fee: bigint,
			weight: number,
			feeratePerKw: number
		): string | null;
	};
	/**
	 * The engine's conversion layout: its map of a host's description, its
	 * checks, digests and frozen-candidate check. Undefined before 0.47.0.
	 */
	layout?: {
		describedConversionLayout(
			base: Record<string, unknown>,
			relativeSatoshis: readonly [bigint, bigint],
			description: unknown
		): Record<string, unknown>;
		checkConversionLayout(
			layout: Record<string, unknown>,
			expectation: {
				terms: unknown;
				isInitiator: boolean;
				isOpener: boolean;
				parentValueSats: bigint;
				relativeSatoshis: readonly [bigint, bigint];
			}
		): void;
		assetConversionLayoutDigest(layout: Record<string, unknown>): Buffer;
		assetConversionAgreementDigest(
			layoutDigest: Buffer,
			planDigest: Buffer
		): Buffer;
		/** The final digest the exits sign over (#2151 T3a, E2). */
		assetConversionFinalDigest(
			layoutDigest: Buffer,
			targetType: Buffer,
			candidateHash: Buffer,
			fundingRoot: Buffer | undefined,
			authorizations: readonly [Buffer, Buffer],
			proofDigest: Buffer
		): Buffer;
		verifyConversionCandidate(
			layout: Record<string, unknown>,
			acknowledged: {
				layoutDigest: Buffer;
				agreement: Buffer;
				planDigest: Buffer;
			},
			isInitiator: boolean,
			frozen: unknown,
			funding: Record<string, unknown>,
			authorizations: readonly [Buffer, Buffer]
		): {
			finalDigest: Buffer;
			proofDigest: Buffer;
			/** The frozen candidate the transport signs (#2151 T4a1, E6), in the engine's own bitcoinjs-lib. */
			candidate: {
				tx: {
					toBuffer(): Buffer;
					constructor: { fromBuffer(raw: Buffer): never };
				};
				localInputs: number[];
				scripts: Buffer[];
				values: number[];
			};
		};
	};
	/** The engine's check of a funding input's witness (#2151 T4a1, E6): undefined on an engine without it. */
	funding?: {
		validateFundingWitness(
			tx: unknown,
			index: number,
			stack: Buffer[],
			prevouts: { scripts: Buffer[]; values: bigint[] }
		): string | null;
	};
	/**
	 * The engine's conversion lock coordinator over its splice lock, which
	 * build the contexts of the three lock members (#2151 T4a2, E7 and E8):
	 * undefined before 0.47.0.
	 */
	lock?: {
		ConversionLockCoordinator: new (deps: Record<string, unknown>) => {
			register(id: string, source: Record<string, unknown>, tip?: number): void;
			observe(
				id: string,
				txid: string,
				height: number | undefined,
				prove: ((height: number) => Promise<unknown>) | undefined,
				fresh: () => boolean,
				tip?: number
			): Promise<void>;
			peerLocked(id: string, peer: string, txid: string): boolean;
		};
		AssetSpliceLock: new (
			terms: Record<string, unknown>,
			journal: {
				read(): readonly Record<string, unknown>[];
				append(event: Record<string, unknown>, expectedLength: number): void;
			},
			verify: (terms: unknown, anchor: unknown) => Promise<void>,
			mayAdopt?: () => boolean
		) => {
			observe(anchor: Record<string, unknown> | null): Promise<void>;
			peerLocked(txid: string): Promise<void>;
			state(): {
				localLocked: boolean;
				peerLocked: boolean;
				adopted: boolean;
				needsReconciliation: boolean;
			};
		};
	};
	/**
	 * The engine's conversion transport and the store's branch reader
	 * registry, whose `cancelContext` and `checkedCancel` run on an
	 * `Object.create` transport (#2151 T4b1, E10): undefined before 0.47.0.
	 */
	cancel?: {
		AssetConversionTransport: { prototype: object };
		registerFinalBranchReaders(
			storage: object,
			readers: Record<string, unknown>
		): void;
	};
	/**
	 * The engine's match of an observed commitment to its asset claim views
	 * (`chain/asset-splice-output-view.js`), by its branch, and the asset
	 * splice recovery type an asset branch's commitments run (#2151 T5b2,
	 * E15): undefined on an engine without them.
	 */
	claims?: {
		matchedAssetPayoutViews(
			storage: object,
			id: string,
			parent: unknown,
			branch?: Record<string, unknown>
		): {
			revoked?: Buffer;
			view: {
				outputMap: { toLocal?: number; toRemote?: number };
				keys: { revocationPubkey: Buffer };
				toSelfDelay: number;
			};
			holder: 'local' | 'remote';
			state: bigint;
			fundingProofs: string;
			exitProofs: string;
			splice?: Record<string, unknown>;
			update?: Record<string, unknown>;
			lineage?: Record<string, unknown>[];
			conversion?: true;
		}[];
		assetSpliceRecoveryType: string;
	};
	/**
	 * The engine's seed rules (#2151 T5b3, E12 to E14a): the record writer's
	 * asset seed digest and its verify (`storage/final-channel-type.js`),
	 * the asset update history's seed state, its seed height and a splice's
	 * prior (`storage/asset-update-history.js`), the ledger's add check
	 * (`channel/asset-splice-update-ledger.js`), and the revoke_and_ack
	 * codec a seed's revocations are (`message/channel-commitment.js`):
	 * undefined on an engine without them.
	 */
	seed?: {
		finalAssetSeedDigest(
			channelId: string,
			isInitiator: boolean,
			input: unknown
		): string;
		verifyFinalChannelTypeSeed(
			channelId: string,
			input: unknown,
			ctx: unknown
		): void;
		assetUpdateHistory(
			store: object,
			id: string
		): {
			states: Map<
				bigint,
				{
					height: string;
					digest: string;
					nextLocalId: string;
					nextPeerId: string;
				}
			>;
			seedHeight?: bigint;
		};
		spliceBoundDigest(
			seedHeight: bigint | undefined,
			state: { height: string; digest: string } | undefined
		): string | undefined;
		currentAssetSeedHeight(store: object, id: string): bigint | undefined;
		applyAssetChanges(
			changes: readonly unknown[],
			previous: unknown,
			sources: unknown[],
			candidate: unknown,
			terms: unknown,
			limits: unknown,
			block: number
		): { next: { local: bigint; peer: bigint } };
		encodeRevokeAndAckMessage(message: Record<string, unknown>): Buffer;
	};
	/**
	 * The committed state an asset splice of a converted channel names
	 * (#2151 T5b4b, E18): `assetSpliceUpdateHead`
	 * (`storage/asset-update-history.js`), which at a seed answers the
	 * seeded state at N. Undefined on an engine without it.
	 */
	head?: {
		assetSpliceUpdateHead(
			store: object,
			id: string
		): {
			nextNumber: bigint;
			committed?: { height: string; digest: string };
		};
	};
	/** The engine's splice_init and splice_ack codec: undefined on an engine without it. */
	spliceMessages?: {
		encodeSpliceMessage(message: Record<string, unknown>): Buffer;
		encodeSpliceAckMessage(message: Record<string, unknown>): Buffer;
	};
	/** The regtest chain hash a layout names: undefined on an engine without it. */
	chainHashes?: { REGTEST_CHAIN_HASH: Buffer };
	/**
	 * A conversion's signature round, the commitment builder its views run
	 * and the store's reader of an asset opening's own branch, which reads
	 * only its argument (#2151 T3a, E5): undefined before 0.47.0.
	 */
	round?: {
		ConversionSignatureRound: { prototype: object };
		buildFinalCommitmentView(
			candidate: unknown,
			terms: unknown,
			owner: 'local' | 'remote',
			point: Buffer,
			height: bigint,
			balances: { localBalanceMsat: bigint; remoteBalanceMsat: bigint },
			htlcs: readonly unknown[],
			fundingRef?: unknown,
			as?: { channelType: string; openingRoot?: Buffer }
		): { tx: { toHex(): string; getId(): string } };
		openingAssetBranch(opening: unknown): Record<string, unknown>;
	};
	/**
	 * The engine's canonical form of a retained conversion branch, which
	 * its exits write runs (#2151 T3b, E4): undefined before 0.47.0.
	 */
	exits?: { canonicalFinalExitBranch(branch: unknown): unknown };
	/**
	 * An asset era's in-era children (#2151 T5b4a, E19 and E20): the asset
	 * splice commitment builder an in-era child's recovery view runs
	 * (`channel/final-opening-commitment.js`), the canonical asset exit
	 * branch a retained receipt is hashed over
	 * (`storage/asset-splice-exit-proofs.js`), and the store's prototype,
	 * whose `eraLive` is called on an `Object.create` of it: undefined on an
	 * engine without them.
	 */
	children?: {
		buildAssetSpliceCommitment(
			opening: unknown,
			terms: unknown,
			holder: 'local' | 'remote',
			point: Buffer,
			height: bigint,
			balances: { localBalanceMsat: bigint; remoteBalanceMsat: bigint },
			htlcs: readonly unknown[],
			funding: unknown,
			openingRoot: Buffer,
			assets: unknown,
			as?: { channelType: string; openingRoot?: Buffer }
		): { tx: { toHex(): string; getId(): string } };
		validateAssetExitBranch(branch: unknown): unknown;
		SqliteStorage: { prototype: object };
		/**
		 * The members of a secured state over the current asset era's
		 * receipts (#2151 T5b4c, E21): the state's own, and each child a
		 * splice at that height adds, which the engine's parent member of a
		 * conversion is picked from. Undefined on an engine without it.
		 */
		assetUpdateFundingMembers?(
			store: object,
			id: string,
			state: unknown
		): Record<string, unknown>[];
	};
	check: (this: { request(): unknown }, host: unknown) => void;
	refused: new (...args: never[]) => Error;
	/**
	 * A node of `generation`, 5 by default, over `auxiliaryChannels`: its
	 * features and its action log, both read as soon as it is built. With
	 * `use` (#2151 T4b4), `used` is what `use` returns when called on the
	 * node after those reads and before the node is destroyed: a call whose
	 * answer is settled by then, as a refusal before its first await is.
	 */
	node(
		auxiliaryChannels: unknown,
		generation?: 5 | 6,
		use?: (node: ConversionNode) => unknown
	): { features: Features; log: unknown[]; used?: unknown };
}
/** What a node's `use` may call (#2151 T4b4). */
export interface ConversionNode {
	startConversion(
		channelId: Buffer,
		request: { reference: Buffer }
	): Promise<unknown>;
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
		// Each newer module in its own try, as the transport is: an engine
		// without one still runs every pin of the others.
		const optional = <T>(file: string): T | undefined => {
			try {
				return load(path.join(lib, file)) as T;
			} catch {
				return undefined;
			}
		};
		const terms = optional<Internals['terms']>(
			'channel/asset-conversion-terms.js'
		);
		const reserves = optional<Internals['reserves']>(
			'channel/final-commitment-reserve.js'
		);
		const carrier = optional<Internals['carrier']>(
			'channel/auxiliary-funding.js'
		);
		const splice = optional<Internals['splice']>(
			'channel/final-splice-candidate.js'
		);
		const fundingScript = optional<Internals['fundingScript']>(
			'script/funding-taproot.js'
		);
		const fees = optional<Internals['fees']>('interactive-tx/validation.js');
		const layout = optional<Internals['layout']>(
			'channel/asset-conversion-layout.js'
		);
		const spliceMessages =
			optional<Internals['spliceMessages']>('message/splice.js');
		const chainHashes = optional<Internals['chainHashes']>('chain/hashes.js');
		const signatureRound = optional<{
			ConversionSignatureRound?: { prototype: object };
		}>('channel/asset-conversion-signature-round.js');
		const commitment = optional<{
			buildFinalCommitmentView?: NonNullable<
				Internals['round']
			>['buildFinalCommitmentView'];
			buildAssetSpliceCommitment?: NonNullable<
				Internals['children']
			>['buildAssetSpliceCommitment'];
		}>('channel/final-opening-commitment.js');
		// Each in its own try, as above (#2151 T5b4a, E19 and E20).
		const exitProofs = optional<{
			validateAssetExitBranch?: NonNullable<
				Internals['children']
			>['validateAssetExitBranch'];
			assetUpdateFundingMembers?: NonNullable<
				Internals['children']
			>['assetUpdateFundingMembers'];
		}>('storage/asset-splice-exit-proofs.js');
		const exits = optional<Internals['exits']>(
			'storage/final-conversion-exits.js'
		);
		const funding = optional<Internals['funding']>(
			'interactive-tx/funding-witness.js'
		);
		const coordinator = optional<{
			ConversionLockCoordinator?: NonNullable<
				Internals['lock']
			>['ConversionLockCoordinator'];
		}>('channel/asset-conversion-lock.js');
		const spliceLock = optional<{
			AssetSpliceLock?: NonNullable<Internals['lock']>['AssetSpliceLock'];
		}>('channel/asset-splice-lock.js');
		const startTexts = (
			conversion as { ASSET_CONVERSION_START_TEXTS?: Record<string, string> }
		).ASSET_CONVERSION_START_TEXTS;
		const transportModule = optional<{
			AssetConversionTransport?: NonNullable<
				Internals['cancel']
			>['AssetConversionTransport'];
		}>('channel/asset-conversion-transport.js');
		// Each in its own try, as above (#2151 T5b2, E15).
		const views = optional<{
			matchedAssetPayoutViews?: NonNullable<
				Internals['claims']
			>['matchedAssetPayoutViews'];
		}>('chain/asset-splice-output-view.js');
		const assetOpening = optional<{ ASSET_SPLICE_RECOVERY_TYPE_HEX?: string }>(
			'features/asset-opening.js'
		);
		// Each in its own try, as above (#2151 T5b3, E12 to E14a).
		const channelType = optional<
			Pick<
				NonNullable<Internals['seed']>,
				'finalAssetSeedDigest' | 'verifyFinalChannelTypeSeed'
			>
		>('storage/final-channel-type.js');
		const history = optional<
			Pick<
				NonNullable<Internals['seed']>,
				'assetUpdateHistory' | 'spliceBoundDigest' | 'currentAssetSeedHeight'
			>
		>('storage/asset-update-history.js');
		const spliceHead = optional<NonNullable<Internals['head']>>(
			'storage/asset-update-history.js'
		);
		const ledger = optional<
			Pick<NonNullable<Internals['seed']>, 'applyAssetChanges'>
		>('channel/asset-splice-update-ledger.js');
		const commitmentMessages = optional<
			Pick<NonNullable<Internals['seed']>, 'encodeRevokeAndAckMessage'>
		>('message/channel-commitment.js');
		const branchReaders = optional<{
			registerFinalBranchReaders?: NonNullable<
				Internals['cancel']
			>['registerFinalBranchReaders'];
		}>('storage/final-branch-readers.js');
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
			terms:
				typeof terms?.assetConversionTermsFailure === 'function'
					? terms
					: undefined,
			reserves:
				typeof reserves?.validateFinalSpliceReserves === 'function'
					? reserves
					: undefined,
			carrier:
				typeof carrier?.auxiliaryCarrierError === 'function'
					? carrier
					: undefined,
			startTexts,
			splice:
				typeof splice?.buildFinalSpliceCandidate === 'function'
					? splice
					: undefined,
			fundingScript:
				typeof fundingScript?.createTaprootFundingScript === 'function'
					? fundingScript
					: undefined,
			fees: typeof fees?.checkFeeSufficiency === 'function' ? fees : undefined,
			layout:
				typeof layout?.verifyConversionCandidate === 'function'
					? layout
					: undefined,
			spliceMessages:
				typeof spliceMessages?.encodeSpliceAckMessage === 'function'
					? spliceMessages
					: undefined,
			chainHashes: Buffer.isBuffer(chainHashes?.REGTEST_CHAIN_HASH)
				? chainHashes
				: undefined,
			round:
				signatureRound?.ConversionSignatureRound &&
				commitment?.buildFinalCommitmentView &&
				typeof SqliteStorage.prototype.openingAssetBranch === 'function'
					? {
							ConversionSignatureRound: signatureRound.ConversionSignatureRound,
							buildFinalCommitmentView: commitment.buildFinalCommitmentView,
							openingAssetBranch: (opening: unknown) =>
								SqliteStorage.prototype.openingAssetBranch.call(
									undefined,
									opening
								)
						}
					: undefined,
			exits:
				typeof exits?.canonicalFinalExitBranch === 'function'
					? exits
					: undefined,
			children:
				typeof commitment?.buildAssetSpliceCommitment === 'function' &&
				typeof exitProofs?.validateAssetExitBranch === 'function' &&
				typeof (SqliteStorage.prototype as { eraLive?: unknown }).eraLive ===
					'function'
					? {
							buildAssetSpliceCommitment: commitment.buildAssetSpliceCommitment,
							validateAssetExitBranch: exitProofs.validateAssetExitBranch,
							SqliteStorage,
							...(typeof exitProofs.assetUpdateFundingMembers ===
								'function' && {
								assetUpdateFundingMembers: exitProofs.assetUpdateFundingMembers
							})
						}
					: undefined,
			funding:
				typeof funding?.validateFundingWitness === 'function'
					? funding
					: undefined,
			lock:
				typeof coordinator?.ConversionLockCoordinator === 'function' &&
				typeof spliceLock?.AssetSpliceLock === 'function'
					? {
							ConversionLockCoordinator: coordinator.ConversionLockCoordinator,
							AssetSpliceLock: spliceLock.AssetSpliceLock
						}
					: undefined,
			claims:
				typeof views?.matchedAssetPayoutViews === 'function' &&
				typeof assetOpening?.ASSET_SPLICE_RECOVERY_TYPE_HEX === 'string'
					? {
							matchedAssetPayoutViews: views.matchedAssetPayoutViews,
							assetSpliceRecoveryType:
								assetOpening.ASSET_SPLICE_RECOVERY_TYPE_HEX
						}
					: undefined,
			seed:
				typeof channelType?.finalAssetSeedDigest === 'function' &&
				typeof channelType.verifyFinalChannelTypeSeed === 'function' &&
				typeof history?.assetUpdateHistory === 'function' &&
				typeof history.spliceBoundDigest === 'function' &&
				typeof history.currentAssetSeedHeight === 'function' &&
				typeof ledger?.applyAssetChanges === 'function' &&
				typeof commitmentMessages?.encodeRevokeAndAckMessage === 'function'
					? {
							finalAssetSeedDigest: channelType.finalAssetSeedDigest,
							verifyFinalChannelTypeSeed:
								channelType.verifyFinalChannelTypeSeed,
							assetUpdateHistory: history.assetUpdateHistory,
							spliceBoundDigest: history.spliceBoundDigest,
							currentAssetSeedHeight: history.currentAssetSeedHeight,
							applyAssetChanges: ledger.applyAssetChanges,
							encodeRevokeAndAckMessage:
								commitmentMessages.encodeRevokeAndAckMessage
						}
					: undefined,
			head:
				typeof spliceHead?.assetSpliceUpdateHead === 'function'
					? spliceHead
					: undefined,
			cancel:
				typeof transportModule?.AssetConversionTransport === 'function' &&
				typeof branchReaders?.registerFinalBranchReaders === 'function'
					? {
							AssetConversionTransport:
								transportModule.AssetConversionTransport,
							registerFinalBranchReaders:
								branchReaders.registerFinalBranchReaders
						}
					: undefined,
			check,
			refused: batch.AssetUpdateRefused,
			node: (
				auxiliaryChannels,
				generation = 5,
				use
			): { features: Features; log: unknown[]; used?: unknown } => {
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
						// A copy: what `use` makes the node log is not captured.
						const log = [...((node.getActionLog?.() ?? []) as unknown[])];
						const used = use?.(node);
						node.destroy?.();
						return { features, log, ...(use && { used }) };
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
