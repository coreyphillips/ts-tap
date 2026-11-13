import { expect } from 'chai';
import {
	decodeAltLeaves,
	encodeAltLeaf,
	encodeAltLeaves,
	newAltLeaf,
	validateAltLeaf,
	validateAltLeaves
} from '../../src/asset/alt-leaf';
import { deriveBurnKey } from '../../src/asset/burn';
import { encodeAsset, encodeGenesis } from '../../src/asset/codec';
import {
	assetCommitmentKey,
	tapCommitmentKey
} from '../../src/asset/commitment';
import { AssetErrorCode } from '../../src/asset/errors';
import { genesisId } from '../../src/asset/genesis';
import {
	decodeGroupKeyReveal,
	encodeGroupKeyReveal,
	groupKeyTapscriptRoot,
	groupPubKeyFromReveal,
	newGroupKeyRevealV1,
	NonSpendLeafVersion,
	nonSpendableScript,
	type GroupKeyReveal
} from '../../src/asset/group-key';
import {
	EMPTY_GENESIS,
	isGenesisAsset,
	isTransferRoot,
	validateAsset,
	validateAssetName,
	ZERO_PREV_ID
} from '../../src/asset/predicates';
import {
	collectSpenders,
	collectSTXO,
	deriveSpenderKey,
	makeSpenderAsset,
	makeSpentAsset
} from '../../src/asset/spender';
import { AssetType, type Asset, type PrevId } from '../../src/asset/types';
import { ecc } from '../../src/crypto/keys';
import {
	deriveChildPubKey,
	pedersenCommit,
	TAPROOT_NUMS_KEY,
	verifyPedersenCommitment
} from '../../src/crypto/pedersen';
import { decodeTlvStream, EncodingErrorCode, sha256 } from '../../src/encoding';
import { isTapError, type TapErrorCode } from '../../src/errors';
import { hex, loadVectors, readTestdata } from '../helpers';
import { assetFromVector } from '../vectors/asset_vector_helpers';

const expectCode = (fn: () => unknown, code: TapErrorCode): void => {
	try {
		fn();
	} catch (e) {
		expect(isTapError(e, code), String(e)).to.equal(true);
		return;
	}
	expect.fail(`expected ${code}`);
};

const key = (i: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, i), true)!);

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const base58Decode = (s: string): Buffer => {
	let n = 0n;
	for (const c of s) n = n * 58n + BigInt(BASE58.indexOf(c));
	return Buffer.from(n.toString(16).padStart(164, '0'), 'hex');
};
const parseXpub = (s: string): { chainCode: Buffer; key: Buffer } => {
	const b = base58Decode(s);
	return { chainCode: b.subarray(13, 45), key: b.subarray(45, 78) };
};

describe('asset predicates and validation', () => {
	const vectors = loadVectors('proof_tlv_encoding_generated.json');
	const assets: Asset[] = vectors.valid_test_cases.map(
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(c: any) => assetFromVector(c.proof.asset)
	);

	it('generated genesis proofs carry valid genesis assets', () => {
		for (const a of assets) {
			expect(isGenesisAsset(a)).to.equal(true);
			expect(isTransferRoot(a)).to.equal(false);
			validateAsset(a);
		}
	});

	it('rejects a genesis collectible with an amount other than 1', () => {
		const a = assets.find((x) => x.genesis.type === AssetType.Collectible)!;
		expectCode(
			() => validateAsset({ ...a, amount: 2n }),
			AssetErrorCode.InvalidCollectibleAmount
		);
		expectCode(
			() => validateAsset({ ...a, scriptVersion: 1 }),
			AssetErrorCode.UnknownScriptVersion
		);
		expectCode(
			() => validateAsset({ ...a, genesis: { ...a.genesis, type: 2 } }),
			AssetErrorCode.UnknownAssetType
		);
	});

	// Go's TestValidateAssetName.
	it('validates asset names', () => {
		for (const n of [
			'a name with spaces',
			'ABC',
			'1234',
			'Name 1234',
			'日本語',
			'⌘'
		]) {
			validateAssetName(n);
		}
		for (const n of [
			'   ',
			'',
			'asdasdasdasdasdasdasdasdasdasdasdasdasdasdasdasdasdasdadasdasdada',
			'tab\ttab',
			'newline\nnewline'
		]) {
			expectCode(() => validateAssetName(n), AssetErrorCode.InvalidAssetName);
		}
	});
});

