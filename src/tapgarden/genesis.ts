import { TapError } from '../errors';
import { determineScriptKeyType, ScriptKeyType } from '../asset/script-key';
import { genesisId } from '../asset/genesis';
import {
	groupPubKeyFromReveal,
	newGroupKeyRevealV1,
	NonSpendLeafVersion,
	type GroupKeyReveal
} from '../asset/group-key';
import { ScriptVersionV0, type Asset, type OutPoint } from '../asset/types';
import { metaHash, type MetaReveal } from '../proof/meta';
import type { ChainLookup } from '../proof/activation';
import { SigHashType, taprootSigHash } from '../tapscript/sighash';
import {
	inputGenesisAssetPrevOut,
	virtualTx,
	virtualTxWithInput
} from '../tapscript/tx';
import { Engine } from '../vm/vm';
import { TapgardenErrorCode } from './errors';
import type {
	AssetGroupRecord,
	AssetSigner,
	KeyDescriptor,
	KeyRecord
} from './interface';
import { GroupKeyVersion } from './seedling';

/**
 * Value of the anchor output, tapd's tapsend.DummyAmtSats. tapd funds its
 * genesis transactions with the same amount.
 */
export const DUMMY_ANCHOR_VALUE = 1_000n;

export const keyRecord = (k: KeyDescriptor): KeyRecord => ({
	pubKey: k.pubKey.toString('hex'),
	family: k.locator.family,
	index: k.locator.index
});

export const keyFromRecord = (r: KeyRecord): KeyDescriptor => ({
	pubKey: Buffer.from(r.pubKey, 'hex'),
	locator: { family: r.family, index: r.index }
});

export { bip86ScriptKey } from '../asset/script-key';

/**
 * The script key type to store on a record of `a`, from the derivation the
 * record holds. A `declared` type wins, as Go's TweakedScriptKey.Type does,
 * even on a watch-only record: a Channel type cannot be inferred again.
 */
export const recordScriptKeyType = (
	a: Asset,
	scriptKeyDescriptor?: KeyRecord,
	scriptKeyTweak?: string,
	declared?: ScriptKeyType
): ScriptKeyType =>
	declared !== undefined && declared !== ScriptKeyType.Unknown
		? declared
		: determineScriptKeyType(
				{
					pubKey: a.scriptKey,
					...(scriptKeyDescriptor
						? {
								tweakedScriptKey: {
									rawKey: {
										pubKey: Buffer.from(scriptKeyDescriptor.pubKey, 'hex'),
										family: scriptKeyDescriptor.family,
										index: scriptKeyDescriptor.index
									},
									tweak: Buffer.from(scriptKeyTweak ?? '', 'hex')
								}
						  }
						: {})
				},
				a
		  );

/** How the group witness of an asset is signed. */
export interface GroupSigning {
	key: KeyDescriptor;
	singleTweak?: Buffer;
	tapscriptRoot?: Buffer;
}

/** The signing parameters every asset of a group shares. */
export const groupSigning = (g: AssetGroupRecord): GroupSigning => ({
	key: keyFromRecord(g.rawKey),
	...(g.version === GroupKeyVersion.V0
		? { singleTweak: Buffer.from(g.anchorAssetId, 'hex') }
		: {}),
	...(g.tapscriptRoot
		? { tapscriptRoot: Buffer.from(g.tapscriptRoot, 'hex') }
		: {})
});

export interface SproutParams {
	name: string;
	type: number;
	amount: bigint;
	assetVersion: number;
	meta?: MetaReveal;
	decimalDisplay: number;
	genesisPoint: OutPoint;
	anchorOutputIndex: number;
	/** The script key the asset is held at. */
	scriptKey: Buffer;
	/** Starts a new group from this key, committing to `tapscriptRoot` if set. */
	newGroup?: { key: KeyDescriptor; version: number; tapscriptRoot?: Buffer };
	/** Joins this group: an existing one, or one an earlier sprout started. */
	group?: AssetGroupRecord;
}

/** A genesis asset before its group witness is signed. */
export interface Sprout {
	asset: Asset;
	signing?: GroupSigning;
	/** Set for a group anchor. */
	reveal?: GroupKeyReveal;
	/** Set for a group anchor: the group it starts. */
	newGroup?: AssetGroupRecord;
}

