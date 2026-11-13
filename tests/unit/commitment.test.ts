import { expect } from 'chai';
import { isTapError, type TapErrorCode } from '../../src/errors';
import type { TlvRecord } from '../../src/encoding';
import {
	ByteReader,
	decodeTlvStream,
	encodeTlvStream,
	sha256,
	taggedHash
} from '../../src/encoding';
import { BranchNode, verifyMerkleProof } from '../../src/mssmt';
import { ecc, toXOnly, tweakPubKey } from '../../src/crypto/keys';
import { decodeAsset, encodeAsset } from '../../src/asset/codec';
import {
	assetCommitmentKey,
	assetId,
	assetLeaf,
	tapCommitmentKey
} from '../../src/asset/commitment';
import { genesisId } from '../../src/asset/genesis';
import { NUMS_KEY } from '../../src/asset/burn';
import type { Asset, Genesis } from '../../src/asset/types';
import { AssetType } from '../../src/asset/types';
import { AssetCommitment } from '../../src/commitment/asset-commitment';
import { CommitmentErrorCode } from '../../src/commitment/errors';
import type { CommitmentProof } from '../../src/commitment/proof';
import {
	decodeCommitmentProof,
	decodeTaprootAssetProof,
	deriveByAssetCommitmentExclusion,
	deriveByAssetExclusion,
	deriveByAssetInclusion,
	encodeCommitmentProof,
	encodeTaprootAssetProof
} from '../../src/commitment/proof';
import {
	newSplitCommitment,
	splitCommitmentLeaf,
	splitLocatorFromAsset,
	splitLocatorHash,
	type SplitCommitment
} from '../../src/commitment/split';
import {
	EMPTY_GENESIS_ID,
	TapCommitment,
	TapCommitmentVersion,
	trimAltLeaves
} from '../../src/commitment/tap-commitment';
import {
	TAPROOT_ASSETS_MARKER,
	decodeTapscriptPreimage,
	isTaprootAssetCommitmentScript,
	tapscriptPreimageTapHash
} from '../../src/commitment/tapscript';
import { hex, loadVectors, readTestdata } from '../helpers';

const pubKey = (seed: string): Buffer =>
	Buffer.from(ecc.pointFromScalar(sha256(Buffer.from(seed)), true)!);

const genesis = (seed: string, type: number = AssetType.Normal): Genesis => ({
	firstPrevOut: { hash: sha256(Buffer.from(`op-${seed}`)), index: 1 },
	tag: `asset-${seed}`,
	metaHash: sha256(Buffer.from(`meta-${seed}`)),
	outputIndex: 0,
	type
});

const makeAsset = (
	g: Genesis,
	scriptSeed: string,
	opts: Partial<Asset> = {}
): Asset => ({
	version: 0,
	genesis: g,
	amount: g.type === AssetType.Collectible ? 1n : 1000n,
	lockTime: 0n,
	relativeLockTime: 0n,
	prevWitnesses: [],
	scriptVersion: 0,
	scriptKey: pubKey(scriptSeed),
	unknownOddTypes: [],
	...opts
});

const expectCode = (fn: () => unknown, code: TapErrorCode): void => {
	try {
		fn();
	} catch (e) {
		expect(isTapError(e, code), String(e)).to.equal(true);
		return;
	}
	expect.fail(`expected ${code}`);
};

describe('commitment keys and leaf', () => {
	it('keys an ungrouped asset by asset ID and xOnly(scriptKey)', () => {
		const a = makeAsset(genesis('a'), 'k1');
		expect(tapCommitmentKey(a)).to.deep.equal(genesisId(a.genesis));
		expect(assetCommitmentKey(a)).to.deep.equal(
			sha256(a.scriptKey.subarray(1))
		);
	});

	it('keys a grouped asset by hashed group key and assetId||scriptKey', () => {
		const groupPubKey = pubKey('group');
		const a = makeAsset(genesis('a'), 'k1', { groupKey: { groupPubKey } });
		expect(tapCommitmentKey(a)).to.deep.equal(sha256(groupPubKey.subarray(1)));
		expect(assetCommitmentKey(a)).to.deep.equal(
			sha256(assetId(a), a.scriptKey.subarray(1))
		);
	});

	it('leaves the witness out of a V1 leaf only', () => {
		const w = { prevId: undefined, txWitness: [Buffer.from('sig')] };
		const v0 = makeAsset(genesis('a'), 'k', { prevWitnesses: [w] });
		const v1 = { ...v0, version: 1 };
		const v1Other = { ...v1, prevWitnesses: [{ ...w, txWitness: [] }] };
		expect(assetLeaf(v1).nodeHash()).to.deep.equal(
			assetLeaf(v1Other).nodeHash()
		);
		expect(assetLeaf(v0).nodeHash()).to.not.deep.equal(
			assetLeaf({ ...v0, prevWitnesses: [{ ...w, txWitness: [] }] }).nodeHash()
		);
		expect(assetLeaf(v0).nodeSum()).to.equal(1000n);
		expectCode(
			() => assetLeaf({ ...v0, version: 2 }),
			'ERR_ASSET_UNKNOWN_VERSION'
		);
	});
});

