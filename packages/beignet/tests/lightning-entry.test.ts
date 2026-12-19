import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import { lightning, TapError } from 'ts-tap';
import * as native from 'beignet/lightning';
import * as entry from '../src/lightning';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { REQUIRED_SURFACES } from '../src/lightning-engine';
import {
	codeOf,
	conversionRevert,
	conversionRevertRow,
	conversionWallet,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	innards,
	KEY,
	rejection,
	tick,
	ENGINE_API,
	engineStatesItsOwnContract,
	withAssetEngine,
	type FakeBackend,
	type FakeNode,
	type FakePeer
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const fetchProvenance = async (): Promise<never> => {
	throw new Error('no proof server in this test');
};
const connected = (): FakePeer[] => [
	{ pubkey: PEER, remoteInit: {}, records: lightning.nativeAssetFeatures() }
];

describe('@ts-tap/beignet/lightning on an engine without asset channels', () => {
	it('exports the host, the store, the detection and the error codes', () => {
		expect(Object.keys(entry).sort()).to.deep.equal([
			'ASSET_FORWARD_MIN_CLTV_DELTA',
			'ASSET_HINT_DEFAULT_TERMS',
			'ASSET_OPEN_ENDED_REASONS',
			'ASSET_PAYMENT_REFUSALS',
			'BeignetLightningErrorCode',
			'MAX_ASSET_PAYMENT_PARTS',
			'NOMINAL_ASSET_RATE',
			'PRIMARY_QUOTE_MAX_LIFETIME_SECONDS',
			'assetLightningBackup',
			'assetLightningSupport',
			'createAssetLightningHost',
			'isNominalAssetRate',
			'isSpliceParentObservationPending',
			'lightningStore',
			'primaryNodePrice',
			'requireAssetLightningSupport',
			'restoreAssetLightningBackup',
			'userNodeAcceptIncoming'
		]);
		expect(
			entry.isSpliceParentObservationPending(
				new TapError(entry.BeignetLightningErrorCode.SpliceParentObservation),
				{}
			)
		).to.equal(false);
	});

	it('counts an engine that states no contract as one without asset channels', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		const support = entry.assetLightningSupport();
		expect(support.supported).to.equal(false);
		expect(support.apiVersion).to.equal(undefined);
		expect(support.missing).to.include('channel.AUXILIARY_CHANNELS_API');
	});

	it('says what the engine lacks, without throwing', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		const support = entry.assetLightningSupport();
		expect(support.supported).to.equal(false);
		expect(support.engineVersion).to.match(/^\d+\.\d+\.\d+/);
		expect(support.missing).to.include('LightningNode.openAuxiliaryChannel');
		expect(support.missing).to.include('script.createTaprootFundingScript');
	});

	it('refuses to make a host, with a code a caller can read', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		expect(codeOf(() => entry.requireAssetLightningSupport())).to.equal(
			'ERR_BEIGNET_LN_UNSUPPORTED'
		);
		expect(
			codeOf(() =>
				entry.createAssetLightningHost({
					store: entry.lightningStore(fakeBackend()),
					hrp: 'taprt'
				})
			)
		).to.equal('ERR_BEIGNET_LN_UNSUPPORTED');
	});

	it('names the nominal rate of a wallet that sets no price', () => {
		expect(entry.NOMINAL_ASSET_RATE).to.deep.equal({
			coefficient: 100_000_000n,
			scale: 0
		});
		expect(
			entry.isNominalAssetRate({ coefficient: 1_000_000_000n, scale: 1 })
		).to.equal(true);
		expect(entry.isNominalAssetRate({ coefficient: 5n, scale: 0 })).to.equal(
			false
		);
	});

	it("names lnd's default terms, which an asset invoice's hint names while the wallet holds none of its peer's, and keeps them from being changed", () => {
		expect(entry.ASSET_HINT_DEFAULT_TERMS).to.deep.equal({
			feeBaseMsat: 1000,
			feeProportionalMillionths: 1,
			cltvExpiryDelta: 80
		});
		expect(Object.isFrozen(entry.ASSET_HINT_DEFAULT_TERMS)).to.equal(true);
	});
});

