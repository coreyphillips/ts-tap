import { expect } from 'chai';
import {
	AssetType,
	bip86ScriptKey,
	deriveBurnKey,
	deriveUniqueScriptKey,
	determineScriptKeyType,
	genesisId,
	groupKeyFromReveal,
	groupPubKeyFromReveal,
	newGroupKeyRevealV1,
	NonSpendLeafVersion,
	NUMS_KEY,
	ScriptKeyType,
	ScriptVersionV0,
	uniqueScriptKeyTweak,
	type Asset,
	type RawKeyDescriptor
} from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import { recordScriptKeyType } from '../../src/tapgarden';

const pub = (b: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, b), true) as Uint8Array);

const raw: RawKeyDescriptor = { pubKey: pub(7), family: 212, index: 3 };

const asset = (scriptKey: Buffer): Asset => ({
	version: 1,
	genesis: {
		firstPrevOut: { hash: Buffer.alloc(32, 1), index: 0 },
		tag: 'kind',
		metaHash: Buffer.alloc(32),
		outputIndex: 0,
		type: AssetType.Normal
	},
	amount: 10n,
	lockTime: 0n,
	relativeLockTime: 0n,
	prevWitnesses: [
		{
			prevId: {
				outPoint: { hash: Buffer.alloc(32, 2), index: 1 },
				id: Buffer.alloc(32, 3),
				scriptKey: pub(4)
			},
			txWitness: [Buffer.alloc(64)]
		}
	],
	scriptVersion: ScriptVersionV0,
	scriptKey,
	unknownOddTypes: []
});

describe('determineScriptKeyType', () => {
	it('Unknown: a bare key with no derivation', () => {
		expect(determineScriptKeyType({ pubKey: pub(9) })).equal(
			ScriptKeyType.Unknown
		);
		expect(determineScriptKeyType({ pubKey: pub(9) }, asset(pub(9)))).equal(
			ScriptKeyType.Unknown
		);
	});
	it('Bip86: a derivation with no tweak', () => {
		const pubKey = bip86ScriptKey(raw.pubKey);
		expect(
			determineScriptKeyType({
				pubKey,
				tweakedScriptKey: { rawKey: raw, tweak: Buffer.alloc(0) }
			})
		).equal(ScriptKeyType.Bip86);
	});
	it('ScriptPathExternal: a derivation with a tapscript root', () => {
		expect(
			determineScriptKeyType(
				{
					pubKey: pub(9),
					tweakedScriptKey: { rawKey: raw, tweak: Buffer.alloc(32, 5) }
				},
				asset(pub(9))
			)
		).equal(ScriptKeyType.ScriptPathExternal);
	});
	it('Burn: the burn key of the first input', () => {
		const a = asset(Buffer.alloc(33));
		a.scriptKey = deriveBurnKey(a.prevWitnesses[0].prevId!);
		expect(determineScriptKeyType({ pubKey: a.scriptKey }, a)).equal(
			ScriptKeyType.Burn
		);
		// Without the asset there is no input to check against.
		expect(determineScriptKeyType({ pubKey: a.scriptKey })).equal(
			ScriptKeyType.Unknown
		);
	});
	it('Tombstone: the NUMS key', () => {
		expect(determineScriptKeyType({ pubKey: NUMS_KEY })).equal(
			ScriptKeyType.Tombstone
		);
	});
	it('Channel: only when declared, never guessed', () => {
		expect(
			determineScriptKeyType({
				pubKey: pub(9),
				tweakedScriptKey: {
					rawKey: raw,
					tweak: Buffer.alloc(32, 5),
					type: ScriptKeyType.Channel
				}
			})
		).equal(ScriptKeyType.Channel);
	});
	it('UniquePedersen: a V2 key for the asset ID', () => {
		const a = asset(Buffer.alloc(33));
		const id = genesisId(a.genesis);
		a.scriptKey = deriveUniqueScriptKey(raw.pubKey, id);
		const key = {
			pubKey: a.scriptKey,
			tweakedScriptKey: { rawKey: raw, tweak: uniqueScriptKeyTweak(id) }
		};
		expect(determineScriptKeyType(key, a)).equal(ScriptKeyType.UniquePedersen);
		// Without the asset ID it is just a script path key.
		expect(determineScriptKeyType(key)).equal(ScriptKeyType.ScriptPathExternal);
	});
	it('a declared type wins over what the key looks like', () => {
		expect(
			determineScriptKeyType({
				pubKey: NUMS_KEY,
				tweakedScriptKey: {
					rawKey: raw,
					tweak: Buffer.alloc(0),
					type: ScriptKeyType.ScriptPathExternal
				}
			})
		).equal(ScriptKeyType.ScriptPathExternal);
	});

	it('keeps a declared type on a record with no derivation', () => {
		expect(
			recordScriptKeyType(
				asset(bip86ScriptKey(raw.pubKey)),
				undefined,
				undefined,
				ScriptKeyType.Channel
			)
		).equal(ScriptKeyType.Channel);
	});
});

describe('groupKeyFromReveal', () => {
	it('carries the reveal version, raw key and roots', () => {
		const id = Buffer.alloc(32, 8);
		const custom = Buffer.alloc(32, 6);
		const reveal = newGroupKeyRevealV1(
			NonSpendLeafVersion.OpReturn,
			raw.pubKey,
			id,
			custom
		);
		const g = groupKeyFromReveal(reveal, id);
		expect(g.groupPubKey).deep.equal(groupPubKeyFromReveal(reveal, id));
		expect(g.version).equal(1);
		expect(g.rawKey).deep.equal(raw.pubKey);
		expect(g.tapscriptRoot).deep.equal(reveal.tapscriptRoot);
		expect(g.customSubtreeRoot).deep.equal(custom);
	});
});
