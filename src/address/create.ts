import { TapError } from '../errors';
import { parseRequestUri } from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import { genesisId } from '../asset/genesis';
import {
	AssetType,
	ScriptVersionV0,
	type Asset,
	type Genesis,
	type PrevId
} from '../asset/types';
import { ZERO_PREV_ID } from '../asset/predicates';
import {
	TapCommitment,
	TapCommitmentVersion
} from '../commitment/tap-commitment';
import {
	tapscriptPreimageTapHash,
	type TapscriptPreimage
} from '../commitment/tapscript';
import { taprootOutputKey } from '../proof/taproot';
import {
	AUTH_MAILBOX_COURIER_SCHEME,
	AddressVersion,
	type TapAddress
} from './address';
import { AddressErrorCode } from './errors';
import { isTapHrp } from './params';

/** Proof courier schemes tapd accepts in an address (Go's ValidateCourierAddress). */
export const ProofCourierScheme = {
	Hashmail: 'hashmail',
	UniverseRpc: 'universerpc',
	AuthMailboxUniverseRpc: AUTH_MAILBOX_COURIER_SCHEME
} as const;

const COURIER_SCHEMES: ReadonlySet<string> = new Set(
	Object.values(ProofCourierScheme)
);

const MAX_U64 = (1n << 64n) - 1n;

/**
 * Checks a proof courier address as Go's ValidateCourierAddress: it must
 * parse, name a port and use a known courier scheme. Returns the scheme.
 */
export const validateCourierAddress = (addr: string): string => {
	const u = parseRequestUri(addr);
	if (!u) throw new TapError(AddressErrorCode.InvalidProofCourierAddr, addr);
	if (u.port === '') {
		throw new TapError(AddressErrorCode.MissingProofCourierPort, addr);
	}
	if (!COURIER_SCHEMES.has(u.scheme)) {
		throw new TapError(AddressErrorCode.UnknownProofCourierProtocol, u.scheme);
	}
	return u.scheme;
};

export interface NewAddressParams {
	/** Defaults to V1, tapd's default. */
	version?: number;
	/** Network HRP, e.g. `taprt` for regtest. */
	hrp: string;
	/** The full genesis: the output commitment covers it, not just its ID. */
	genesis: Genesis;
	/** 33-byte tweaked group key, for a grouped asset. */
	groupKey?: Buffer;
	/** 33-byte script key the receiver controls. */
	scriptKey: Buffer;
	/** 33-byte internal key of the receiver's anchor output. */
	internalKey: Buffer;
	tapscriptSibling?: TapscriptPreimage;
	amount: bigint;
	/** Asset version the sender must create. Defaults to V0. */
	assetVersion?: number;
	proofCourierAddr: string;
}

/**
 * Creates an address after checking that the amount fits the asset type,
 * that the version, HRP and keys are valid, and that a V2 address uses the
 * auth mailbox courier. A V2 address for a grouped asset names only the
 * group, so its asset ID is zero.
 *
 * Two checks differ from Go's address.New. This one also runs
 * validateCourierAddress, which New does not, so the address never names a
 * courier tapd cannot use. New also refuses a group key without a group
 * witness; this takes no witness, because the encoded address has no field
 * for one.
 */