describe('AssetCommitment', () => {
	const g = genesis('ac');

	it('rejects mixed genesis, type, group and duplicate keys', () => {
		const a = makeAsset(g, 'k1');
		expectCode(
			() => AssetCommitment.fromAssets([]),
			CommitmentErrorCode.NoAssets
		);
		expectCode(
			() => AssetCommitment.fromAssets([a, makeAsset(genesis('other'), 'k2')]),
			CommitmentErrorCode.AssetGenesisMismatch
		);
		expectCode(
			() =>
				AssetCommitment.fromAssets([
					a,
					makeAsset(genesis('ac', AssetType.Collectible), 'k2')
				]),
			CommitmentErrorCode.AssetTypeMismatch
		);
		expectCode(
			() =>
				AssetCommitment.fromAssets([
					a,
					makeAsset(g, 'k2', { groupKey: { groupPubKey: pubKey('g') } })
				]),
			CommitmentErrorCode.AssetGroupKeyMismatch
		);
		expectCode(
			() => AssetCommitment.fromAssets([a, { ...a, amount: 5n }]),
			CommitmentErrorCode.AssetDuplicateScriptKey
		);
	});

	it('upserts and deletes, tracking the root sum and max version', () => {
		const a = makeAsset(g, 'k1');
		const b = makeAsset(g, 'k2', { amount: 7n, version: 1 });
		const c = AssetCommitment.fromAssets([a]);
		const before = c.root();
		c.upsert(b);
		expect(c.version).to.equal(1);
		expect(c.treeRoot.nodeSum()).to.equal(1007n);
		expect(c.assets()).to.have.length(2);
		c.delete(b);
		expect(c.version).to.equal(0);
		expect(c.root()).to.deep.equal(before);
		expect(AssetCommitment.fromAssets([a, b]).root()).to.deep.equal(
			AssetCommitment.fromAssets([b, a]).root()
		);
	});

	it('binds the root to the tap key and encodes its leaf', () => {
		const a = makeAsset(g, 'k1');
		const c = AssetCommitment.fromAssets([a]);
		const { left, right } = c.treeRoot;
		const sum = Buffer.alloc(8);
		sum.writeBigUInt64BE(1000n);
		expect(c.root()).to.deep.equal(
			sha256(c.tapKey, left!.nodeHash(), right!.nodeHash(), sum)
		);
		const leaf = c.tapCommitmentLeaf();
		expect(leaf.value).to.deep.equal(
			Buffer.concat([Buffer.from([0]), c.root(), sum])
		);
		expect(leaf.nodeSum()).to.equal(1000n);
	});

	it('copies its assets, so changing a copied asset leaves the original alone', () => {
		const a = makeAsset(g, 'k1');
		a.prevWitnesses = [{ txWitness: [Buffer.from([1])] }];
		const c = AssetCommitment.fromAssets([a]);
		const root = c.root();
		const hash = Buffer.from(a.genesis.firstPrevOut.hash);
		const copy = c.copy();
		expect(copy.root()).to.deep.equal(root);
		const [copied] = copy.assets();
		expect(copied).to.deep.equal(a);
		copied.amount = 1n;
		copied.prevWitnesses[0].txWitness[0][0] = 2;
		copied.genesis.firstPrevOut.hash[0] ^= 1;
		expect(a.amount).to.equal(1000n);
		expect(a.prevWitnesses[0].txWitness[0][0]).to.equal(1);
		expect(a.genesis.firstPrevOut.hash).to.deep.equal(hash);
		expect(c.root()).to.deep.equal(root);
	});

	it('merges copies, so changing a merged asset leaves the commitment alone', () => {
		const a = makeAsset(g, 'k1');
		const b = makeAsset(g, 'k2', { amount: 7n });
		const c = AssetCommitment.fromAssets([a]);
		c.merge(AssetCommitment.fromAssets([b]));
		const root = c.root();
		const key = assetCommitmentKey(b);
		const stored = encodeAsset(c.asset(key)!);
		b.amount = 1n;
		b.scriptKey[1] ^= 1;
		b.genesis.metaHash[0] ^= 1;
		expect(encodeAsset(c.asset(key)!)).to.deep.equal(stored);
		expect(c.root()).to.deep.equal(root);
	});

	it('fails on a uint64 sum overflow', () => {
		const max = (1n << 64n) - 1n;
		const a = makeAsset(g, 'k1', { amount: max });
		expect(() =>
			AssetCommitment.fromAssets([a, makeAsset(g, 'k2', { amount: 1n })])
		).to.throw();
	});
});