describe('group key reveals', () => {
	const vectors = loadVectors('proof_tlv_encoding_generated.json');

	it('V0 reveals in the generated vectors derive the asset group key', () => {
		let n = 0;
		for (const c of vectors.valid_test_cases) {
			const gkr = c.proof.group_key_reveal;
			if (!gkr) continue;
			const a = assetFromVector(c.proof.asset);
			const r: GroupKeyReveal = {
				version: 0,
				rawKey: hex(gkr.raw_key),
				tapscriptRoot: hex(gkr.tapscript_root)
			};
			const enc = encodeGroupKeyReveal(r);
			expect(decodeGroupKeyReveal(enc)).to.deep.equal(r);
			expect(
				groupPubKeyFromReveal(r, genesisId(a.genesis)).toString('hex')
			).to.equal(a.groupKey!.groupPubKey.toString('hex'));
			n++;
		}
		expect(n).to.equal(14);
	});

	it('encodes a V0 reveal only with an empty or 32-byte tapscript root', () => {
		for (const len of [0, 32]) {
			const r: GroupKeyReveal = {
				version: 0,
				rawKey: key(7),
				tapscriptRoot: Buffer.alloc(len, 1)
			};
			expect(decodeGroupKeyReveal(encodeGroupKeyReveal(r))).to.deep.equal(r);
		}
		for (const len of [1, 31, 33, 64]) {
			expectCode(
				() =>
					encodeGroupKeyReveal({
						version: 0,
						rawKey: key(7),
						tapscriptRoot: Buffer.alloc(len, 1)
					}),
				AssetErrorCode.InvalidGroupKeyReveal
			);
		}
	});

	it('V1 reveals of both leaf versions round-trip and derive a key', () => {
		const id = sha256(Buffer.from('asset id'));
		for (const v of [
			NonSpendLeafVersion.OpReturn,
			NonSpendLeafVersion.Pedersen
		]) {
			for (const custom of [undefined, sha256(Buffer.from('custom'))]) {
				const r = newGroupKeyRevealV1(v, key(7), id, custom);
				const enc = encodeGroupKeyReveal(r);
				expect(enc.length).to.be.greaterThan(65);
				const dec = decodeGroupKeyReveal(enc);
				expect(dec).to.deep.equal(r);
				expect(encodeGroupKeyReveal(dec).equals(enc)).to.equal(true);
				const gk = groupPubKeyFromReveal(dec, id);
				expect(ecc.isPoint(gk)).to.equal(true);
				expectCode(
					() => groupPubKeyFromReveal(dec, sha256(Buffer.from('other'))),
					AssetErrorCode.GroupKeyRevealRootMismatch
				);
			}
		}
	});

	it('builds the non-spendable leaf scripts', () => {
		const id = Buffer.alloc(32, 0xab);
		expect(
			nonSpendableScript(NonSpendLeafVersion.OpReturn).toString('hex')
		).to.equal('6a');
		expect(
			nonSpendableScript(NonSpendLeafVersion.OpReturn, id).toString('hex')
		).to.equal('6a20' + id.toString('hex'));
		const p = nonSpendableScript(NonSpendLeafVersion.Pedersen, id);
		expect(p.length).to.equal(34);
		expect(p[0]).to.equal(0x20);
		expect(p[33]).to.equal(0xac);
		expectCode(
			() => nonSpendableScript(3, id),
			AssetErrorCode.UnknownNonSpendLeafVersion
		);
		const { root } = groupKeyTapscriptRoot(NonSpendLeafVersion.OpReturn, id);
		expect(root.length).to.equal(32);
	});

	it('rejects a too-short V0 reveal', () => {
		expectCode(
			() => decodeGroupKeyReveal(Buffer.alloc(32)),
			AssetErrorCode.InvalidGroupKeyReveal
		);
	});
});