// A caller's root is the whole tweak of a V0 key. A V1 key always commits
// to the anchor's asset ID, so the caller's root becomes its custom subtree.
const newGroupReveal = (
	g: NonNullable<SproutParams['newGroup']>,
	assetId: Buffer
): GroupKeyReveal =>
	g.version === GroupKeyVersion.V0
		? {
				version: 0,
				rawKey: g.key.pubKey,
				tapscriptRoot: g.tapscriptRoot ?? Buffer.alloc(0)
		  }
		: newGroupKeyRevealV1(
				NonSpendLeafVersion.Pedersen,
				g.key.pubKey,
				assetId,
				g.tapscriptRoot
		  );

/**
 * The genesis asset of a seedling: its genesis at the batch's genesis point
 * and anchor output, its script key, the zero prev ID witness and, for a
 * grouped asset, the group key.
 */
export const sproutAsset = (p: SproutParams): Sprout => {
	const genesis = {
		firstPrevOut: p.genesisPoint,
		tag: p.name,
		metaHash: p.meta ? metaHash(p.meta) : Buffer.alloc(32),
		outputIndex: p.anchorOutputIndex,
		type: p.type
	};
	const id = genesisId(genesis);
	let group = p.group;
	let reveal: GroupKeyReveal | undefined;
	if (p.newGroup) {
		reveal = newGroupReveal(p.newGroup, id);
		group = {
			groupKey: groupPubKeyFromReveal(reveal, id).toString('hex'),
			version: p.newGroup.version,
			rawKey: keyRecord(p.newGroup.key),
			anchorAssetId: id.toString('hex'),
			tapscriptRoot: reveal.tapscriptRoot.toString('hex'),
			...(reveal.version === 1 && reveal.customSubtreeRoot
				? { customSubtreeRoot: reveal.customSubtreeRoot.toString('hex') }
				: {}),
			anchorType: p.type,
			decimalDisplay: p.decimalDisplay
		};
	}
	const asset: Asset = {
		version: p.assetVersion,
		genesis,
		amount: p.amount,
		lockTime: 0n,
		relativeLockTime: 0n,
		prevWitnesses: [
			{
				prevId: {
					outPoint: { hash: Buffer.alloc(32), index: 0 },
					id: Buffer.alloc(32),
					scriptKey: Buffer.alloc(33)
				},
				txWitness: []
			}
		],
		scriptVersion: ScriptVersionV0,
		scriptKey: p.scriptKey,
		...(group
			? { groupKey: { groupPubKey: Buffer.from(group.groupKey, 'hex') } }
			: {}),
		unknownOddTypes: []
	};
	return {
		asset,
		...(group ? { signing: groupSigning(group) } : {}),
		...(reveal ? { reveal, newGroup: group } : {})
	};
};

/**
 * The sighash a group witness signs: input 0 of the genesis virtual
 * transaction, spending an output that pays to the group key.
 */
export const groupWitnessSigHash = (a: Asset): Buffer => {
	const { tx } = virtualTx(a, new Map());
	return taprootSigHash(
		virtualTxWithInput(tx, a.lockTime, a.relativeLockTime, 0, []),
		[inputGenesisAssetPrevOut(a)],
		0,
		SigHashType.Default
	);
};

/**
 * Signs the group witness of a genesis asset through `signer`, then runs the
 * VM on the result. A witness the VM rejects never leaves this function.
 */
export const signGroupWitness = async (
	a: Asset,
	signing: GroupSigning,
	signer: AssetSigner,
	chainLookup: ChainLookup
): Promise<Asset> => {
	const sig = await signer.signVirtualTx({
		...signing,
		sigHash: groupWitnessSigHash(a)
	});
	if (!Buffer.isBuffer(sig) || sig.length !== 64) {
		throw new TapError(
			TapgardenErrorCode.InvalidSignature,
			'expected a 64-byte schnorr signature'
		);
	}
	const signed: Asset = {
		...a,
		prevWitnesses: [{ ...a.prevWitnesses[0], txWitness: [Buffer.from(sig)] }]
	};
	await new Engine(signed, [], new Map(), { chainLookup }).execute();
	return signed;
};