const VERSIONS = [
	TapCommitmentVersion.V0,
	TapCommitmentVersion.V1,
	TapCommitmentVersion.V2
];

describe('TapCommitment', () => {
	const groupPubKey = pubKey('group');
	const assets = [
		makeAsset(genesis('x'), 'k1'),
		makeAsset(genesis('x'), 'k2', { amount: 5n, version: 1 }),
		makeAsset(genesis('y', AssetType.Collectible), 'k3'),
		makeAsset(genesis('z'), 'k4', { groupKey: { groupPubKey } }),
		makeAsset(genesis('w'), 'k5', { groupKey: { groupPubKey } })
	];

	for (const version of VERSIONS) {
		describe(`V${version}`, () => {
			const tc = TapCommitment.fromAssets(version, assets);

			it('builds the leaf script in the form of its version', () => {
				const { leafVersion, script } = tc.tapLeaf();
				expect(leafVersion).to.equal(0xc0);
				expect(script).to.have.length(73);
				expect(isTaprootAssetCommitmentScript(script)).to.equal(true);
				if (version === TapCommitmentVersion.V2) {
					expect(script.subarray(0, 32)).to.deep.equal(
						sha256(Buffer.from('taproot-assets:194243'))
					);
					expect(script[32]).to.equal(2);
				} else {
					expect(script[0]).to.equal(version);
					expect(script.subarray(1, 33)).to.deep.equal(TAPROOT_ASSETS_MARKER);
				}
				expect(script.subarray(65, 73).readBigUInt64BE(0)).to.equal(
					tc.treeRoot.nodeSum()
				);
			});

			it('gives inclusion proofs that derive the same root', () => {
				const sibling = sha256(Buffer.from('sibling'));
				for (const a of assets) {
					const { asset, proof } = tc.proof(
						tapCommitmentKey(a),
						assetCommitmentKey(a)
					);
					expect(asset).to.equal(a);
					const decoded = decodeCommitmentProof(encodeCommitmentProof(proof));
					expect(encodeCommitmentProof(decoded)).to.deep.equal(
						encodeCommitmentProof(proof)
					);
					const derived = deriveByAssetInclusion(decoded, a);
					expect(derived.version).to.equal(version);
					expect(derived.rootNode().nodeHash()).to.deep.equal(
						tc.rootNode().nodeHash()
					);
					expect(derived.tapscriptRoot(sibling)).to.deep.equal(
						tc.tapscriptRoot(sibling)
					);
				}
			});

			it('gives exclusion proofs for absent keys', () => {
				const absentInGroup = makeAsset(genesis('z'), 'absent', {
					groupKey: { groupPubKey }
				});
				const ex = tc.proof(
					tapCommitmentKey(absentInGroup),
					assetCommitmentKey(absentInGroup)
				);
				expect(ex.asset).to.equal(undefined);
				const d1 = deriveByAssetExclusion(
					decodeCommitmentProof(encodeCommitmentProof(ex.proof)),
					assetCommitmentKey(absentInGroup),
					tapCommitmentKey(absentInGroup)
				);
				expect(d1.tapscriptRoot()).to.deep.equal(tc.tapscriptRoot());

				const absent = makeAsset(genesis('absent'), 'k9');
				const ex2 = tc.proof(
					tapCommitmentKey(absent),
					assetCommitmentKey(absent)
				);
				expect(ex2.proof.assetProof).to.equal(undefined);
				const d2 = deriveByAssetCommitmentExclusion(
					decodeCommitmentProof(encodeCommitmentProof(ex2.proof)),
					tapCommitmentKey(absent)
				);
				expect(d2.tapscriptRoot()).to.deep.equal(tc.tapscriptRoot());

				// An inclusion proof of a present asset does not derive the root
				// when read as an exclusion proof.
				const inc = tc.proof(
					tapCommitmentKey(assets[0]),
					assetCommitmentKey(assets[0])
				);
				const wrong = deriveByAssetExclusion(
					inc.proof,
					assetCommitmentKey(assets[0]),
					tapCommitmentKey(assets[0])
				);
				expect(wrong.tapscriptRoot()).to.not.deep.equal(tc.tapscriptRoot());
			});
		});
	}

	it('takes the max asset version when no version is given', () => {
		expect(TapCommitment.fromAssets(undefined, [assets[0]]).version).to.equal(
			0
		);
		const tc = TapCommitment.fromAssets(undefined, assets);
		expect(tc.version).to.equal(1);
		const ac = tc.commitment(tapCommitmentKey(assets[1]))!;
		ac.delete(assets[1]);
		tc.upsert(ac);
		expect(tc.version).to.equal(0);
	});

	it('keeps V2 through upserts', () => {
		const tc = TapCommitment.fromAssets(TapCommitmentVersion.V2, [assets[0]]);
		tc.upsert(AssetCommitment.fromAssets([assets[2]]));
		expect(tc.version).to.equal(2);
	});

	it('removes an emptied asset commitment and deletes', () => {
		const tc = TapCommitment.fromAssets(undefined, [assets[0], assets[2]]);
		const only = TapCommitment.fromAssets(undefined, [assets[2]]);
		const ac = tc.commitment(tapCommitmentKey(assets[0]))!;
		ac.delete(assets[0]);
		tc.upsert(ac);
		expect(tc.tapscriptRoot()).to.deep.equal(only.tapscriptRoot());
		tc.delete(tc.commitment(tapCommitmentKey(assets[2]))!);
		expect(tc.treeRoot.nodeSum()).to.equal(0n);
	});

	it('rejects an unknown version', () => {
		expectCode(
			() => TapCommitment.fromAssets(3, assets),
			CommitmentErrorCode.InvalidTapCommitmentVersion
		);
		expectCode(
			() =>
				TapCommitment.fromRoot(
					255,
					TapCommitment.fromAssets(0, assets).treeRoot
				),
			CommitmentErrorCode.InvalidTapCommitmentVersion
		);
	});

	it('cannot produce proofs from a root alone', () => {
		const tc = TapCommitment.fromAssets(0, assets);
		const rootOnly = TapCommitment.fromRoot(0, tc.treeRoot);
		expect(rootOnly.tapscriptRoot()).to.deep.equal(tc.tapscriptRoot());
		expectCode(
			() =>
				rootOnly.proof(
					tapCommitmentKey(assets[0]),
					assetCommitmentKey(assets[0])
				),
			CommitmentErrorCode.MissingTree
		);
	});
});