describe('pedersen commitments and xpub derivation', () => {
	it('commits to msg·G + NUMS without a mask', () => {
		expect(
			pedersenCommit({ msg: Buffer.alloc(32) }).equals(TAPROOT_NUMS_KEY)
		).to.equal(true);
		const msg = Buffer.alloc(32, 3);
		const c = pedersenCommit({ msg });
		const expected = Buffer.from(
			ecc.pointAdd(ecc.pointFromScalar(msg, true)!, TAPROOT_NUMS_KEY, true)!
		);
		expect(c.equals(expected)).to.equal(true);
		expect(verifyPedersenCommitment(c, { msg })).to.equal(true);
		expect(
			pedersenCommit({ msg, mask: Buffer.alloc(32) }).equals(
				Buffer.from(ecc.pointFromScalar(msg, true)!)
			)
		).to.equal(true);
	});

	// BIP 32 test vector 2: m to m/0, derived from the public key alone.
	it('derives a BIP 32 public child', () => {
		const m = parseXpub(
			'xpub661MyMwAqRbcFW31YEwpkMuc5THy2PSt5bDMsktWQcFF8syAmRUapSCGu8ED9W6oDMSgv6Zz8idoc4a6mr8BDzTJY47LJhkJ8UB7WEGuduB'
		);
		const m0 = parseXpub(
			'xpub69H7F5d8KSRgmmdJg2KhpAK8SR3DjMwAdkxj3ZuxV27CprR9LgpeyGmXUbC6wb7ERfvrnKZjXoUmmDznezpbZb7ap6r1D3tgFxHmwMkQTPH'
		);
		const child = deriveChildPubKey(
			{
				version: Buffer.from('0488b21e', 'hex'),
				depth: 0,
				parentFingerprint: Buffer.alloc(4),
				childNumber: 0,
				chainCode: m.chainCode,
				key: m.key
			},
			0
		);
		expect(child.key.toString('hex')).to.equal(m0.key.toString('hex'));
		expect(child.chainCode.toString('hex')).to.equal(
			m0.chainCode.toString('hex')
		);
		expect(child.parentFingerprint.toString('hex')).to.equal('bd16bee5');
	});
});

describe('alt leaves', () => {
	it('round-trips the alt leaves record of proof.hex', () => {
		const proof = hex(readTestdata('proof.hex').trim());
		const rec = decodeTlvStream(proof.subarray(4)).find((r) => r.type === 27n);
		const leaves = decodeAltLeaves(rec!.value);
		expect(leaves.length).to.be.greaterThan(0);
		validateAltLeaves(leaves);
		expect(encodeAltLeaves(leaves).equals(rec!.value)).to.equal(true);
	});

	it('round-trips alt leaves and rejects duplicates', () => {
		const a = newAltLeaf(key(1));
		const b = newAltLeaf(key(2), 0, [
			{ txWitness: [Buffer.from('ab', 'hex')] }
		]);
		b.unknownOddTypes = [{ type: 33n, value: Buffer.from('ff', 'hex') }];
		validateAltLeaves([a, b]);
		const enc = encodeAltLeaves([a, b]);
		const dec = decodeAltLeaves(enc);
		expect(dec).to.deep.equal([a, b]);
		expect(encodeAltLeaves(dec).equals(enc)).to.equal(true);

		expectCode(
			() => encodeAltLeaves([a, a]),
			AssetErrorCode.DuplicateScriptKeys
		);
		expectCode(
			() => validateAltLeaves([a, a]),
			AssetErrorCode.DuplicateAltLeafKey
		);
		const dup = Buffer.concat([
			Buffer.from([2]),
			enc.subarray(1, 1 + 1 + enc[1]),
			enc.subarray(1, 1 + 1 + enc[1])
		]);
		expectCode(() => decodeAltLeaves(dup), AssetErrorCode.DuplicateScriptKeys);
		expectCode(
			() => decodeAltLeaves(Buffer.from([5, 0])),
			AssetErrorCode.TooManyInputs
		);
	});

	it('rejects a script version or output index that is not an integer', () => {
		const a = newAltLeaf(key(1));
		for (const v of [NaN, 1.5, -1, 0x10000]) {
			expectCode(
				() => encodeAltLeaf({ ...a, scriptVersion: v }),
				EncodingErrorCode.IntegerOverflow
			);
			expectCode(
				() => encodeAsset({ ...a, scriptVersion: v }),
				EncodingErrorCode.IntegerOverflow
			);
		}
		for (const v of [NaN, 1.7, -1, 2 ** 32]) {
			expectCode(
				() => encodeGenesis({ ...a.genesis, outputIndex: v }),
				EncodingErrorCode.IntegerOverflow
			);
		}
	});

	it('rejects alt leaves that look like assets', () => {
		const a = newAltLeaf(key(1));
		expectCode(
			() => validateAltLeaf({ ...a, amount: 1n }),
			AssetErrorCode.InvalidAltLeaf
		);
		expectCode(
			() => validateAltLeaf({ ...a, version: 1 }),
			AssetErrorCode.InvalidAltLeaf
		);
		expectCode(
			() => validateAltLeaf({ ...a, groupKey: { groupPubKey: key(3) } }),
			AssetErrorCode.InvalidAltLeaf
		);
		expectCode(
			() => validateAltLeaf({ ...a, genesis: { ...EMPTY_GENESIS, tag: 'x' } }),
			AssetErrorCode.InvalidAltLeaf
		);
	});
});