describe('the asset Lightning host', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const make = (
		peers = connected(),
		// Every peer, as a wallet that opens channels on today's engine
		// answers. `null` is a wallet that gives no answer.
		allowLegacyHtlcSignatures:
			((peer: string) => boolean) | null = (): boolean => true
	): {
		backend: FakeBackend;
		fees: { maxFeeSatoshis: bigint };
		host: entry.AssetLightningHost<{ maxFeeSatoshis: bigint }>;
		node: FakeNode;
	} => {
		const backend = fakeBackend();
		const fees = { maxFeeSatoshis: 10_000n };
		const host = entry.createAssetLightningHost({
			store: entry.lightningStore(backend, 'tap/ln/'),
			hrp: 'taprt',
			fixedOutputFees: fees,
			...(allowLegacyHtlcSignatures ? { allowLegacyHtlcSignatures } : {})
		});
		const node = fakeNode(peers);
		// The engine asks the configuration it was attached with.
		node.hooks = host.attachment.auxiliaryChannels;
		return { backend, fees, host, node };
	};

	it('finds an engine that has every piece supported', () => {
		expect(entry.assetLightningSupport()).to.deep.include({
			supported: true,
			missing: []
		});
	});

	it('checks the named splice surface when attaching a wallet splice policy', function () {
		const options = {
			store: entry.lightningStore(fakeBackend()),
			hrp: 'taprt',
			dualFunding: {
				contribution: () => 50_000n,
				selectContribution: async () => ({ assets: [], maximumFeeSats: 700n }),
				selectSplice: async (): Promise<never> => {
					throw Error('No fixture spend');
				}
			}
		};
		const stated = (
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (engineStatesItsOwnContract()) {
			if (!stated?.surfaces.includes('assetSplice:v1'))
				expect(() => entry.createAssetLightningHost(options)).to.throw();
			else
				expect(
					entry.createAssetLightningHost(options).attachment.auxiliaryChannels
						.dualFunding
				).to.have.property('signAssetUpdateViews');
			return;
		}
		const required = ['dualFunding:v1', 'assetSplice:v1'];
		const original = [...ENGINE_API.surfaces];
		try {
			ENGINE_API.surfaces.splice(
				0,
				ENGINE_API.surfaces.length,
				...original.filter((s) => !required.includes(s)),
				'dualFunding:v1'
			);
			expect(() => entry.createAssetLightningHost(options)).to.throw(
				'assetSplice:v1'
			);
			ENGINE_API.surfaces.push('assetSplice:v1');
			expect(
				entry.createAssetLightningHost(options).attachment.auxiliaryChannels
					.dualFunding
			).to.have.property('signSpliceExitHtlcs');
		} finally {
			ENGINE_API.surfaces.splice(0, ENGINE_API.surfaces.length, ...original);
		}
	});

	it('hands the engine retireHtlcPayout beside recoverHtlc when the wallet enrolls in splice recovery, and neither without', function (this: Mocha.Context): void {
		const stated = (
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (
			!engineStatesItsOwnContract() ||
			!stated?.surfaces.includes('assetSpliceRecovery:v1')
		)
			this.skip();
		const hook = (
			assetSpliceRecovery: boolean
		): ReturnType<
			typeof entry.createAssetLightningHost
		>['attachment']['auxiliaryChannels']['dualFunding'] =>
			entry.createAssetLightningHost({
				store: entry.lightningStore(fakeBackend()),
				hrp: 'taprt',
				dualFunding: {
					contribution: (): bigint => 50_000n,
					selectContribution: async (): Promise<{
						assets: [];
						maximumFeeSats: bigint;
					}> => ({ assets: [], maximumFeeSats: 700n }),
					selectSplice: async (): Promise<never> => {
						throw Error('No fixture spend');
					},
					...(assetSpliceRecovery && { assetSpliceRecovery })
				}
			}).attachment.auxiliaryChannels.dualFunding;
		const enrolled = hook(true);
		expect(enrolled?.recoverHtlc).to.be.a('function');
		expect(enrolled?.retireHtlcPayout).to.be.a('function');
		const plain = hook(false);
		expect(plain).to.have.property('signAssetUpdateViews');
		expect(plain).not.to.have.property('recoverHtlc');
		expect(plain).not.to.have.property('retireHtlcPayout');
	});

	/** The engine's own statement of its surfaces, when it makes one. */
	const statedSurfaces = (): readonly string[] | undefined =>
		engineStatesItsOwnContract()
			? (
					native.channel as {
						AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
					}
				).AUXILIARY_CHANNELS_API?.surfaces
			: undefined;
	/** A host with a splice policy and `extra`, its dual funding member as handed to the engine. */
	const spliceHost = (
		extra: Record<string, unknown>,
		store = entry.lightningStore(fakeBackend()),
		onError?: (error: unknown) => void
	): entry.AssetLightningHost<unknown> =>
		entry.createAssetLightningHost({
			store,
			hrp: 'taprt',
			onError,
			dualFunding: {
				contribution: (): bigint => 50_000n,
				selectContribution: async (): Promise<{
					assets: [];
					maximumFeeSats: bigint;
				}> => ({ assets: [], maximumFeeSats: 700n }),
				selectSplice: async (): Promise<never> => {
					throw Error('No fixture spend');
				},
				...extra
			}
		});
	const memberKeys = (host: entry.AssetLightningHost<unknown>): string[] =>
		Object.keys(host.attachment.auxiliaryChannels.dualFunding ?? {}).sort();
	/** The dual funding members at f01e5ae, without and with splice recovery. */
	const SPLICE_MEMBERS = [
		'abandon',
		'abandonSplice',
		'confirmFunding',
		'confirmSpliceFunding',
		'contribution',
		'describe',
		'describeSplice',
		'prepare',
		'prepareSplice',
		'propose',
		'proposeSplice',
		'recoverOutput',
		'retainAssetUpdatePeerViews',
		'retainAssetUpdateViews',
		'retainSpliceExits',
		'retractFunding',
		'retractSpliceFunding',
		'signAssetUpdateHtlcs',
		'signAssetUpdateViews',
		'signExits',
		'signFunding',
		'signSpliceExitHtlcs',
		'signSpliceExits',
		'signSpliceFunding',
		'spliceContribution',
		'verifyAssetUpdateViews',
		'verifyExits',
		'verifySpliceExits',
		'verifySpliceFunding',
		'version'
	];
	const RECOVERY_MEMBERS = [
		...SPLICE_MEMBERS,
		'assetSpliceRecoveryVersion',
		'outputRecoveryReceipt',
		'recoverHtlc',
		'restoreOutputReceipt',
		'retireHtlcPayout'
	].sort();
	const T8 =
		'ERR_BEIGNET_LN_UNSUPPORTED: Routed asset payments on the private splice profile require assetSpliceRecovery and the assetSplicePayments:v1 engine surface';

	it('N1: hands the engine the members of f01e5ae when the wallet does not opt in to routed asset payments, with splice recovery or without', function (this: Mocha.Context): void {
		const stated = statedSurfaces();
		if (!stated?.includes('assetSpliceRecovery:v1')) this.skip();
		for (const off of [{}, { assetSplicePayments: false }]) {
			expect(memberKeys(spliceHost(off))).to.deep.equal(SPLICE_MEMBERS);
			const enrolled = spliceHost({ ...off, assetSpliceRecovery: true });
			expect(memberKeys(enrolled)).to.deep.equal(RECOVERY_MEMBERS);
			expect(
				Object.keys(enrolled.attachment.auxiliaryChannels).sort()
			).to.deep.equal([
				'beforeAccept',
				'beforeFundingCreated',
				'dualFunding',
				'initCustomRecords',
				'onAccepted',
				'onFundingSigned',
				'onHtlcResolved',
				'provider',
				'receiveInParts',
				'resolveIncoming',
				'sendInParts',
				'valueIncomingHtlc'
			]);
		}
	});

	it("O1: with the opt-in, declares the payments version and hands the engine checkAssetUpdate beside the recovery members; it refuses until the wallet's service starts, then calls the wallet's check", function (this: Mocha.Context): void {
		if (!statedSurfaces()?.includes('assetSplicePayments:v1')) this.skip();
		const host = spliceHost({
			assetSpliceRecovery: true,
			assetSplicePayments: true
		});
		expect(memberKeys(host)).to.deep.equal(
			[
				...RECOVERY_MEMBERS,
				'assetSplicePaymentsVersion',
				'checkAssetUpdate'
			].sort()
		);
		const hook = host.attachment.auxiliaryChannels.dualFunding!;
		expect(hook.assetSplicePaymentsVersion).to.equal(1);
		const round = { channelId: 'ab'.repeat(32) } as never;
		let refused: { code?: string; message?: string } = {};
		try {
			hook.checkAssetUpdate!(round);
		} catch (error) {
			refused = error as typeof refused;
		}
		expect(refused).to.include({
			code: 'ERR_BEIGNET_LN_NOT_READY',
			message:
				'ERR_BEIGNET_LN_NOT_READY: asset channels have not started on this wallet'
		});
		host.attachment.bind(fakeNode());
		const service = host.start(fakeWallet(), { fetchProvenance });
		const calls: [unknown, unknown][] = [];
		const check = DualFundingWallet.prototype.checkAssetUpdate;
		DualFundingWallet.prototype.checkAssetUpdate = function (
			this: DualFundingWallet,
			given
		): void {
			calls.push([this, given]);
		};
		try {
			expect(hook.checkAssetUpdate!(round)).to.equal(undefined);
		} finally {
			DualFundingWallet.prototype.checkAssetUpdate = check;
			service.close();
		}
		expect(calls).to.have.length(1);
		expect(calls[0][0]).to.be.instanceOf(DualFundingWallet);
		expect(calls[0][1]).to.equal(round);
	});

	it('O2: refuses the opt-in without splice recovery or on an engine that names no assetSplicePayments:v1, and an option that is not a boolean', function (this: Mocha.Context): void {
		const stated = statedSurfaces();
		if (!stated) this.skip();
		const refusal = (extra: Record<string, unknown>): string | undefined => {
			try {
				spliceHost(extra);
			} catch (error) {
				return `${(error as { code?: string }).code} ${(error as Error).message}`;
			}
			return undefined;
		};
		const on = { assetSpliceRecovery: true, assetSplicePayments: true };
		if (!stated!.includes('dualFunding:v1')) {
			// Beignet 0.45.1: every splice policy is refused first, as today.
			expect(refusal(on)).to.equal(
				'ERR_BEIGNET_LN_UNSUPPORTED ERR_BEIGNET_LN_UNSUPPORTED: Dual funding requires the dualFunding:v1 engine surface on regtest'
			);
			return;
		}
		expect(refusal({ assetSplicePayments: true })).to.equal(
			'ERR_BEIGNET_LN_UNSUPPORTED ' + T8
		);
		expect(refusal(on)).to.equal(
			stated!.includes('assetSplicePayments:v1')
				? undefined
				: 'ERR_BEIGNET_LN_UNSUPPORTED ' + T8
		);
		for (const assetSplicePayments of ['yes', 1, null])
			expect(
				refusal({ assetSpliceRecovery: true, assetSplicePayments })
			).to.equal(
				'ERR_BEIGNET_LN_INVALID ERR_BEIGNET_LN_INVALID: dualFunding.assetSplicePayments must be a boolean'
			);
	});

	/**
	 * The engine's conversion members (`HOST_MEMBERS` of its
	 * asset-conversion-transport.ts at 0.47.0). It converts only for a host
	 * with all fifteen. Each joined the hook in the PR that implemented it,
	 * and with the fifteenth, `revertConversionFunding`, the hook hands them
	 * all with the opt-in (#2151 T4b4).
	 */
	const CONVERSION_MEMBERS = [
		'conversionTerms',
		'verifyConversionTerms',
		'abandonConversion',
		'proposeConversion',
		'describeConversion',
		'prepareConversion',
		'signConversionExits',
		'verifyConversionExits',
		'retainConversionExits',
		'signConversionFunding',
		'verifyConversionFunding',
		'confirmConversionFunding',
		'retractConversionFunding',
		'revertConversionFunding',
		'signConversionCancel'
	];
	const CONVERSION_KEYS = [
		'abandonConversion',
		'assetConversionVersion',
		'confirmConversionFunding',
		'conversionFeerateMarginPerKw',
		'conversionTerms',
		'describeConversion',
		'prepareConversion',
		'proposeConversion',
		'retainConversionExits',
		'retractConversionFunding',
		'revertConversionFunding',
		'signConversionCancel',
		'signConversionExits',
		'signConversionFunding',
		'verifyConversionExits',
		'verifyConversionFunding',
		'verifyConversionTerms'
	];
	const PAYMENTS_KEYS = ['assetSplicePaymentsVersion', 'checkAssetUpdate'];
	const V1 =
		'ERR_BEIGNET_LN_INVALID ERR_BEIGNET_LN_INVALID: dualFunding.assetConversion must be an object or false';
	const V2 =
		'ERR_BEIGNET_LN_INVALID ERR_BEIGNET_LN_INVALID: dualFunding.assetConversion.feerateMarginPerKw must be an integer from 0 to 100000';
	const V3 =
		'ERR_BEIGNET_LN_UNSUPPORTED ERR_BEIGNET_LN_UNSUPPORTED: Asset conversion requires assetSpliceRecovery and the assetConversion:v1 engine surface';
	const NO_DUAL =
		'ERR_BEIGNET_LN_UNSUPPORTED ERR_BEIGNET_LN_UNSUPPORTED: Dual funding requires the dualFunding:v1 engine surface on regtest';
	/** The code and text `spliceHost(extra)` is refused with, or undefined. */
	const refusalOf = (extra: Record<string, unknown>): string | undefined => {
		try {
			spliceHost(extra);
		} catch (error) {
			return `${(error as { code?: string }).code} ${(error as Error).message}`;
		}
		return undefined;
	};
	/** A conversion's context as the engine hands it, before any start too. */
	const CONVERSION_ATTEMPT = Buffer.alloc(32, 0xa1);
	const conversionContext = (
		attempt = CONVERSION_ATTEMPT
	): {
		channelId: string;
		peer: string;
		attempt: Buffer;
		isInitiator: boolean;
		isOpener: boolean;
		parent: {
			txid: string;
			outputIndex: number;
			stateNumber: string;
			type: 'plain' | 'asset';
			channelType: string;
		};
		direction: 'to-plain' | 'to-asset';
	} => ({
		channelId: 'cd'.repeat(32),
		peer: PEER,
		attempt,
		isInitiator: false,
		isOpener: true,
		parent: {
			txid: 'ef'.repeat(32),
			outputIndex: 0,
			stateNumber: '3',
			type: 'plain',
			channelType: '00'
		},
		direction: 'to-asset'
	});
	/**
	 * The lock's context of `conversionContext`'s attempt at a block (#2151
	 * T4a2), its lock in `mode`: before the adoption, adopted, or reconciled.
	 */
	const fundingConfirmation = (
		mode: 'verify' | 'adopt' | 'reconcile',
		attempt = CONVERSION_ATTEMPT
	): Parameters<DualConversionHost['verifyConversionFunding']>[0] => {
		const identity = {
			channelId: 'cd'.repeat(32),
			finalDigest: 'ab'.repeat(32),
			fundingTxid: 'ac'.repeat(32),
			fundingOutputIndex: 0
		};
		return {
			...identity,
			blockHash: 'ad'.repeat(32),
			blockHeight: 120,
			peer: PEER,
			attempt,
			direction: 'to-asset',
			currentLock: () => ({
				...identity,
				...(mode !== 'verify' && {
					localBlockHash: 'ad'.repeat(32),
					peerFundingTxid: identity.fundingTxid
				}),
				adopted: mode !== 'verify',
				needsReconciliation: mode === 'reconcile'
			})
		};
	};
	/**
	 * The cancel's context of `conversionContext`'s attempt (#2151 T4b1):
	 * a one-input candidate, its input this side's, at a 1 sat/vB target.
	 */
	const cancelContext = (
		attempt = CONVERSION_ATTEMPT
	): Parameters<DualConversionHost['signConversionCancel']>[0] => {
		const unsigned = new Transaction();
		unsigned.version = 2;
		unsigned.addInput(Buffer.alloc(32, 0x41), 0, 0xfffffffd);
		unsigned.addOutput(
			Buffer.concat([Buffer.of(0x51, 32), KEY.subarray(1)]),
			10_000
		);
		return {
			channelId: 'cd'.repeat(32),
			peer: PEER,
			attempt,
			direction: 'to-asset',
			finalDigest: 'ab'.repeat(32),
			candidateTxid: unsigned.getId(),
			unsigned,
			inputs: [
				{
					inputIndex: 0,
					txid: '41'.repeat(32),
					vout: 0,
					script: Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 0x42)]),
					value: 11_000n
				}
			],
			candidateFeeSats: 1_000n,
			feeratePerKw: 250,
			cause: 'timeout'
		};
	};
	/** The terms context of `conversionContext`: the parent's facts beside it. */
	const termsContext = (
		attempt = CONVERSION_ATTEMPT
	): ReturnType<typeof conversionContext> & {
		facts: {
			targetType: string;
			dustLimitSats: { opener: string; acceptor: string };
			maxAcceptedHtlcs: { opener: number; acceptor: number };
			commitmentFeeratePerKw: number;
			parentValueSats: string;
			balanceMsat: { opener: string; acceptor: string };
		};
	} => ({
		...conversionContext(attempt),
		facts: {
			targetType: '00',
			dustLimitSats: { opener: '354', acceptor: '354' },
			maxAcceptedHtlcs: { opener: 483, acceptor: 483 },
			commitmentFeeratePerKw: 253,
			parentValueSats: '1000000',
			balanceMsat: { opener: '600000000', acceptor: '400000000' }
		}
	});
	/** Terms that name a quote no book holds, with their own digest. */
	const unquotedTerms = (): { terms: never; digest: Buffer } => {
		const terms = { agreement: { reference: '31'.repeat(32) } };
		return {
			terms: terms as never,
			digest: createHash('sha256')
				.update('beignet/asset-conversion/terms/v1\0')
				.update(JSON.stringify(terms))
				.digest()
		};
	};
	/** The rows under `dual-conversion/`, by their key in the backend. */
	const conversionRows = (backend: FakeBackend): Record<string, string> =>
		Object.fromEntries(
			[...backend.rows].filter(([key]) =>
				key.startsWith('tap/ln/dual-conversion/')
			)
		);
	/**
	 * A wallet that lists each release of a conversion's tag it is asked
	 * for, and wakes `next()` once one has released the assets.
	 */
	const releasing = (): {
		wallet: entry.AssetLightningWallet;
		calls: string[];
		next(): Promise<void>;
	} => {
		const wallet = fakeWallet();
		const calls: string[] = [];
		let wake: (() => void) | undefined;
		(
			wallet.anchor as { releaseFunding?(tag: string): Promise<void> }
		).releaseFunding = async (tag): Promise<void> => {
			if (tag.startsWith('dual-conversion/')) calls.push('funding ' + tag);
		};
		const assets = wallet.stores.assets;
		const release = assets.releaseAssets!.bind(assets);
		assets.releaseAssets = async (tag): Promise<void> => {
			if (tag.startsWith('dual-conversion/')) calls.push('assets ' + tag);
			await release(tag);
			if (tag.startsWith('dual-conversion/')) wake?.();
		};
		return {
			wallet,
			calls,
			next: (): Promise<void> =>
				new Promise<void>((resolve) => (wake = resolve))
		};
	};

	it('N2: without the conversion opt-in, or with it false, hands the engine the members it hands today, and reads and writes nothing under dual-conversion/', async function (this: Mocha.Context): Promise<void> {
		const stated = statedSurfaces();
		if (!stated?.includes('assetSpliceRecovery:v1')) this.skip();
		const payments = stated!.includes('assetSplicePayments:v1');
		for (const off of [
			{},
			{ assetConversion: undefined },
			{ assetConversion: false }
		]) {
			expect(memberKeys(spliceHost(off))).to.deep.equal(SPLICE_MEMBERS);
			expect(
				memberKeys(spliceHost({ ...off, assetSpliceRecovery: true }))
			).to.deep.equal(RECOVERY_MEMBERS);
			if (payments)
				expect(
					memberKeys(
						spliceHost({
							...off,
							assetSpliceRecovery: true,
							assetSplicePayments: true
						})
					)
				).to.deep.equal([...RECOVERY_MEMBERS, ...PAYMENTS_KEYS].sort());
			// A marker an opted-in host left stays where it is.
			const backend = fakeBackend();
			const store = entry.lightningStore(backend, 'tap/ln/');
			store.transaction((tx) =>
				tx.put('dual-conversion/v1/release/' + 'a1'.repeat(32), '{"version":1}')
			);
			const before = conversionRows(backend);
			const host = spliceHost({ ...off, assetSpliceRecovery: true }, store);
			host.attachment.bind(fakeNode());
			const r = releasing();
			const service = host.start(r.wallet, { fetchProvenance });
			await tick();
			await tick();
			service.close();
			await tick();
			expect(r.calls).to.deep.equal([]);
			expect(conversionRows(backend)).to.deep.equal(before);
		}
	});

	it('C1: with the conversion opt-in, declares the version and the margin, answers abandonConversion from the store before a start, and makes its releases at the start', async function (this: Mocha.Context): Promise<void> {
		if (!statedSurfaces()?.includes('assetConversion:v1')) this.skip();
		const id = CONVERSION_ATTEMPT.toString('hex');
		const record = 'tap/ln/dual-conversion/v1/attempt/' + id;
		const marker = 'tap/ln/dual-conversion/v1/release/' + id;
		for (const [asked, margin] of [
			[{}, 250],
			[{ feerateMarginPerKw: 1000 }, 1000]
		] as const)
			for (const payments of [false, true]) {
				const backend = fakeBackend();
				const store = entry.lightningStore(backend, 'tap/ln/');
				const assetConversion: { feerateMarginPerKw?: number } = { ...asked };
				const said: unknown[] = [];
				const host = spliceHost(
					{
						assetSpliceRecovery: true,
						...(payments && { assetSplicePayments: true }),
						assetConversion
					},
					store,
					(error) => said.push(error)
				);
				expect(memberKeys(host)).to.deep.equal(
					[
						...RECOVERY_MEMBERS,
						...CONVERSION_KEYS,
						...(payments ? PAYMENTS_KEYS : [])
					].sort()
				);
				const hook = host.attachment.auxiliaryChannels.dualFunding!;
				expect(hook.assetConversionVersion).to.equal(1);
				expect(hook.conversionFeerateMarginPerKw).to.equal(margin);
				// Read once, at creation.
				assetConversion.feerateMarginPerKw = 7;
				expect(hook.conversionFeerateMarginPerKw).to.equal(margin);
				expect(
					memberKeys(host).filter((key) => /onversion/.test(key))
				).to.deep.equal(CONVERSION_KEYS);

				// Before the node is bound and the service started.
				await hook.abandonConversion!(conversionContext(), 'before the start');
				expect(Object.keys(conversionRows(backend)).sort()).to.deep.equal([
					record,
					marker
				]);
				expect(JSON.parse(conversionRows(backend)[record])).to.deep.equal({
					version: 1,
					attempt: id,
					channelId: 'cd'.repeat(32),
					peer: PEER,
					isInitiator: false,
					isOpener: true,
					direction: 'to-asset',
					parent: conversionContext().parent,
					state: 'abandoned',
					reason: 'before the start'
				});
				expect(conversionRows(backend)[marker]).to.equal('{"version":1}');
				// The terms members reach the host, and decline before a start:
				// nothing is linked to a wallet yet.
				const { attempt: _attempt, ...start } = termsContext();
				const reference = { reference: Buffer.alloc(32, 0x31) };
				const unquoted = unquotedTerms();
				expect(
					await rejection(hook.conversionTerms!(start, reference))
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				expect(
					await hook.verifyConversionTerms!(
						termsContext(Buffer.alloc(32, 0xc3)),
						unquoted.terms,
						unquoted.digest
					)
				).to.equal(false);
				expect(
					said.map((e) => [
						(e as TapError).code,
						((e as TapError).cause as TapError | undefined)?.code
					])
				).to.deep.equal([
					['ERR_BEIGNET_LN_CONVERSION_REFUSED', 'ERR_BEIGNET_LN_NOT_READY']
				]);
				// The proposal and the layout members reach the host too, and
				// decline NotReady, unsaid, before a start.
				expect(
					await rejection(
						hook.proposeConversion!(conversionContext(), unquoted.terms)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				const proposals = [Buffer.from('{}'), Buffer.from('{}')] as const;
				expect(
					await rejection(
						hook.describeConversion!(
							conversionContext(),
							proposals,
							{} as never
						)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				expect(
					await rejection(
						hook.prepareConversion!(
							conversionContext(),
							proposals,
							{} as never,
							Buffer.alloc(32)
						)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				// And the exit members (#2151 T3a).
				expect(
					await rejection(
						hook.signConversionExits!(conversionContext(), {} as never)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				expect(
					await rejection(
						hook.verifyConversionExits!(
							conversionContext(),
							{} as never,
							proposals
						)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				// And retain (#2151 T3b).
				expect(
					await rejection(
						hook.retainConversionExits!(
							conversionContext(),
							{} as never,
							{} as never
						)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				// And the funding signature (#2151 T4a1).
				expect(
					await rejection(
						hook.signConversionFunding!(
							conversionContext(),
							Buffer.alloc(32),
							{} as never,
							[],
							{ scripts: [], values: [] }
						)
					)
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				// And the lock members (#2151 T4a2), retract too: its mark needs
				// the wallet's lock and stores.
				for (const [member, mode] of [
					['verifyConversionFunding', 'verify'],
					['confirmConversionFunding', 'adopt'],
					['retractConversionFunding', 'reconcile']
				] as const)
					expect(
						await rejection(hook[member]!(fundingConfirmation(mode))),
						member
					).to.equal('ERR_BEIGNET_LN_NOT_READY');
				// And the cancel (#2151 T4b1): no stored answer, so NotReady.
				expect(
					await rejection(hook.signConversionCancel!(cancelContext()))
				).to.equal('ERR_BEIGNET_LN_NOT_READY');
				expect(said).to.have.length(1);

				host.attachment.bind(fakeNode());
				const r = releasing();
				const releasedAtStart = r.next();
				const service = host.start(r.wallet, { fetchProvenance });
				// start() does not wait for the pass; the wallet says when it ran.
				await Promise.race([
					releasedAtStart,
					new Promise((resolve) => setTimeout(resolve, 2000))
				]);
				await tick();
				expect(r.calls).to.deep.equal([
					'funding dual-conversion/' + id,
					'assets dual-conversion/' + id
				]);
				expect(Object.keys(conversionRows(backend))).to.deep.equal([record]);
				// Started, they reach the book: no quote of the peer is named.
				const noQuote =
					'Asset conversion names no conversion quote of this peer';
				expect(
					await rejection(hook.conversionTerms!(start, reference))
				).to.equal('ERR_BEIGNET_LN_CONVERSION_REFUSED');
				expect(
					await hook.verifyConversionTerms!(
						termsContext(Buffer.alloc(32, 0xc4)),
						unquoted.terms,
						unquoted.digest
					)
				).to.equal(false);
				expect((said[said.length - 1] as Error).message).to.equal(
					'ERR_BEIGNET_LN_CONVERSION_REFUSED: ' + noQuote
				);
				expect(said).to.have.length(2);
				expect(Object.keys(conversionRows(backend))).to.deep.equal([record]);
				// Started, a proposal of an attempt it never verified is refused.
				expect(
					await rejection(
						hook.proposeConversion!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							unquoted.terms
						)
					)
				).to.equal('ERR_BEIGNET_LN_CONVERSION_REFUSED');
				expect((said[said.length - 1] as Error).message).to.equal(
					'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion context differs from its record'
				);
				expect(said).to.have.length(3);
				// And so are a description and a plan of it.
				for (const call of [
					(): Promise<unknown> =>
						hook.describeConversion!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							proposals,
							{} as never
						),
					(): Promise<unknown> =>
						hook.prepareConversion!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							proposals,
							{} as never,
							Buffer.alloc(32)
						),
					// And the exits of it (#2151 T3a).
					(): Promise<unknown> =>
						hook.signConversionExits!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							{} as never
						),
					(): Promise<unknown> =>
						hook.verifyConversionExits!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							{} as never,
							proposals
						),
					// And retain (#2151 T3b).
					(): Promise<unknown> =>
						hook.retainConversionExits!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							{} as never,
							{} as never
						),
					// And the funding signature (#2151 T4a1).
					(): Promise<unknown> =>
						hook.signConversionFunding!(
							conversionContext(Buffer.alloc(32, 0xc5)),
							Buffer.alloc(32),
							{} as never,
							[],
							{ scripts: [], values: [] }
						)
				]) {
					expect(await rejection(call())).to.equal(
						'ERR_BEIGNET_LN_CONVERSION_REFUSED'
					);
					expect((said[said.length - 1] as Error).message).to.equal(
						'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion context differs from its record'
					);
				}
				// And verify and confirm of it (#2151 T4a2), by attempt id.
				for (const [member, mode] of [
					['verifyConversionFunding', 'verify'],
					['confirmConversionFunding', 'adopt']
				] as const) {
					expect(
						await rejection(
							hook[member]!(fundingConfirmation(mode, Buffer.alloc(32, 0xc5)))
						),
						member
					).to.equal('ERR_BEIGNET_LN_CONVERSION_REFUSED');
					expect((said[said.length - 1] as Error).message).to.equal(
						'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion funding confirmation differs from the attempt'
					);
				}
				// And its cancel (#2151 T4b1), by attempt id.
				expect(
					await rejection(
						hook.signConversionCancel!(cancelContext(Buffer.alloc(32, 0xc5)))
					)
				).to.equal('ERR_BEIGNET_LN_CONVERSION_REFUSED');
				expect((said[said.length - 1] as Error).message).to.equal(
					'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion cancel differs from the attempt'
				);
				expect(said).to.have.length(12);
				expect(Object.keys(conversionRows(backend))).to.deep.equal([record]);
				// Its retraction refuses nothing for an attempt it cannot find, and
				// writes the mark only (#2151 T4a2).
				await hook.retractConversionFunding!(
					fundingConfirmation('reconcile', Buffer.alloc(32, 0xc5))
				);
				const mark = 'tap/ln/dual-conversion/v1/digest/' + 'ab'.repeat(32);
				expect(Object.keys(conversionRows(backend))).to.deep.equal([
					record,
					mark
				]);
				expect(JSON.parse(conversionRows(backend)[mark])).to.deep.equal({
					version: 1,
					status: 'retracted',
					from: 'none',
					blockHash: 'ad'.repeat(32),
					blockHeight: 120,
					imports: [],
					spends: []
				});
				expect(said).to.have.length(12);

				// Closed, an abandon is answered from the store alone again.
				service.close();
				const later = Buffer.alloc(32, 0xb2);
				await hook.abandonConversion!(
					conversionContext(later),
					'after the close'
				);
				await tick();
				expect(r.calls).to.have.length(2);
				expect(conversionRows(backend)).to.have.property(
					'tap/ln/dual-conversion/v1/release/' + later.toString('hex')
				);
			}
	});

	it("C1: says a release that fails at a start to that start's onError, else to the host's, and rejects an abandon whose release fails", async function (this: Mocha.Context): Promise<void> {
		if (!statedSurfaces()?.includes('assetConversion:v1')) this.skip();
		const said: string[] = [];
		const host = spliceHost(
			{ assetSpliceRecovery: true, assetConversion: {} },
			entry.lightningStore(fakeBackend(), 'tap/ln/'),
			(error) => said.push('host: ' + (error as Error).message)
		);
		const hook = host.attachment.auxiliaryChannels.dualFunding!;
		await hook.abandonConversion!(conversionContext(), 'before the start');
		host.attachment.bind(fakeNode());
		const wallet = fakeWallet();
		(
			wallet.anchor as { releaseFunding?(tag: string): Promise<void> }
		).releaseFunding = async (tag): Promise<void> => {
			if (tag.startsWith('dual-conversion/')) throw Error('release failed');
		};
		const failed = (): string[] =>
			said.filter((line) => line.endsWith(': release failed'));
		const settle = async (count: number): Promise<void> => {
			for (let i = 0; i < 100 && failed().length < count; i++) await tick();
		};
		let service = host.start(wallet, {
			fetchProvenance,
			onError: (error) => said.push('start: ' + (error as Error).message)
		});
		await settle(1);
		expect(failed()).to.deep.equal(['start: release failed']);
		service.close();
		service = host.start(wallet, { fetchProvenance });
		await settle(2);
		expect(failed()).to.deep.equal([
			'start: release failed',
			'host: release failed'
		]);
		// Running, an abandon whose release fails rejects through the hook.
		expect(
			await rejection(
				hook.abandonConversion!(
					conversionContext(Buffer.alloc(32, 0xb2)),
					'while running'
				)
			)
		).to.equal('Error: release failed');
		expect(failed()).to.have.length(2);
		service.close();
	});

	it('C2: refuses a conversion opt-in that is not an object or false, a margin out of bounds, and one without splice recovery or on an engine that names no assetConversion:v1', function (this: Mocha.Context): void {
		const stated = statedSurfaces();
		if (!stated) this.skip();
		const opted = (
			assetConversion: unknown,
			assetSpliceRecovery = true
		): string | undefined =>
			refusalOf({
				...(assetSpliceRecovery && { assetSpliceRecovery }),
				assetConversion
			});
		const notObjects = [null, [], true, 0, 'yes', (): object => ({})];
		const badMargins = [-1, 100_001, 1.5, '250', NaN].map(
			(feerateMarginPerKw) => ({ feerateMarginPerKw })
		);
		const good: { feerateMarginPerKw?: number }[] = [
			{},
			{ feerateMarginPerKw: 0 },
			{ feerateMarginPerKw: 100_000 }
		];
		if (!stated!.includes('dualFunding:v1')) {
			// Beignet 0.45.1: every dual funding policy is refused first, as today.
			for (const value of [...notObjects, ...badMargins, ...good]) {
				expect(opted(value)).to.equal(NO_DUAL);
				expect(opted(value, false)).to.equal(NO_DUAL);
			}
			return;
		}
		// In this order, whether recovery is on or not.
		for (const recovery of [true, false]) {
			for (const value of notObjects)
				expect(opted(value, recovery)).to.equal(V1);
			for (const value of badMargins)
				expect(opted(value, recovery)).to.equal(V2);
		}
		const converting = stated!.includes('assetConversion:v1');
		for (const value of good) {
			expect(opted(value, false)).to.equal(V3);
			// Beignet 0.46.x names dual funding and recovery, not conversion.
			expect(opted(value)).to.equal(converting ? undefined : V3);
			if (converting)
				expect(
					spliceHost({ assetSpliceRecovery: true, assetConversion: value })
						.attachment.auxiliaryChannels.dualFunding!
						.conversionFeerateMarginPerKw
				).to.equal(value.feerateMarginPerKw ?? 250);
		}
	});

	it('C3: hands the engine all fifteen of its conversion members, each a function: conversionTerms, verifyConversionTerms, abandonConversion, proposeConversion, describeConversion, prepareConversion, signConversionExits, verifyConversionExits, retainConversionExits, signConversionFunding, verifyConversionFunding, confirmConversionFunding, retractConversionFunding, revertConversionFunding and signConversionCancel', function (this: Mocha.Context): void {
		if (!statedSurfaces()?.includes('assetConversion:v1')) this.skip();
		for (const payments of [false, true]) {
			const hook = spliceHost({
				assetSpliceRecovery: true,
				...(payments && { assetSplicePayments: true }),
				assetConversion: {}
			}).attachment.auxiliaryChannels.dualFunding!;
			for (const name of CONVERSION_MEMBERS)
				expect(
					typeof (hook as unknown as Record<string, unknown>)[name],
					name
				).to.equal('function');
			expect(CONVERSION_MEMBERS.filter((name) => name in hook)).to.deep.equal([
				'conversionTerms',
				'verifyConversionTerms',
				'abandonConversion',
				'proposeConversion',
				'describeConversion',
				'prepareConversion',
				'signConversionExits',
				'verifyConversionExits',
				'retainConversionExits',
				'signConversionFunding',
				'verifyConversionFunding',
				'confirmConversionFunding',
				'retractConversionFunding',
				'revertConversionFunding',
				'signConversionCancel'
			]);
		}
	});

	it('C4: each start hands the conversion host its fetchProvenance and, when given, its groupProofResolver, which prepare verifies histories with', async function (this: Mocha.Context): Promise<void> {
		if (!statedSurfaces()?.includes('assetConversion:v1')) this.skip();
		const attach = DualConversionHost.prototype.attach;
		const handed: unknown[] = [];
		DualConversionHost.prototype.attach = function (
			this: DualConversionHost,
			...args: Parameters<DualConversionHost['attach']>
		): Promise<void> {
			handed.push(args[2]);
			return attach.apply(this, args);
		};
		const groupProofResolver = async (): Promise<Buffer> => Buffer.alloc(0);
		try {
			const host = spliceHost({
				assetSpliceRecovery: true,
				assetConversion: {}
			});
			host.attachment.bind(fakeNode());
			let service = host.start(releasing().wallet, {
				fetchProvenance,
				groupProofResolver
			});
			await tick();
			service.close();
			service = host.start(releasing().wallet, { fetchProvenance });
			await tick();
			service.close();
		} finally {
			DualConversionHost.prototype.attach = attach;
		}
		expect(handed).to.have.length(2);
		expect(handed[0]).to.deep.equal({ fetchProvenance, groupProofResolver });
		expect(
			(handed[0] as { groupProofResolver?: unknown }).groupProofResolver
		).to.equal(groupProofResolver);
		expect(handed[1]).to.deep.equal({ fetchProvenance });
	});

	it('C5: with the conversion opt-in, answers revertConversionFunding from the store before a start, and runs its wallet half at the start', async function (this: Mocha.Context): Promise<void> {
		if (!statedSurfaces()?.includes('assetConversion:v1')) this.skip();
		// A released attempt this store never recorded, as after a restore or
		// a lost record: the engine tells its revert from its told pass,
		// which comes before start() in a daemon (S1).
		const attempt = Buffer.alloc(32, 0xd5);
		const id = attempt.toString('hex');
		const told = conversionRevert({ attempt, finalDigest: 'd6'.repeat(32) });
		const row = 'tap/ln/dual-conversion/v1/revert/' + told.finalDigest;
		const marker = 'tap/ln/dual-conversion/v1/reverted/' + told.finalDigest;
		const written = conversionRevertRow(told, 'missing');
		for (const payments of [false, true]) {
			const backend = fakeBackend();
			const store = entry.lightningStore(backend, 'tap/ln/');
			const said: unknown[] = [];
			const host = spliceHost(
				{
					assetSpliceRecovery: true,
					...(payments && { assetSplicePayments: true }),
					assetConversion: {}
				},
				store,
				(error) => said.push(error)
			);
			const hook = host.attachment.auxiliaryChannels.dualFunding!;
			expect(hook.revertConversionFunding, 'handed').to.be.a('function');

			// Before the node is bound and the service started.
			await hook.revertConversionFunding!(told);
			expect(Object.keys(conversionRows(backend)).sort()).to.deep.equal([
				row,
				marker
			]);
			expect(JSON.parse(conversionRows(backend)[row])).to.deep.equal(written);
			expect(conversionRows(backend)[marker]).to.equal('{"version":1}');
			expect(said).to.deep.equal([]);

			host.attachment.bind(fakeNode());
			const r = conversionWallet(120);
			const service = host.start(r.wallet, { fetchProvenance });
			try {
				// start() does not wait for the pass: the marker says when it ended.
				for (let i = 0; i < 200 && marker in conversionRows(backend); i++)
					await tick();
				expect(Object.keys(conversionRows(backend))).to.deep.equal([row]);
				expect(r.calls).to.deep.equal([
					'assets dual-conversion/' + id,
					'funding dual-conversion/' + id,
					'funding dual-conversion-cancel/' + id
				]);
				expect(JSON.parse(conversionRows(backend)[row])).to.deep.equal({
					...written,
					assets: {
						at: 120,
						digest: 'none',
						unsuspended: [],
						quarantined: [],
						stranded: []
					},
					done: {
						at: 120,
						released: ['dual-conversion/' + id, 'dual-conversion-cancel/' + id],
						kept: []
					}
				});
				// No record and no cancel part: the release is said, once.
				expect(
					said.map((error) => [
						(error as TapError).code,
						(error as Error).message,
						(error as TapError).details
					])
				).to.deep.equal([
					[
						'ERR_BEIGNET_LN_CONVERSION_REFUSED',
						'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion revert differs from the attempt',
						{
							finalDigest: told.finalDigest,
							attempt: id,
							part: 'cancel',
							record: 'missing'
						}
					]
				]);
			} finally {
				service.close();
			}
		}
	});

	it('only attaches dual funding when the wallet requests it on a capable engine and has a running service', async function () {
		const options = {
			store: entry.lightningStore(fakeBackend()),
			hrp: 'taprt',
			dualFunding: {
				contribution: () => 50_000n,
				selectContribution: async () => ({ assets: [], maximumFeeSats: 700n })
			}
		};
		const surface = 'dualFunding:v1';
		expect(make().host.attachment.auxiliaryChannels).not.to.have.property(
			'dualFunding'
		);
		const stated = (
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (engineStatesItsOwnContract() && !stated?.surfaces.includes(surface)) {
			expect(() => entry.createAssetLightningHost(options)).to.throw();
			return;
		}
		const named = ENGINE_API.surfaces.includes(surface);
		if (!named) ENGINE_API.surfaces.push(surface);
		try {
			const host = entry.createAssetLightningHost(options);
			const hook = host.attachment.auxiliaryChannels.dualFunding;
			expect(hook?.version).to.equal(1);
			expect(hook!.contribution(PEER, true, 50_000n)).to.equal(undefined);
			host.attachment.bind(fakeNode());
			expect(hook!.contribution(PEER, true, 50_000n)).to.equal(undefined);
		} finally {
			if (!named)
				ENGINE_API.surfaces.splice(ENGINE_API.surfaces.indexOf(surface), 1);
		}
	});

	it('goes by what the engine states of itself: version 1 of the contract, with every surface the adapter uses', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		expect(entry.assetLightningSupport().apiVersion).to.equal(1);
		const { version, surfaces } = ENGINE_API;
		try {
			// An engine that cannot yet close and defend a channel on chain.
			ENGINE_API.version = 0;
			expect(entry.assetLightningSupport()).to.deep.include({
				supported: false,
				apiVersion: 0,
				missing: ['channel.AUXILIARY_CHANNELS_API.version 1 (it is 0)']
			});
			expect(() => entry.requireAssetLightningSupport()).to.throw();
			// A later version is taken, a missing surface is not.
			ENGINE_API.version = 2;
			expect(entry.assetLightningSupport().supported).to.equal(true);
			ENGINE_API.surfaces = surfaces.filter(
				(name) => name !== 'onFundingSigned' && name !== 'abandonAuxiliaryOpen'
			);
			expect(entry.assetLightningSupport()).to.deep.include({
				supported: false,
				missing: ['surface onFundingSigned', 'surface abandonAuxiliaryOpen']
			});
			// Surfaces the adapter does not use are not asked for.
			ENGINE_API.surfaces = surfaces.filter(
				(name) => name !== 'setAuxiliaryPaymentGate'
			);
			expect(entry.assetLightningSupport().supported).to.equal(true);
		} finally {
			ENGINE_API.version = version;
			ENGINE_API.surfaces = surfaces;
		}
	});

	it('counts an engine whose surfaces do not name createInvoice:assetInvoice as one without asset channels, and makes no host on it', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		const { surfaces } = ENGINE_API;
		try {
			ENGINE_API.surfaces = surfaces.filter(
				(name) => name !== 'createInvoice:assetInvoice'
			);
			expect(entry.assetLightningSupport()).to.deep.include({
				supported: false,
				missing: ['surface createInvoice:assetInvoice']
			});
			expect(codeOf(() => entry.requireAssetLightningSupport())).to.equal(
				'ERR_BEIGNET_LN_UNSUPPORTED'
			);
			expect(
				codeOf(() =>
					entry.createAssetLightningHost({
						store: entry.lightningStore(fakeBackend()),
						hrp: 'taprt'
					})
				)
			).to.equal('ERR_BEIGNET_LN_UNSUPPORTED');
		} finally {
			ENGINE_API.surfaces = surfaces;
		}
	});

	it('names receiveInParts among the surfaces it needs of the engine', () => {
		expect(REQUIRED_SURFACES).to.include('receiveInParts');
	});

	it('counts an engine whose surfaces do not name receiveInParts as one without asset channels, and makes no host on it', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		const { surfaces } = ENGINE_API;
		try {
			ENGINE_API.surfaces = surfaces.filter(
				(name) => name !== 'receiveInParts'
			);
			expect(entry.assetLightningSupport()).to.deep.include({
				supported: false,
				missing: ['surface receiveInParts']
			});
			expect(codeOf(() => entry.requireAssetLightningSupport())).to.equal(
				'ERR_BEIGNET_LN_UNSUPPORTED'
			);
			expect(
				codeOf(() =>
					entry.createAssetLightningHost({
						store: entry.lightningStore(fakeBackend()),
						hrp: 'taprt'
					})
				)
			).to.equal('ERR_BEIGNET_LN_UNSUPPORTED');
		} finally {
			ENGINE_API.surfaces = surfaces;
		}
	});

	it('has the engine collect the parts of an asset payment: every host sets receiveInParts, a host that forwards as well', () => {
		const { host } = make();
		expect(host.attachment.auxiliaryChannels.receiveInParts).to.equal(true);
		const plain = entry.createAssetLightningHost({
			store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt'
		});
		expect(plain.attachment.auxiliaryChannels.receiveInParts).to.equal(true);
		// A host that forwards needs an engine that names prepareForward.
		const named = ENGINE_API.surfaces.includes('prepareForward');
		if (!named) ENGINE_API.surfaces.push('prepareForward');
		try {
			const forwarding = entry.createAssetLightningHost({
				store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
				hrp: 'taprt',
				fixedOutputFees: {},
				forwards: true
			});
			expect(forwarding.attachment.auxiliaryChannels.receiveInParts).to.equal(
				true
			);
		} finally {
			if (!named)
				ENGINE_API.surfaces.splice(
					ENGINE_API.surfaces.indexOf('prepareForward'),
					1
				);
		}
	});

	it('names sendInParts among the surfaces it needs of the engine, and pays in at most 8 parts', () => {
		expect(REQUIRED_SURFACES).to.include('sendInParts');
		expect(
			(entry as unknown as { MAX_ASSET_PAYMENT_PARTS?: number })
				.MAX_ASSET_PAYMENT_PARTS
		).to.equal(8);
		expect(
			(entry.BeignetLightningErrorCode as Record<string, string>)
				.HtlcNotAdmitted
		).to.equal('ERR_BEIGNET_LN_HTLC_NOT_ADMITTED');
		expect(entry.ASSET_PAYMENT_REFUSALS).to.include(
			'ERR_BEIGNET_LN_HTLC_NOT_ADMITTED'
		);
	});

	it('counts an engine whose surfaces do not name sendInParts as one without asset channels, and makes no host on it', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		const { surfaces } = ENGINE_API;
		try {
			ENGINE_API.surfaces = surfaces.filter((name) => name !== 'sendInParts');
			expect(entry.assetLightningSupport()).to.deep.include({
				supported: false,
				missing: ['surface sendInParts']
			});
			expect(codeOf(() => entry.requireAssetLightningSupport())).to.equal(
				'ERR_BEIGNET_LN_UNSUPPORTED'
			);
			expect(
				codeOf(() =>
					entry.createAssetLightningHost({
						store: entry.lightningStore(fakeBackend()),
						hrp: 'taprt'
					})
				)
			).to.equal('ERR_BEIGNET_LN_UNSUPPORTED');
		} finally {
			ENGINE_API.surfaces = surfaces;
		}
	});

	it('has every asset HTLC the host sends take the engine path for parts: every host sets sendInParts, a host that forwards as well', () => {
		const sendsInParts = (host: entry.AssetLightningHost<unknown>): unknown =>
			(host.attachment.auxiliaryChannels as { sendInParts?: unknown })
				.sendInParts;
		const { host } = make();
		expect(sendsInParts(host as entry.AssetLightningHost<unknown>)).to.equal(
			true
		);
		const plain = entry.createAssetLightningHost({
			store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt'
		});
		expect(sendsInParts(plain)).to.equal(true);
		// A host that forwards needs an engine that names prepareForward.
		const named = ENGINE_API.surfaces.includes('prepareForward');
		if (!named) ENGINE_API.surfaces.push('prepareForward');
		try {
			const forwarding = entry.createAssetLightningHost({
				store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
				hrp: 'taprt',
				fixedOutputFees: {},
				forwards: true
			});
			expect(sendsInParts(forwarding)).to.equal(true);
		} finally {
			if (!named)
				ENGINE_API.surfaces.splice(
					ENGINE_API.surfaces.indexOf('prepareForward'),
					1
				);
		}
	});

	it('says whether the node advertises asset channels, and why not', () => {
		const { host, node } = make();
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), { fetchProvenance });
		// An engine that cannot say.
		expect(service.advertisement()).to.equal(undefined);
		node.getAuxiliaryAdvertisement = (): unknown => ({
			advertised: false,
			reason: 'The feature set lacks option_simple_taproot'
		});
		expect(service.advertisement()).to.deep.equal({
			advertised: false,
			reason: 'The feature set lacks option_simple_taproot'
		});
		node.getAuxiliaryAdvertisement = (): unknown => ({ advertised: true });
		expect(service.advertisement()).to.deep.equal({ advertised: true });
		service.close();
	});

	it('hands the engine a provider and the fee limits it was given', () => {
		const { host, fees } = make();
		expect(host.attachment.fixedOutputFees).to.equal(fees);
		expect(host.attachment.auxiliaryChannels.provider).to.be.an('object');
		expect(
			host.attachment.auxiliaryChannels.initCustomRecords
		).to.be.instanceOf(Map);
		expect(host.service()).to.equal(undefined);
	});

	it('refuses a store that is not one', () => {
		expect(
			codeOf(() =>
				entry.createAssetLightningHost({
					store: fakeBackend() as never,
					hrp: 'taprt'
				})
			)
		).to.equal(undefined);
		expect(
			codeOf(() =>
				entry.createAssetLightningHost({ store: {} as never, hrp: 'taprt' })
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
	});

	it('fails closed until the service has started', async () => {
		const { host, node } = make();
		const hooks = host.attachment.auxiliaryChannels;
		const channel = fakeChannel(1, PEER);
		const raw = {
			getFullState: () => channel.state,
			getFundingPubkeys: () => undefined
		} as never;
		expect(hooks.resolveIncoming(PEER, Buffer.alloc(32, 1))).to.equal(
			undefined
		);
		expect(await rejection(hooks.beforeAccept!(raw, PEER))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		expect(await rejection(hooks.beforeFundingCreated!(raw, PEER))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		expect(() => hooks.onAccepted!(raw, PEER)).to.not.throw();
		expect(
			codeOf(() => host.start(fakeWallet(), { fetchProvenance }))
		).to.equal('ERR_BEIGNET_LN_NOT_READY');
		host.attachment.bind(node);
		// Bound, and still no service: a peer's open is turned down.
		expect(hooks.resolveIncoming(PEER, Buffer.alloc(32, 1))).to.equal(
			undefined
		);
		expect(await rejection(hooks.beforeAccept!(raw, PEER))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
	});

	it('binds one node, and only a node that can carry asset channels', () => {
		const { host, node } = make();
		const lacking = { ...fakeNode(), openAuxiliaryChannel: undefined };
		expect(codeOf(() => host.attachment.bind(lacking))).to.equal(
			'ERR_BEIGNET_LN_UNSUPPORTED'
		);
		host.attachment.bind(node);
		expect(() => host.attachment.bind(node)).to.not.throw();
		expect(codeOf(() => host.attachment.bind(fakeNode()))).to.equal(
			'ERR_BEIGNET_LN_INVALID'
		);
	});

	it('leaves a peer of the upstream implementation to the engine, which refuses it, unless the wallet allows one', () => {
		const { host } = make(connected(), null);
		const hooks = host.attachment.auxiliaryChannels;
		expect(hooks.allowLegacyHtlcSignatures).to.equal(undefined);
		expect(hooks.openingCsvPolicy).to.equal(undefined);
		expect(
			codeOf(() =>
				entry.createAssetLightningHost({
					store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					allowLegacyHtlcSignatures: true as never
				})
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
	});

	it('gives a peer the engine finds in the legacy mode one delay for both sides, and every other peer the rule of the engine', () => {
		const other = '03' + 'ab'.repeat(32);
		const host = entry.createAssetLightningHost({
			store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			allowLegacyHtlcSignatures: (peer) => peer === PEER,
			legacyCsvDelay: { maximumDelay: 1008, mode: 'other' } as never
		});
		const hooks = host.attachment.auxiliaryChannels;
		const policy = (peer: string): unknown => hooks.openingCsvPolicy!(peer);
		// No node yet: there is nothing to go by.
		expect(policy(PEER)).to.equal(undefined);
		const node = fakeNode(connected());
		// As the engine does it: a peer without fixed outputs needs the
		// wallet's allowance, and the policy is consulted on the way.
		let mode: 'fixed' | 'legacy' = 'legacy';
		const nested: unknown[] = [];
		(
			node as unknown as { getAuxiliaryHtlcMode: (peer: string) => string }
		).getAuxiliaryHtlcMode = (peer): string => {
			if (mode === 'legacy' && hooks.allowLegacyHtlcSignatures!(peer) !== true)
				throw new Error('New asset channels require fixed HTLC outputs');
			nested.push(policy(peer));
			return mode;
		};
		host.attachment.bind(node);
		expect(policy(PEER)).to.deep.equal({
			mode: 'symmetric',
			maximumDelay: 1008
		});
		expect(nested).to.deep.equal([undefined]);
		mode = 'fixed';
		expect(policy(PEER)).to.equal(undefined);
		mode = 'legacy';
		expect(hooks.allowLegacyHtlcSignatures!(other)).to.equal(false);
		expect(policy(other)).to.equal(undefined);
		// The answer inside an answer left nothing set: the next is whole.
		expect(policy(PEER)).to.deep.equal({
			mode: 'symmetric',
			maximumDelay: 1008
		});
	});

	it('starts one service, and another only after the first is closed', () => {
		const { host, node } = make();
		host.attachment.bind(node);
		const wallet = fakeWallet();
		expect(codeOf(() => host.start(wallet, {} as never))).to.equal(
			'ERR_BEIGNET_LN_INVALID'
		);
		expect(
			codeOf(() => host.start(wallet, { fetchProvenance, forwarding: true }))
		).to.equal('ERR_BEIGNET_LN_INVALID');
		const service = host.start(wallet, { fetchProvenance });
		expect(host.service()).to.equal(service);
		expect(codeOf(() => host.start(wallet, { fetchProvenance }))).to.equal(
			'ERR_BEIGNET_LN_INVALID'
		);
		service.close();
		service.close();
		expect(host.service()).to.equal(undefined);
		expect(codeOf(() => service.channels())).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		const again = host.start(wallet, { fetchProvenance });
		expect(again.channels()).to.deep.equal([]);
		host.close();
		expect(host.service()).to.equal(undefined);
	});

	it('hands the engine an answer on the tapd form of HTLC signatures only when the wallet gives one', () => {
		const none = make(connected(), null);
		expect(
			none.host.attachment.auxiliaryChannels.allowLegacyHtlcSignatures
		).to.equal(undefined);
		none.host.attachment.bind(none.node);
		// The fake answers as the engine does: it offers no fixed HTLC
		// outputs, so it opens no channel with a peer it has no answer for.
		expect(
			none.host.start(fakeWallet(), { fetchProvenance }).peerSupports(KEY)
		).to.equal(false);
		const { host, node } = make();
		expect(
			host.attachment.auxiliaryChannels.allowLegacyHtlcSignatures?.(PEER)
		).to.equal(true);
		host.attachment.bind(node);
		expect(
			host.start(fakeWallet(), { fetchProvenance }).peerSupports(KEY)
		).to.equal(true);
	});

	it('opens no channel with a peer the wallet does not allow that form for', async () => {
		const other = '03' + 'ab'.repeat(32);
		const asked: string[] = [];
		const { host, node } = make(
			[
				...connected(),
				{
					pubkey: other,
					remoteInit: {},
					records: lightning.nativeAssetFeatures()
				}
			],
			(peer) => {
				asked.push(peer);
				if (peer === other) throw new Error('no list to read');
				return false;
			}
		);
		const hooks = host.attachment.auxiliaryChannels;
		expect(hooks.allowLegacyHtlcSignatures?.(PEER)).to.equal(false);
		// A throw of the wallet's answer is a no, and never reaches the engine.
		expect(hooks.allowLegacyHtlcSignatures?.(other)).to.equal(false);
		expect(asked).to.deep.equal([PEER, other]);
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), { fetchProvenance });
		expect(service.peerSupports(KEY)).to.equal(false);
		expect(
			await rejection(
				service.openChannel({
					pendingChannelId: Buffer.alloc(32, 9),
					peer: KEY,
					assets: [{ assetId: Buffer.alloc(32, 7), amount: 10n }],
					fundingSatoshis: 100_000n,
					feeRate: 1
				})
			)
		).to.equal('ERR_BEIGNET_LN_MODE_UNAVAILABLE');
	});

	it('hands the engine no hook for a forward, which it no longer asks for', () => {
		const { host } = make();
		const hooks = host.attachment.auxiliaryChannels as unknown as Record<
			string,
			unknown
		>;
		for (const name of [
			'resolveForwardChannel',
			'prepareForwardHtlc',
			'onForwardAdmissionFailed'
		])
			expect(name in hooks, name).to.equal(false);
	});

	it("hands the engine's read of its fee coin pool through, unchanged", () => {
		const { host, node } = make();
		// Before the node is bound.
		expect(host.fixedOutputFeeStatus()).to.equal(undefined);
		const status = {
			available: true,
			budget: {
				totalSatoshis: 1_000_000n,
				reservedSatoshis: 10_000n,
				spentSatoshis: 0n,
				remainingSatoshis: 990_000n
			}
		};
		const asked: unknown[] = [];
		(node as unknown as Record<string, unknown>).getFixedOutputFeeStatus = (
			forFeeSatoshis?: bigint
		): unknown => {
			asked.push(forFeeSatoshis);
			return status;
		};
		host.attachment.bind(node);
		expect(host.fixedOutputFeeStatus()).to.equal(status);
		expect(host.fixedOutputFeeStatus(2_000n)).to.equal(status);
		expect(asked).to.deep.equal([undefined, 2_000n]);
	});

	it('answers nothing of the fee coin pool on an engine without the read', () => {
		const { host, node } = make();
		host.attachment.bind(node);
		expect(host.fixedOutputFeeStatus()).to.equal(undefined);
		expect(host.fixedOutputFeeStatus(2_000n)).to.equal(undefined);
		// The read is not asked of an engine: it is supported without it.
		expect(entry.assetLightningSupport().supported).to.equal(true);
	});

	it('opens no channel on an engine that refused its fee policy, and writes nothing', async () => {
		const { backend, host, node } = make();
		const refusal = Object.assign(new Error('the wallet freezes no coins'), {
			code: 'FEE_POLICY_REFUSED',
			remedy: 'operator'
		});
		const unavailable = { available: false, error: refusal };
		(node as unknown as Record<string, unknown>).getFixedOutputFeeStatus = ():
			unknown | undefined => unavailable;
		host.attachment.bind(node);
		expect(host.fixedOutputFeeStatus()).to.equal(unavailable);
		const service = host.start(fakeWallet(), { fetchProvenance });
		const rows = (): string => JSON.stringify([...backend.rows]);
		const before = rows();
		let caught: (Error & { code?: string; cause?: unknown }) | undefined;
		try {
			await service.openChannel({
				pendingChannelId: Buffer.alloc(32, 9),
				peer: KEY,
				assets: [{ assetId: Buffer.alloc(32, 7), amount: 10n }],
				fundingSatoshis: 100_000n,
				feeRate: 1
			});
		} catch (error) {
			caught = error as Error & { code?: string; cause?: unknown };
		}
		expect(caught?.code).to.equal('ERR_BEIGNET_LN_FEE_POLICY_REFUSED');
		expect(caught?.message).to.contain('the wallet freezes no coins');
		expect(caught?.cause).to.equal(refusal);
		expect(rows()).to.equal(before);
		expect(service.channels()).to.deep.equal([]);
	});

	it("says a refusal of this node's own as its own, with the engine's reason", async () => {
		const bare = '03' + 'ab'.repeat(32);
		const errors: unknown[] = [];
		const { host, node } = make(
			[...connected(), { pubkey: bare, remoteInit: {}, records: new Map() }],
			null
		);
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			onError: (error): number => errors.push(error)
		});
		// What the engine says while it offers no fixed HTLC outputs and the
		// wallet gave no answer on the tapd form.
		const reason =
			'New asset channels require fixed HTLC outputs or explicit peer compatibility';
		const logged = (): number =>
			errors.filter((error) =>
				String((error as Error).message).includes(reason)
			).length;
		// The peer's asset features are in order: the refusal is not its own.
		const refusal = service.peerRefusal(KEY);
		expect(refusal?.code).to.equal('ERR_BEIGNET_LN_MODE_UNAVAILABLE');
		expect(refusal?.reason).to.equal(reason);
		expect(refusal?.message).to.contain(reason);
		expect(service.peerSupports(KEY)).to.equal(false);
		// In the log once, however often it is asked.
		expect(logged()).to.equal(1);
		// A peer without asset features is the peer's, and an absent one is absent.
		expect(service.peerRefusal(Buffer.from(bare, 'hex'))?.code).to.equal(
			'ERR_BEIGNET_LN_PEER_UNSUPPORTED'
		);
		expect(
			service.peerRefusal(Buffer.from('02' + 'cd'.repeat(32), 'hex'))?.code
		).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
		expect(logged()).to.equal(1);
		// An open is refused the same way, with the reason in its details.
		let caught:
			(Error & { code?: string; details?: { reason?: string } }) | undefined;
		try {
			await service.openChannel({
				pendingChannelId: Buffer.alloc(32, 9),
				peer: KEY,
				assets: [{ assetId: Buffer.alloc(32, 7), amount: 10n }],
				fundingSatoshis: 100_000n,
				feeRate: 1
			});
		} catch (error) {
			caught = error as typeof caught;
		}
		expect(caught?.code).to.equal('ERR_BEIGNET_LN_MODE_UNAVAILABLE');
		expect(caught?.details?.reason).to.equal(reason);
	});

	it('says an advertisement of its own that is off as its own', () => {
		const { host, node } = make();
		(node as unknown as Record<string, unknown>).getAuxiliaryAdvertisement =
			(): unknown => ({
				advertised: false,
				reason: 'the configured feature set lacks a feature'
			});
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), { fetchProvenance });
		const refusal = service.peerRefusal(KEY);
		expect(refusal?.code).to.equal('ERR_BEIGNET_LN_MODE_UNAVAILABLE');
		expect(refusal?.reason).to.equal(
			'the configured feature set lacks a feature'
		);
		expect(service.peerSupports(KEY)).to.equal(false);
	});

	it('takes a peer that signals neither bit 6 nor bit 7, as Lightning Terminal v0.17.11 does, only where the wallet says it derives from the negotiated configs, for an open of either side', async () => {
		const litd = new Map([
			[lightning.AUXILIARY_FEATURES_RECORD, Buffer.from([0, 1, 0x2a])]
		]);
		const other = '03' + 'ab'.repeat(32);
		const peers = [
			{ pubkey: PEER, remoteInit: {}, records: litd },
			{ pubkey: other, remoteInit: {}, records: litd }
		];
		const proposal = (peer: Buffer): lightning.IncomingFundingProposal =>
			({
				peer,
				pendingChannelId: Buffer.alloc(32, 0x43),
				expiresAt: 5_000n,
				assets: [{ assetId: Buffer.alloc(32, 7), amount: 5n }],
				inputProofs: [],
				outputs: []
			}) as never;
		const incoming = (
			service: entry.AssetLightningService
		): ((offered: lightning.IncomingFundingProposal) => Promise<unknown>) => {
			// What the funding needs of the wallet is not this test's.
			(
				service as unknown as { prepareDestination: () => Promise<void> }
			).prepareDestination = async (): Promise<void> => undefined;
			return (
				innards(service).funding as {
					options: {
						acceptIncoming: (
							offered: lightning.IncomingFundingProposal
						) => Promise<unknown>;
					};
				}
			).options.acceptIncoming;
		};
		// Without the answer such a peer is one that takes no asset channel.
		const none = make(peers);
		none.host.attachment.bind(none.node);
		const refused = none.host.start(fakeWallet(), {
			fetchProvenance,
			acceptIncoming: () => true
		});
		expect(refused.peerSupports(KEY)).to.equal(false);
		expect(refused.peerRefusal(KEY)?.code).to.equal(
			'ERR_BEIGNET_LN_PEER_UNSUPPORTED'
		);
		expect(await rejection(incoming(refused)(proposal(KEY)))).to.equal(
			'ERR_BEIGNET_LN_PEER_UNSUPPORTED'
		);
		expect(
			codeOf(() =>
				entry.createAssetLightningHost({
					store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					assumeNegotiatedChannelConfig: true as never
				})
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
		const asked: string[] = [];
		const errors: unknown[] = [];
		const host = entry.createAssetLightningHost({
			store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			allowLegacyHtlcSignatures: (): boolean => true,
			assumeNegotiatedChannelConfig: (peer): boolean => {
				asked.push(peer);
				if (peer === other) throw new Error('no list to read');
				return peer === PEER;
			},
			onError: (error): number => errors.push(error)
		});
		const node = fakeNode(peers);
		node.hooks = host.attachment.auxiliaryChannels;
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			acceptIncoming: () => true
		});
		expect(service.peerSupports(KEY)).to.equal(true);
		expect(asked).to.deep.equal([PEER]);
		// The peer's own open is read the same way, and gets what it offers.
		expect(await incoming(service)(proposal(KEY))).to.deep.equal({
			stxo: true,
			spender: true
		});
		expect(asked).to.deep.equal([PEER, PEER]);
		// A throw of the wallet's answer is a no, and is said.
		expect(service.peerRefusal(Buffer.from(other, 'hex'))?.code).to.equal(
			'ERR_BEIGNET_LN_PEER_UNSUPPORTED'
		);
		expect(asked).to.deep.equal([PEER, PEER, other]);
		expect(errors.map((error) => (error as Error).message)).to.deep.equal([
			'no list to read'
		]);
	});

	it('tells an offline peer from one that takes no asset channels', async () => {
		const bare = '03' + 'ab'.repeat(32);
		const { host, node } = make([
			...connected(),
			{ pubkey: bare, remoteInit: {}, records: new Map() }
		]);
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), { fetchProvenance });
		const absent = Buffer.from('02' + 'cd'.repeat(32), 'hex');
		expect(service.peerSupports(KEY)).to.equal(true);
		expect(service.peerSupports(Buffer.from(bare, 'hex'))).to.equal(false);
		expect(service.peerSupports(absent)).to.equal(false);
		const open = (
			peer: Buffer,
			pendingChannelId = Buffer.alloc(32, 9)
		): Promise<string | undefined> =>
			rejection(
				service.openChannel({
					peer,
					pendingChannelId,
					assets: [{ assetId: Buffer.alloc(32, 1), amount: 10n }],
					fundingSatoshis: 100_000n,
					feeRate: 2
				})
			);
		expect(await open(absent)).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
		expect(await open(Buffer.from(bare, 'hex'))).to.equal(
			'ERR_BEIGNET_LN_PEER_UNSUPPORTED'
		);
		expect(await open(KEY, Buffer.alloc(31))).to.equal(
			'ERR_BEIGNET_LN_INVALID'
		);
		// Nothing was begun, so nothing is listed and nothing is left to cancel.
		expect(service.channels()).to.deep.equal([]);
		expect(await service.cancelChannel(Buffer.alloc(32, 9))).to.equal(true);
	});

	it('quotes a funding from what the wallet holds, and writes nothing', async () => {
		const { host, node, backend } = make();
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), { fetchProvenance });
		const before = backend.rows.size;
		const request = {
			assets: [{ assetId: Buffer.alloc(32, 1), amount: 10n }],
			fundingSatoshis: 100_000n,
			feeRate: 2
		};
		expect(await rejection(service.quoteFunding(request))).to.equal(
			'ERR_BEIGNET_FUNDING'
		);
		expect(
			await rejection(service.quoteFunding({ ...request, feeRate: 0 }))
		).to.equal('ERR_BEIGNET_LN_INVALID');
		expect(
			await service.quoteFunding({
				...request,
				assets: [{ assetId: Buffer.alloc(32, 1), amount: 0n }]
			})
		).to.deep.equal({ feeSatoshis: 552n, vsize: 276, reserveSatoshis: 1000n });
		expect(backend.rows.size).to.equal(before);
	});

	it('lists a channel the engine holds, and marks one it has lost', async () => {
		const { host, node } = make();
		host.attachment.bind(node);
		const events: entry.AssetLightningEvent[] = [];
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			onEvent: (event) => events.push(event)
		});
		const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
		node.channels.push(channel);
		const [held] = service.channels();
		expect(held).to.deep.include({
			engine: 'held',
			state: 'NORMAL',
			phase: 'active',
			initiator: true,
			signed: true,
			committed: true,
			confirmed: true,
			fundingSatoshis: 100_000n,
			reserveSatoshis: 1000n,
			localAssetBalance: 5n,
			// The two balances add up to what the channel is funded with.
			remoteAssetBalance: 295n,
			reserved: 0n,
			recovery: 'none',
			decimalDisplay: 2,
			fundingTxid: '07'.repeat(32)
		});
		expect(held.assets).to.have.length(1);
		expect(held.assets[0]).to.deep.include({
			amount: 300n,
			local: 5n,
			remote: 295n
		});
		expect(held.channelId!.equals(channel.info.channelId)).to.equal(true);
		expect(held.peer.equals(KEY)).to.equal(true);
		expect(held.fundingReservation).to.equal(undefined);
		// Seen open on a block pass, then gone from the engine with no close.
		await service.resume();
		node.channels.length = 0;
		const [missing] = service.channels();
		expect(missing).to.deep.include({
			engine: 'missing',
			localAssetBalance: 5n,
			recovery: 'none'
		});
		expect(missing.state).to.equal(undefined);
		expect(service.forgetChannel(channel.info.channelId)).to.equal(true);
		expect(service.channels()).to.deep.equal([]);
		// Seen closed, then dropped by the engine: over, with assets to come.
		channel.info.state = 'FORCE_CLOSED';
		node.channels.push(channel);
		expect(service.channels()[0]).to.deep.include({
			engine: 'held',
			state: 'FORCE_CLOSED',
			recovery: 'pending'
		});
		await service.resume();
		node.channels.length = 0;
		expect(service.channels()[0]).to.deep.include({
			engine: 'absent',
			state: 'FORCE_CLOSED',
			recovery: 'pending'
		});
		expect(service.forgetChannel(channel.info.channelId)).to.equal(false);
		// The engine holds no channel and no close is on record to look at.
		expect(await service.recovery.resume()).to.deep.equal([]);
		expect(events).to.deep.equal([]);
	});

	it('closes a channel to the key the channel carries', async () => {
		const { host, node } = make();
		host.attachment.bind(node);
		const events: entry.AssetLightningEvent[] = [];
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			onEvent: (event) => events.push(event)
		});
		const channel = fakeChannel(2, PEER);
		node.channels.push(channel);
		expect(
			await rejection(service.closeChannel({ channelId: Buffer.alloc(32, 99) }))
		).to.equal('ERR_BEIGNET_LN_UNKNOWN_CHANNEL');
		await service.closeChannel({ channelId: channel.info.channelId });
		await service.closeChannel({
			channelId: channel.info.channelId,
			force: true
		});
		expect(node.closed.map((call) => call[0])).to.deep.equal([
			'close',
			'force'
		]);
		for (const call of node.closed) {
			const script = call[2] as Buffer;
			expect(script).to.have.length(34);
			expect(script.subarray(0, 2).toString('hex')).to.equal('5120');
		}
		node.forceCloseChannel = (): never =>
			({ ok: false, error: 'not now' }) as never;
		expect(
			await rejection(
				service.closeChannel({ channelId: channel.info.channelId, force: true })
			)
		).to.equal('ERR_BEIGNET_LN_CHANNEL');
		await tick();
		// Each close asked for is said, and recovery turns pending once.
		expect(
			events.map((event) => [
				event.type,
				event.type === 'channel'
					? event.phase
					: event.type === 'forward'
						? event.outcome
						: event.status
			])
		).to.deep.equal([
			['channel', 'closing'],
			['recovery', 'pending'],
			['channel', 'closing']
		]);
	});

	it('refuses an invoice or a payment it has no channel or quote for', async () => {
		const { host, node } = make();
		host.attachment.bind(node);
		const service = host.start(fakeWallet(), { fetchProvenance });
		const asset = { assetId: Buffer.alloc(32, 1) };
		expect(
			await rejection(service.quoteInvoice({ asset, amount: 10n }))
		).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_INBOUND');
		expect(
			await rejection(service.quoteInvoice({ asset, amount: 0n }))
		).to.equal('ERR_BEIGNET_LN_INVALID');
		expect(
			await rejection(service.createInvoice({ quoteId: Buffer.alloc(32, 3) }))
		).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
		expect(
			await rejection(
				service.quotePayment({ invoice: 'lnbcrt1nonsense', asset })
			)
		).to.equal('ERR_BEIGNET_LN_BAD_INVOICE');
		expect(
			await rejection(
				service.payInvoice({ quoteId: Buffer.alloc(32, 3), maxAssetAmount: 1n })
			)
		).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
		expect(service.invoices()).to.deep.equal([]);
		expect(service.payment(Buffer.alloc(32, 4))).to.equal(undefined);
		expect(await service.recovery.resume()).to.deep.equal([]);
	});
});