describe('Go commitment_test.go fixed values', () => {
	// testTapCommitmentScript from commitment_test.go.
	const script = hex(
		'002dc2975396094e0c17f70abd43715ade3c9660f6fe22056e4f706941b8' +
			'511c4c1cfee543eac337024a6f13bb5f496e99209207a3792a74' +
			'89ccc21d4dbbe5ed180000000000001389'
	);

	it('TestIsTaprootAssetCommitmentScript', () => {
		expect(isTaprootAssetCommitmentScript(script)).to.equal(true);
		expect(
			isTaprootAssetCommitmentScript(
				sha256(Buffer.from('taproot-assets:194243'))
			)
		).to.equal(false);
	});

	it('rebuilds the V0 leaf script from its root', () => {
		const root = BranchNode.computed(script.subarray(33, 65), 0x1389n);
		expect(TapCommitment.fromRoot(0, root).tapLeaf().script).to.deep.equal(
			script
		);
	});

	it('TestAssetCommitmentNoWitness', () => {
		const prevId = {
			outPoint: { hash: sha256(Buffer.from('txid')), index: 3 },
			id: sha256(Buffer.from('txid')),
			scriptKey: Buffer.concat([Buffer.from([2]), sha256(Buffer.from('k'))])
		};
		const noWitness = makeAsset(genesis('nw'), 'k', {
			version: 1,
			prevWitnesses: [{ prevId, txWitness: [] }]
		});
		const withWitness = {
			...noWitness,
			prevWitnesses: [{ prevId, txWitness: [Buffer.from('witness')] }]
		};
		for (const version of VERSIONS) {
			const a = TapCommitment.fromAssets(version, [withWitness]);
			const b = TapCommitment.fromAssets(version, [noWitness]);
			expect(a.tapscriptRoot()).to.deep.equal(b.tapscriptRoot());
			const v0 = TapCommitment.fromAssets(version, [
				{ ...withWitness, version: 0 }
			]);
			expect(v0.tapscriptRoot()).to.not.deep.equal(a.tapscriptRoot());
		}
	});
});

