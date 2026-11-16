import { expect } from 'chai';
import { AddressVersion } from '../../src/address';
import { AssetType, decodeAsset, genesisId } from '../../src/asset';
import {
	CourierErrorCode,
	MemoryCourier,
	type IssuanceRef
} from '../../src/courier';
import { isTapError, type TapErrorCode } from '../../src/errors';
import {
	MetaType,
	decodeFile,
	encodeFile,
	fileProofAt,
	newFile,
	verifyFile,
	type MetaReveal,
	type Proof
} from '../../src/proof';
import {
	Freighter,
	TapfreighterErrorCode,
	memoryFreighterStores,
	type FlowCourier,
	type FreighterConfig,
	type TransferChain,
	type TransferWallet
} from '../../src/tapfreighter';
import {
	Minter,
	type OwnedAssetRecord,
	type Seedling
} from '../../src/tapgarden';
import { FakeChain, FakeWallet, TestKeys } from './tapgarden_fixtures';

const E = TapfreighterErrorCode;
const COURIER = 'universerpc://localhost:10029';
const hex = (b: Buffer): string => b.toString('hex');

const assertCode = async (
	fn: () => Promise<unknown>,
	code: TapErrorCode
): Promise<void> => {
	try {
		await fn();
	} catch (error) {
		expect(isTapError(error, code), String(error)).to.equal(true);
		return;
	}
	throw new Error(`expected ${code}`);
};

/**
 * An issuer that publishes what it mints to a universe, and a wallet with
 * its own stores that has never seen any of it. Both read one chain.
 */
const setup = (): {
	universe: MemoryCourier;
	chain: FakeChain;
	issuer: Freighter;
	/** A wallet over empty stores that reaches the universe through `courier`. */
	fresh: (courier?: FlowCourier) => Freighter;
	mint: (seedling: Seedling) => Promise<OwnedAssetRecord>;
} => {
	const wallet = new FakeWallet();
	const chain = new FakeChain(wallet);
	const keys = new TestKeys();
	const stores = memoryFreighterStores();
	const universe = new MemoryCourier();
	const minter = new Minter({
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		network: 'regtest',
		proofPublisher: universe
	});
	const cfg: FreighterConfig = {
		keyRing: keys,
		signer: keys,
		// A lookup funds, signs and watches nothing.
		wallet: wallet as unknown as TransferWallet,
		chain: chain as unknown as TransferChain,
		stores,
		network: 'regtest',
		courier: () => universe
	};
	const freshKeys = new TestKeys(Buffer.alloc(32, 33));
	return {
		universe,
		chain,
		issuer: new Freighter(cfg),
		fresh: (courier = universe) =>
			new Freighter({
				...cfg,
				keyRing: freshKeys,
				signer: freshKeys,
				stores: memoryFreighterStores(),
				courier: () => courier
			}),
		mint: async (seedling): Promise<OwnedAssetRecord> => {
			await minter.queue(seedling);
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			return (await minter.listAssets()).find((a) => a.name === seedling.name)!;
		}
	};
};

/** A universe that answers a lookup with `forge` of the real proof. */
const lying = (
	universe: MemoryCourier,
	forge: (file: Buffer, ref: IssuanceRef) => Buffer | Promise<Buffer>
): FlowCourier => ({
	deliverProof: (locator, file) => universe.deliverProof(locator, file),
	receiveProof: (locator) => universe.receiveProof(locator),
	receiveIssuanceProof: async (ref) =>
		forge(await universe.receiveIssuanceProof(ref), ref)
});

const reforged = (file: Buffer, change: (p: Proof) => void): Buffer => {
	const f = decodeFile(file);
	const p = fileProofAt(f, 0);
	change(p);
	return encodeFile(newFile(f.version, [p]));
};