export const newAddress = (p: NewAddressParams): TapAddress => {
	const version = p.version ?? AddressVersion.V1;
	if (p.amount < 0n || p.amount > MAX_U64) {
		throw new TapError(AddressErrorCode.InvalidAmount, `${p.amount}`);
	}
	switch (p.genesis.type) {
		case AssetType.Collectible:
			if (p.amount !== 1n) {
				throw new TapError(AddressErrorCode.InvalidAmountCollectible);
			}
			break;
		case AssetType.Normal:
			if (p.amount === 0n && version !== AddressVersion.V2) {
				throw new TapError(AddressErrorCode.InvalidAmountNormal);
			}
			break;
		default:
			throw new TapError(
				AddressErrorCode.UnsupportedAssetType,
				`${p.genesis.type}`
			);
	}
	if (
		version !== AddressVersion.V0 &&
		version !== AddressVersion.V1 &&
		version !== AddressVersion.V2
	) {
		throw new TapError(AddressErrorCode.UnknownVersion, `${version}`);
	}
	if (!isTapHrp(p.hrp)) {
		throw new TapError(AddressErrorCode.UnsupportedHrp, p.hrp);
	}
	const scheme = validateCourierAddress(p.proofCourierAddr);
	if (version === AddressVersion.V2 && scheme !== AUTH_MAILBOX_COURIER_SCHEME) {
		throw new TapError(
			AddressErrorCode.InvalidProofCourierAddr,
			'V2 addresses need an auth mailbox courier'
		);
	}
	// Rejects a sibling that is itself a Taproot Asset commitment.
	if (p.tapscriptSibling) tapscriptPreimageTapHash(p.tapscriptSibling);

	const groupKey = p.groupKey
		? parseCompressedPubKey(p.groupKey, 'group key')
		: undefined;
	const addr: TapAddress = {
		version,
		hrp: p.hrp,
		assetVersion: p.assetVersion ?? 0,
		assetId:
			version === AddressVersion.V2 && groupKey
				? Buffer.alloc(32)
				: genesisId(p.genesis),
		scriptKey: parseCompressedPubKey(p.scriptKey, 'script key'),
		internalKey: parseCompressedPubKey(p.internalKey, 'internal key'),
		amount: p.amount,
		proofCourierAddr: p.proofCourierAddr,
		unknownOddTypes: []
	};
	// Optional fields stay absent, as decodeAddress leaves them.
	if (groupKey) addr.groupKey = groupKey;
	if (p.tapscriptSibling) addr.tapscriptSibling = p.tapscriptSibling;
	return addr;
};

/** Go's address.CommitmentVersion: V0 picks by asset version, later ones use V2. */
export const addressCommitmentVersion = (
	version: number
): number | undefined =>
	version === AddressVersion.V0 ? undefined : TapCommitmentVersion.V2;

// A fresh zero prev ID. ZERO_PREV_ID is shared and frozen only at its top
// level, so a spread would still hand out its outpoint and buffers.
const zeroPrevId = (): PrevId => ({
	outPoint: {
		hash: Buffer.from(ZERO_PREV_ID.outPoint.hash),
		index: ZERO_PREV_ID.outPoint.index
	},
	id: Buffer.from(ZERO_PREV_ID.id),
	scriptKey: Buffer.from(ZERO_PREV_ID.scriptKey)
});

/**
 * The asset a send to `addr` commits in the receiver's output. A send to an
 * address always splits (a full-value send leaves a tombstone), and the split
 * witness is trimmed before committing, so the asset carries one witness with
 * a zero prev ID and nothing else.
 */
export const addressAsset = (addr: TapAddress, genesis: Genesis): Asset => {
	if (addr.version === AddressVersion.V2) {
		throw new TapError(AddressErrorCode.NoFixedOutput);
	}
	if (!genesisId(genesis).equals(addr.assetId)) {
		throw new TapError(AddressErrorCode.GenesisMismatch);
	}
	return {
		version: addr.assetVersion,
		genesis,
		amount: addr.amount,
		lockTime: 0n,
		relativeLockTime: 0n,
		prevWitnesses: [{ prevId: zeroPrevId(), txWitness: [] }],
		scriptVersion: ScriptVersionV0,
		// Go's asset.NewScriptKey keeps only the x coordinate, so the sender
		// commits the even form of the address's key.
		scriptKey: Buffer.concat([Buffer.from([0x02]), addr.scriptKey.subarray(1)]),
		groupKey: addr.groupKey ? { groupPubKey: addr.groupKey } : undefined,
		unknownOddTypes: []
	};
};

/** The tap commitment a send to `addr` creates in the receiver's output. */
export const addressTapCommitment = (
	addr: TapAddress,
	genesis: Genesis
): TapCommitment =>
	TapCommitment.fromAssets(addressCommitmentVersion(addr.version), [
		addressAsset(addr, genesis)
	]);

/**
 * The output key (0x02 || x) of the anchor output a send to `addr` creates,
 * which a receiver watches for. Go's Tap.TaprootOutputKey.
 */
export const addressTaprootOutputKey = (
	addr: TapAddress,
	genesis: Genesis
): Buffer => {
	const c = addressTapCommitment(addr, genesis);
	const sibling = addr.tapscriptSibling
		? tapscriptPreimageTapHash(addr.tapscriptSibling)
		: undefined;
	return taprootOutputKey(addr.internalKey, c.tapscriptRoot(sibling));
};

/** The P2TR pkScript of the anchor output a send to `addr` creates. */
export const addressPkScript = (addr: TapAddress, genesis: Genesis): Buffer =>
	Buffer.concat([
		Buffer.from([0x51, 0x20]),
		addressTaprootOutputKey(addr, genesis).subarray(1)
	]);