describe('commitment proof codec', () => {
	const a = makeAsset(genesis('p'), 'k1');
	const tc = TapCommitment.fromAssets(undefined, [a]);
	const { proof } = tc.proof(tapCommitmentKey(a), assetCommitmentKey(a));

	it('decodes V0 to V2 and rejects later tap commitment versions', () => {
		for (const version of VERSIONS) {
			const b = encodeTaprootAssetProof({
				...proof.taprootAssetProof,
				version
			});
			expect(decodeTaprootAssetProof(b).version).to.equal(version);
		}
		for (const version of [3, 255]) {
			const b = encodeTaprootAssetProof({
				...proof.taprootAssetProof,
				version
			});
			expectCode(
				() => decodeTaprootAssetProof(b),
				CommitmentErrorCode.InvalidTapCommitmentVersion
			);
			const full = encodeCommitmentProof({
				...proof,
				taprootAssetProof: { ...proof.taprootAssetProof, version }
			});
			expectCode(
				() => decodeCommitmentProof(full),
				CommitmentErrorCode.InvalidTapCommitmentVersion
			);
			const p: CommitmentProof = {
				...proof,
				taprootAssetProof: { ...proof.taprootAssetProof, version }
			};
			expectCode(
				() => deriveByAssetInclusion(p, a),
				CommitmentErrorCode.InvalidTapCommitmentVersion
			);
			expectCode(
				() =>
					deriveByAssetCommitmentExclusion(
						{ ...p, assetProof: undefined },
						a.scriptKey.subarray(1)
					),
				CommitmentErrorCode.InvalidTapCommitmentVersion
			);
		}
	});

	it('keeps unknown odd types and rejects unknown even ones', () => {
		const odd: TlvRecord = { type: 113n, value: Buffer.from('odd') };
		const withOdd: CommitmentProof = {
			assetProof: { ...proof.assetProof!, unknownOddTypes: [odd] },
			taprootAssetProof: { ...proof.taprootAssetProof, unknownOddTypes: [odd] },
			unknownOddTypes: [odd]
		};
		const b = encodeCommitmentProof(withOdd);
		const decoded = decodeCommitmentProof(b);
		expect(decoded.unknownOddTypes).to.deep.equal([odd]);
		expect(decoded.assetProof!.unknownOddTypes).to.deep.equal([odd]);
		expect(decoded.taprootAssetProof.unknownOddTypes).to.deep.equal([odd]);
		expect(encodeCommitmentProof(decoded)).to.deep.equal(b);
		expect(b).to.not.deep.equal(encodeCommitmentProof(proof));
		expect(deriveByAssetInclusion(decoded, a).tapscriptRoot()).to.deep.equal(
			tc.tapscriptRoot()
		);

		const even = encodeTlvStream([
			...decodeTlvStream(encodeCommitmentProof(proof)),
			{ type: 114n, value: Buffer.from('even') }
		]);
		expectCode(() => decodeCommitmentProof(even), 'ERR_TLV_UNKNOWN_EVEN_TYPE');
	});

	it('binds the asset proof to the tap key', () => {
		const other = makeAsset(genesis('other'), 'k2');
		expectCode(
			() => deriveByAssetInclusion(proof, other),
			CommitmentErrorCode.TapKeyMismatch
		);
		expectCode(
			() =>
				deriveByAssetExclusion(
					proof,
					assetCommitmentKey(other),
					tapCommitmentKey(other)
				),
			CommitmentErrorCode.TapKeyMismatch
		);
		expectCode(
			() => deriveByAssetCommitmentExclusion(proof, tapCommitmentKey(other)),
			CommitmentErrorCode.InvalidAssetCommitmentExclusion
		);
		expectCode(
			() => deriveByAssetInclusion({ ...proof, assetProof: undefined }, a),
			CommitmentErrorCode.MissingAssetProof
		);
	});

	it('decodes a missing tree proof to one no derive accepts', () => {
		const bare = encodeTlvStream([
			{
				type: 2n,
				value: encodeTlvStream([{ type: 0n, value: Buffer.from([0]) }])
			}
		]);
		const p = decodeCommitmentProof(bare);
		expect(p.taprootAssetProof.proof.nodes).to.have.length(0);
		expectCode(
			() => deriveByAssetCommitmentExclusion(p, tapCommitmentKey(a)),
			'ERR_MSSMT_INVALID_PROOF_LENGTH'
		);
	});
});

describe('TapCommitment.merge', () => {
	it('stores copies, so changing the merged commitment leaves it alone', () => {
		const x = makeAsset(genesis('mx'), 'k1');
		const y = makeAsset(genesis('my'), 'k2', { amount: 5n });
		const t = TapCommitment.fromAssets(undefined, [x]);
		const other = TapCommitment.fromAssets(undefined, [y]);
		t.merge(other);
		const root = t.rootNode().nodeHash();
		const tapKey = tapCommitmentKey(y);
		const stored = encodeAsset(t.commitment(tapKey)!.assets()[0]);

		y.amount = 1n;
		y.scriptKey[1] ^= 1;
		other.commitment(tapKey)!.upsert(makeAsset(genesis('my'), 'k3'));
		expect(t.commitment(tapKey)!.assets()).to.have.length(1);
		expect(encodeAsset(t.commitment(tapKey)!.assets()[0])).to.deep.equal(
			stored
		);
		expect(t.rootNode().nodeHash()).to.deep.equal(root);
	});
});