describe('STXO and spender leaves', () => {
	// Go's TestDeriveSpenderKey.
	it('derives the spender key vectors', () => {
		const empty: PrevId = ZERO_PREV_ID as PrevId;
		expect(deriveSpenderKey(empty).toString('hex')).to.equal(
			'0205e57c33df19e0e78cf6ede1198aec52e64b190c9624eb9ab9ee06cf8fb9aaca'
		);
		const pad = (b: number[], n: number): Buffer => {
			const out = Buffer.alloc(n);
			Buffer.from(b).copy(out);
			return out;
		};
		const dummy: PrevId = {
			outPoint: { hash: pad([0x77, 0x88, 0x99, 0xaa], 32), index: 123 },
			id: pad([1, 2, 3, 4], 32),
			scriptKey: pad([2, 3, 4, 5], 33)
		};
		const k = deriveSpenderKey(dummy);
		expect(k.toString('hex')).to.equal(
			'025f3863d541fc850271a192c25c890219f80c7032b485cff127fce6d2bb48ca24'
		);
		expect(k.equals(deriveBurnKey(dummy))).to.equal(false);
	});

	it('builds STXO and spender leaves for a transfer root', () => {
		const prevId: PrevId = {
			outPoint: { hash: Buffer.alloc(32, 9), index: 1 },
			id: Buffer.alloc(32, 8),
			scriptKey: key(4)
		};
		const spender: Asset = {
			...newAltLeaf(key(5)),
			genesis: {
				...EMPTY_GENESIS,
				tag: 'x',
				firstPrevOut: { hash: Buffer.alloc(32, 1), index: 0 }
			},
			amount: 10n,
			prevWitnesses: [{ prevId, txWitness: [Buffer.alloc(64)] }]
		};
		expect(isTransferRoot(spender)).to.equal(true);

		const stxo = collectSTXO(spender);
		expect(stxo).to.have.length(1);
		expect(stxo[0].scriptKey.equals(deriveBurnKey(prevId))).to.equal(true);
		expect(makeSpentAsset(spender.prevWitnesses[0])).to.deep.equal(stxo[0]);

		const spenders = collectSpenders(spender);
		expect(spenders).to.have.length(1);
		const leaf = makeSpenderAsset(spender.prevWitnesses[0], spender);
		expect(spenders[0]).to.deep.equal(leaf);
		expect(leaf.scriptKey.equals(deriveSpenderKey(prevId))).to.equal(true);
		expect(leaf.prevWitnesses[0].txWitness[0].toString('hex')).to.equal(
			sha256(tapCommitmentKey(spender), assetCommitmentKey(spender)).toString(
				'hex'
			)
		);
		validateAltLeaves([stxo[0], leaf]);
		expect(decodeAltLeaves(encodeAltLeaves([stxo[0], leaf]))).to.deep.equal([
			stxo[0],
			leaf
		]);

		const genesis: Asset = {
			...spender,
			prevWitnesses: [{ prevId: ZERO_PREV_ID as PrevId, txWitness: [] }]
		};
		expect(collectSTXO(genesis)).to.deep.equal([]);
		expect(collectSpenders(genesis)).to.deep.equal([]);
	});
});