describe('tapfreighter asset lookup', () => {
	const meta: MetaReveal = {
		type: MetaType.Opaque,
		data: Buffer.from('a coin'),
		decimalDisplay: 2,
		universeCommitments: false,
		unknownOddTypes: []
	};

	it('teaches a fresh wallet an asset from its ID alone, enough to create an address', async () => {
		const s = setup();
		const minted = await s.mint({
			name: 'coin',
			type: AssetType.Normal,
			amount: 1000n,
			meta
		});
		const genesis = decodeAsset(Buffer.from(minted.asset, 'hex')).genesis;
		const fresh = s.fresh();
		const found = await fresh.lookupAsset({
			assetId: Buffer.from(minted.assetId, 'hex'),
			proofCourierAddr: COURIER
		});
		expect(hex(found.assetId)).to.equal(minted.assetId);
		expect(found.genesis).to.deep.equal(genesis);
		expect(hex(genesisId(found.genesis))).to.equal(minted.assetId);
		expect(found.name).to.equal('coin');
		expect(found.type).to.equal(AssetType.Normal);
		expect(found.groupKey).to.equal(undefined);
		expect(found.meta?.data).to.deep.equal(meta.data);
		expect(found.decimalDisplay).to.equal(2);
		expect(found.issued).to.equal(1000n);
		expect(found.anchorOutPoint).to.equal(minted.anchorOutPoint);
		expect(found.blockHeight).to.be.above(100);
		expect(found.source).to.equal('universe');

		// The file handed back is the issuance alone, and verifies on its own.
		const file = decodeFile(found.proofFile);
		expect(file.proofs).to.have.length(1);
		const snapshot = await verifyFile(file, fresh.verifierContext());
		expect(snapshot.asset.amount).to.equal(1000n);

		const address = await fresh.createAddress({
			genesis: found.genesis,
			groupKey: found.groupKey,
			amount: 10n,
			proofCourierAddr: COURIER
		});
		expect(hex(address.assetId)).to.equal(minted.assetId);
		// The lookup stored nothing: the wallet still holds no asset.
		expect(await fresh.listBalances()).to.deep.equal([]);
	});

	it('reads an asset the wallet holds from its own proofs, without a universe', async () => {
		const s = setup();
		const minted = await s.mint({
			name: 'held',
			type: AssetType.Collectible,
			amount: 1n
		});
		const assetId = Buffer.from(minted.assetId, 'hex');
		const found = await s.issuer.lookupAsset({ assetId });
		expect(found.source).to.equal('wallet');
		expect(found.name).to.equal('held');
		expect(found.type).to.equal(AssetType.Collectible);
		expect(found.meta).to.equal(undefined);
		expect(found.decimalDisplay).to.equal(0);
		expect(found.issued).to.equal(1n);
		expect(decodeFile(found.proofFile).proofs).to.have.length(1);

		// A universe that would fail is never asked.
		const offline = new Freighter({
			...(s.issuer as unknown as { cfg: FreighterConfig }).cfg,
			courier: (): never => {
				throw new Error('asked the universe');
			}
		});
		expect(
			(await offline.lookupAsset({ assetId, proofCourierAddr: COURIER })).source
		).to.equal('wallet');
	});

	it('learns a reissued group asset, and the group itself from its key', async () => {
		const s = setup();
		const anchor = await s.mint({
			name: 'anchor',
			type: AssetType.Normal,
			amount: 50n,
			newGroup: true,
			meta
		});
		const groupKey = Buffer.from(anchor.groupKey!, 'hex');
		const reissued = await s.mint({
			name: 'reissue',
			type: AssetType.Normal,
			amount: 70n,
			groupKey,
			meta
		});
		const asked: IssuanceRef[] = [];
		const fresh = s.fresh(
			lying(s.universe, (file, ref) => {
				asked.push(ref);
				return file;
			})
		);

		// The reissuance reveals no group key, so the group's own issuance is
		// fetched and verified before the group is believed.
		const second = await fresh.lookupAsset({
			assetId: Buffer.from(reissued.assetId, 'hex'),
			proofCourierAddr: COURIER
		});
		expect(second.name).to.equal('reissue');
		expect(second.issued).to.equal(70n);
		expect(second.groupKey).to.deep.equal(groupKey);
		expect(asked).to.deep.equal([
			{ assetId: reissued.assetId },
			{ groupKey: anchor.groupKey }
		]);

		const group = await fresh.lookupAsset({
			groupKey,
			proofCourierAddr: COURIER
		});
		expect(hex(group.assetId)).to.equal(anchor.assetId);
		expect(group.name).to.equal('anchor');
		expect(group.groupKey).to.deep.equal(groupKey);
		expect(group.decimalDisplay).to.equal(2);
		expect(group.source).to.equal('universe');

		for (const version of [AddressVersion.V1, AddressVersion.V2]) {
			const address = await fresh.createAddress({
				genesis: second.genesis,
				groupKey: second.groupKey,
				amount: 5n,
				version,
				proofCourierAddr:
					version === AddressVersion.V2
						? 'authmailbox+universerpc://localhost:10029'
						: COURIER
			});
			expect(address.groupKey).to.deep.equal(groupKey);
		}

		// The issuer holds both, and its own anchor proof describes the group.
		const own = await s.issuer.lookupAsset({ groupKey });
		expect(own.source).to.equal('wallet');
		expect(hex(own.assetId)).to.equal(anchor.assetId);
	});

	it('refuses a request that names no asset, two, or one of the wrong length', async () => {
		const s = setup();
		const assetId = Buffer.alloc(32, 1);
		const groupKey = Buffer.alloc(33, 2);
		for (const req of [
			{},
			{ assetId, groupKey },
			{ assetId: assetId.subarray(1) },
			{ groupKey: groupKey.subarray(1) }
		])
			await assertCode(
				() => s.fresh().lookupAsset({ ...req, proofCourierAddr: COURIER }),
				E.InvalidRequest
			);
	});

	it('reports an asset it cannot find, and a courier that cannot look one up', async () => {
		const s = setup();
		const minted = await s.mint({
			name: 'coin',
			type: AssetType.Normal,
			amount: 5n
		});
		const assetId = Buffer.from(minted.assetId, 'hex');
		// Not held, and no universe named.
		await assertCode(() => s.fresh().lookupAsset({ assetId }), E.ProofNotFound);
		// The universe does not list it.
		await assertCode(
			() =>
				s.fresh().lookupAsset({
					assetId: Buffer.alloc(32, 9),
					proofCourierAddr: COURIER
				}),
			CourierErrorCode.ProofNotFound
		);
		const noLookup: FlowCourier = {
			deliverProof: (locator, file) => s.universe.deliverProof(locator, file),
			receiveProof: (locator) => s.universe.receiveProof(locator)
		};
		await assertCode(
			() =>
				s.fresh(noLookup).lookupAsset({ assetId, proofCourierAddr: COURIER }),
			E.CourierRequired
		);
	});

	it('believes nothing a universe says that the proof and the chain do not bear out', async () => {
		const s = setup();
		const coin = await s.mint({
			name: 'coin',
			type: AssetType.Normal,
			amount: 1000n,
			meta
		});
		const other = await s.mint({
			name: 'other',
			type: AssetType.Normal,
			amount: 7n
		});
		const anchor = await s.mint({
			name: 'anchor',
			type: AssetType.Normal,
			amount: 50n,
			newGroup: true
		});
		const groupKey = Buffer.from(anchor.groupKey!, 'hex');
		const reissued = await s.mint({
			name: 'reissue',
			type: AssetType.Normal,
			amount: 70n,
			groupKey
		});
		const assetId = Buffer.from(coin.assetId, 'hex');
		const lookup = (
			forge: Parameters<typeof lying>[1],
			req: Parameters<Freighter['lookupAsset']>[0] = { assetId }
		): Promise<unknown> =>
			s
				.fresh(lying(s.universe, forge))
				.lookupAsset({ ...req, proofCourierAddr: COURIER });
		const rejects = async (
			run: Promise<unknown>,
			reason: RegExp
		): Promise<void> => {
			let error: unknown;
			await run.catch((e: unknown) => (error = e));
			expect(String(error ?? 'the forgery was believed')).to.match(reason);
		};

		// Another asset's issuance, a renamed one, and a longer file.
		await assertCode(
			() =>
				lookup(() =>
					s.universe.receiveIssuanceProof({ assetId: other.assetId })
				),
			E.InvalidProof
		);
		await assertCode(
			() =>
				lookup((file) =>
					reforged(file, (p) => {
						p.asset.genesis = { ...p.asset.genesis, tag: 'gold' };
					})
				),
			E.InvalidProof
		);
		await assertCode(
			() =>
				lookup((file) => {
					const p = fileProofAt(decodeFile(file), 0);
					return encodeFile(newFile(0, [p, p]));
				}),
			E.InvalidProof
		);
		// For a group: an issuance into it that did not create it.
		await assertCode(
			() =>
				lookup(
					() => s.universe.receiveIssuanceProof({ assetId: reissued.assetId }),
					{ groupKey }
				),
			E.InvalidProof
		);

		// The right asset ID, with what the ID does not cover changed: the
		// amount issued, the metadata, and the group it claims.
		await rejects(
			lookup((file) =>
				reforged(file, (p) => {
					p.asset.amount = 1_000_000n;
				})
			),
			/ERR_PROOF_INVALID_INCLUSION_PROOF/
		);
		await rejects(
			lookup((file) =>
				reforged(file, (p) => {
					p.metaReveal = { ...p.metaReveal!, decimalDisplay: 8 };
				})
			),
			/ERR_PROOF_GENESIS_REVEAL_META_HASH_MISMATCH/
		);
		await rejects(
			lookup((file) =>
				reforged(file, (p) => {
					p.asset.groupKey = { groupPubKey: groupKey };
				})
			),
			/ERR_COMMITMENT_TAP_KEY_MISMATCH/
		);
		// A reissuance whose group the universe cannot show.
		await rejects(
			lookup(
				(file, ref) => {
					if (ref.groupKey) throw new Error('no such group');
					return file;
				},
				{ assetId: Buffer.from(reissued.assetId, 'hex') }
			),
			/no such group/
		);

		// The untouched proof passes, until its block leaves the chain.
		await lookup((file) => file);
		s.chain.reorg();
		await rejects(
			lookup((file) => file),
			/header not on the best chain/
		);
	});
});