describe('alt leaves', () => {
	const altLeaf = (seed: string): Asset =>
		makeAsset(
			{
				firstPrevOut: { hash: Buffer.alloc(32), index: 0 },
				tag: '',
				metaHash: Buffer.alloc(32),
				outputIndex: 0,
				type: 0
			},
			seed,
			{ amount: 0n, version: 0 }
		);

	it('merges into the empty genesis commitment, fetches and trims', () => {
		const a = makeAsset(genesis('alt'), 'k1');
		const tc = TapCommitment.fromAssets(TapCommitmentVersion.V2, [a]);
		const plain = tc.tapscriptRoot();
		const leaves = [altLeaf('l1'), altLeaf('l2')];
		tc.mergeAltLeaves(leaves);
		expect(tc.commitment(EMPTY_GENESIS_ID)).to.not.equal(undefined);
		expect(tc.fetchAltLeaves()).to.have.length(2);
		expect(tc.tapscriptRoot()).to.not.deep.equal(plain);
		expectCode(
			() => tc.mergeAltLeaves([altLeaf('l1')]),
			CommitmentErrorCode.DuplicateAltLeafKey
		);
		expectCode(
			() => tc.mergeAltLeaves([altLeaf('l3'), altLeaf('l3')]),
			CommitmentErrorCode.DuplicateAltLeafKey
		);
		const { commitment, altLeaves } = trimAltLeaves(tc);
		expect(altLeaves).to.have.length(2);
		expect(commitment.version).to.equal(2);
		expect(commitment.tapscriptRoot()).to.deep.equal(plain);
	});
});

describe('split commitments', () => {
	it('hashes a locator as outputIndex || assetId || xOnly(scriptKey)', () => {
		const id = sha256(Buffer.from('id'));
		const scriptKey = pubKey('s');
		const idx = Buffer.alloc(4);
		idx.writeUInt32BE(7);
		expect(
			splitLocatorHash({ outputIndex: 7, assetId: id, scriptKey, amount: 9n })
		).to.deep.equal(sha256(idx, id, scriptKey.subarray(1)));
	});

	it('builds splits whose proofs lead to the root asset', () => {
		const g = genesis('split');
		const input = makeAsset(g, 'in', { amount: 100n });
		const id = genesisId(g);
		const root = {
			outputIndex: 0,
			assetId: id,
			scriptKey: pubKey('change'),
			amount: 60n
		};
		const ext = {
			outputIndex: 1,
			assetId: id,
			scriptKey: pubKey('recv'),
			amount: 40n
		};
		const sc = newSplitCommitment(
			[
				{
					asset: input,
					outPoint: { hash: sha256(Buffer.from('tx')), index: 2 }
				}
			],
			root,
			[ext]
		);
		expect(sc.rootAsset.prevWitnesses[0].prevId!.id).to.deep.equal(id);
		expect(sc.rootAsset.splitCommitmentRoot!.sum).to.equal(100n);
		for (const s of sc.splitAssets.values()) {
			const w = s.asset.prevWitnesses[0];
			const locator = splitLocatorFromAsset(s.asset, s.outputIndex);
			const r = w.splitCommitment!.proof.root(
				splitLocatorHash(locator),
				splitCommitmentLeaf(s.asset)
			);
			expect(r.nodeHash()).to.deep.equal(
				sc.rootAsset.splitCommitmentRoot!.hash
			);
		}

		expectCode(
			() =>
				newSplitCommitment(
					[{ asset: input, outPoint: { hash: Buffer.alloc(32), index: 0 } }],
					root,
					[]
				),
			CommitmentErrorCode.InvalidSplitLocator
		);
		expectCode(
			() =>
				newSplitCommitment(
					[{ asset: input, outPoint: { hash: Buffer.alloc(32), index: 0 } }],
					root,
					[{ ...ext, amount: 39n }]
				),
			CommitmentErrorCode.InvalidSplitAmount
		);
		expectCode(
			() =>
				newSplitCommitment(
					[{ asset: input, outPoint: { hash: Buffer.alloc(32), index: 0 } }],
					{ ...root, amount: 0n },
					[{ ...ext, amount: 100n }]
				),
			CommitmentErrorCode.InvalidSplitScriptKey
		);
		expectCode(
			() =>
				newSplitCommitment(
					[{ asset: input, outPoint: { hash: Buffer.alloc(32), index: 0 } }],
					{ ...root, scriptKey: NUMS_KEY },
					[ext]
				),
			CommitmentErrorCode.NonZeroSplitAmount
		);
		expectCode(
			() =>
				newSplitCommitment(
					[{ asset: input, outPoint: { hash: Buffer.alloc(32), index: 0 } }],
					root,
					[
						{ ...ext, amount: 0n },
						{ ...ext, outputIndex: 2 }
					]
				),
			CommitmentErrorCode.ZeroSplitAmount
		);
	});

	it('shares no state with its inputs or between its assets', () => {
		const g = genesis('split');
		const id = genesisId(g);
		const input = makeAsset(g, 'in', {
			amount: 100n,
			groupKey: { groupPubKey: pubKey('group') },
			unknownOddTypes: [{ type: 101n, value: Buffer.from([1]) }]
		});
		const outPoint = { hash: sha256(Buffer.from('tx')), index: 2 };
		const sc = newSplitCommitment(
			[{ asset: input, outPoint }],
			{ outputIndex: 0, assetId: id, scriptKey: pubKey('c'), amount: 60n },
			[{ outputIndex: 1, assetId: id, scriptKey: pubKey('r'), amount: 40n }]
		);
		const snapshot = (): string[] => [
			encodeAsset(sc.rootAsset).toString('hex'),
			...[...sc.splitAssets.values()].map((s) =>
				encodeAsset(s.asset).toString('hex')
			),
			...[...sc.prevAssets.values()].map((p) =>
				encodeAsset(p.asset).toString('hex')
			)
		];
		const before = snapshot();

		input.genesis.tag = 'changed';
		input.genesis.metaHash[0] ^= 1;
		input.genesis.firstPrevOut.hash[0] ^= 1;
		input.groupKey!.groupPubKey[1] ^= 1;
		input.scriptKey[1] ^= 1;
		input.unknownOddTypes[0].value[0] = 2;
		input.unknownOddTypes.push({ type: 103n, value: Buffer.from([3]) });
		outPoint.hash[0] ^= 1;
		expect(snapshot()).to.deep.equal(before);

		const [first, second] = [...sc.splitAssets.values()].map(
			(s) => s.asset.prevWitnesses[0]
		);
		expect(first.prevId).to.not.equal(second.prevId);
		first.prevId!.id[0] = 1;
		first.splitCommitment!.rootAsset.amount = 1n;
		expect(second.prevId!.id[0]).to.equal(0);
		expect(second.splitCommitment!.rootAsset.amount).to.equal(60n);
		expect(sc.rootAsset.amount).to.equal(60n);
	});

	it('builds the same split for either parity of a locator key', () => {
		const g = genesis('split');
		const id = genesisId(g);
		const split = (prefix: number): SplitCommitment => {
			const recv = Buffer.from(pubKey('recv'));
			recv[0] = prefix;
			return newSplitCommitment(
				[
					{
						asset: makeAsset(g, 'in', { amount: 100n }),
						outPoint: { hash: Buffer.alloc(32), index: 0 }
					}
				],
				{ outputIndex: 0, assetId: id, scriptKey: pubKey('c'), amount: 60n },
				[{ outputIndex: 1, assetId: id, scriptKey: recv, amount: 40n }]
			);
		};
		expect(split(0x03).rootAsset.splitCommitmentRoot).to.deep.equal(
			split(0x02).rootAsset.splitCommitmentRoot
		);
	});
});

// The vectors' proofs are walked here record by record, without the proof
// codec, so these checks rest on the commitment code alone.

const PROOF_MAGIC = Buffer.from('TAPP');

const records = (b: Buffer): Map<bigint, Buffer> =>
	new Map(decodeTlvStream(b).map((r) => [r.type, r.value]));

/** Outputs of a serialized transaction, segwit or not. */
const txOutputs = (tx: Buffer): Buffer[] => {
	const r = new ByteReader(tx);
	r.readBytes(4);
	const varInt = (): number => {
		const n = r.readU8();
		if (n < 0xfd) return n;
		if (n === 0xfd) return r.readBytes(2).readUInt16LE(0);
		return r.readBytes(4).readUInt32LE(0);
	};
	let nIn = varInt();
	if (nIn === 0) {
		r.readU8();
		nIn = varInt();
	}
	for (let i = 0; i < nIn; i++) {
		r.readBytes(36);
		r.readBytes(varInt());
		r.readBytes(4);
	}
	const outs: Buffer[] = [];
	const nOut = varInt();
	for (let i = 0; i < nOut; i++) {
		r.readBytes(8);
		outs.push(Buffer.from(r.readBytes(varInt())));
	}
	return outs;
};

interface WalkedProof {
	asset: Asset;
	outputIndex: number;
	internalKey: Buffer;
	commitmentProof: CommitmentProof;
	siblingHash?: Buffer;
	pkScript: Buffer;
}

const walkProof = (raw: Buffer): WalkedProof | undefined => {
	expect(raw.subarray(0, 4)).to.deep.equal(PROOF_MAGIC);
	const p = records(raw.subarray(4));
	const inclusion = records(p.get(12n)!);
	const cpBytes = inclusion.get(3n);
	if (!cpBytes) return undefined;
	const cpRecords = decodeTlvStream(cpBytes);
	// Types 1 and 2 are the commitment proof proper; the proof package adds
	// the sibling preimage (5), STXO proofs (7) and spender proofs (9).
	const commitmentProof = decodeCommitmentProof(
		encodeTlvStream(cpRecords.filter((r) => r.type <= 2n))
	);
	const sibling = cpRecords.find((r) => r.type === 5n);
	const outputIndex = inclusion.get(0n)!.readUInt32BE(0);
	return {
		asset: decodeAsset(p.get(10n)!),
		outputIndex,
		internalKey: inclusion.get(2n)!,
		commitmentProof,
		siblingHash: sibling
			? tapscriptPreimageTapHash(decodeTapscriptPreimage(sibling.value))
			: undefined,
		pkScript: txOutputs(p.get(6n)!)[outputIndex]
	};
};

/**
 * Derives the anchor output key from the inclusion proof, as Go's
 * TaprootProof.DeriveByAssetInclusion does: a split asset is proven without
 * its split commitment proof, and the commitment may sit in the output as is
 * or downgraded to V0.
 */
const checkAnchor = (w: WalkedProof): void => {
	const [first] = w.asset.prevWitnesses;
	const asset =
		w.asset.prevWitnesses.length === 1 &&
		first.splitCommitment &&
		first.txWitness.length === 0
			? {
					...w.asset,
					prevWitnesses: [{ ...first, splitCommitment: undefined }]
			  }
			: w.asset;
	const tc = deriveByAssetInclusion(w.commitmentProof, asset);
	const internal = toXOnly(w.internalKey);
	const keys = [tc, tc.downgrade()].map((c) => {
		const root = c.tapscriptRoot(w.siblingHash);
		return toXOnly(
			tweakPubKey(internal, taggedHash('TapTweak', internal, root))
		).toString('hex');
	});
	expect(w.pkScript.subarray(0, 2)).to.deep.equal(Buffer.from([0x51, 0x20]));
	expect(keys).to.include(w.pkScript.subarray(2).toString('hex'));
};

/**
 * Checks every exclusion proof that carries a commitment proof: with the
 * asset's keys it must derive the key of the output it speaks of.
 */
const checkExclusions = (raw: Buffer): number => {
	const p = records(raw.subarray(4));
	const asset = decodeAsset(p.get(10n)!);
	const outs = txOutputs(p.get(6n)!);
	const ex = p.get(13n);
	if (!ex) return 0;
	const r = new ByteReader(ex);
	const n = Number(r.readBigSize());
	let checked = 0;
	for (let i = 0; i < n; i++) {
		const tp = records(r.readVarBytes());
		const cpBytes = tp.get(3n);
		if (!cpBytes) continue;
		const cpRecords = decodeTlvStream(cpBytes);
		const cp = decodeCommitmentProof(
			encodeTlvStream(cpRecords.filter((x) => x.type <= 2n))
		);
		const sibling = cpRecords.find((x) => x.type === 5n);
		const siblingHash = sibling
			? tapscriptPreimageTapHash(decodeTapscriptPreimage(sibling.value))
			: undefined;
		const tc = cp.assetProof
			? deriveByAssetExclusion(
					cp,
					assetCommitmentKey(asset),
					tapCommitmentKey(asset)
			  )
			: deriveByAssetCommitmentExclusion(cp, tapCommitmentKey(asset));
		const internal = toXOnly(tp.get(2n)!);
		const keys = [tc, tc.downgrade()].map((c) =>
			toXOnly(
				tweakPubKey(
					internal,
					taggedHash('TapTweak', internal, c.tapscriptRoot(siblingHash))
				)
			).toString('hex')
		);
		const pkScript = outs[tp.get(0n)!.readUInt32BE(0)];
		expect(keys).to.include(pkScript.subarray(2).toString('hex'));
		checked++;
	}
	r.end();
	return checked;
};

describe('commitment proofs in tapd proof vectors', () => {
	it('proof.hex: the inclusion proof derives the anchor output key', () => {
		const raw = hex(readTestdata('proof.hex').trim());
		checkAnchor(walkProof(raw)!);
		expect(checkExclusions(raw)).to.be.greaterThan(0);
	});

	const regtest = loadVectors('proof_tlv_encoding_regtest.json');
	for (const tc of regtest.valid_test_cases) {
		it(`${tc.comment}: inclusion and exclusion proofs derive output keys`, () => {
			const w = walkProof(hex(tc.expected));
			if (!w) return;
			checkAnchor(w);
			checkExclusions(hex(tc.expected));
		});
	}

	it('regtest split proof: the locator leaf proves the root split root', () => {
		const tc = regtest.valid_test_cases.find(
			(c: { comment: string }) => c.comment === 'valid regtest split proof'
		);
		const w = walkProof(hex(tc.expected))!;
		const witness = w.asset.prevWitnesses[0];
		const sc = witness.splitCommitment!;
		const locator = splitLocatorFromAsset(w.asset, w.outputIndex);
		const root = sc.proof.root(
			splitLocatorHash(locator),
			splitCommitmentLeaf(w.asset)
		);
		expect(root.nodeHash()).to.deep.equal(
			sc.rootAsset.splitCommitmentRoot!.hash
		);
		expect(root.nodeSum()).to.equal(sc.rootAsset.splitCommitmentRoot!.sum);
		expect(
			verifyMerkleProof(
				splitLocatorHash(locator),
				splitCommitmentLeaf(w.asset),
				sc.proof,
				root
			)
		).to.equal(true);
		expect(
			verifyMerkleProof(
				splitLocatorHash({ ...locator, outputIndex: locator.outputIndex + 1 }),
				splitCommitmentLeaf(w.asset),
				sc.proof,
				root
			)
		).to.equal(false);
	});
});
