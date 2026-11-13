import { AddressErrorCode, isTapHrp, type TapAddress } from '../../src/address';
import {
	tapscriptPreimageTapHash,
	decodeTapscriptPreimage
} from '../../src/commitment';
import { parseCompressedPubKey } from '../../src/crypto/keys';
import { TapError, type TapErrorCode } from '../../src/errors';

/** One address in the JSON form Go's address.TestAddress marshals to. */
export interface TestAddress {
	version?: number;
	chain_params_hrp?: string;
	asset_version?: number;
	asset_id?: string;
	group_key?: string;
	script_key?: string;
	internal_key?: string;
	tapscript_sibling?: string;
	amount?: number | string;
	proof_courier_addr?: string;
	/** Type (decimal string) to base64 value, as Go's json encodes tlv.TypeMap. */
	unknown_odd_types?: Record<string, string> | null;
}

const HEX_COMPRESSED_PUBKEY_LEN = 66;

const fail = (code: TapErrorCode, msg?: string): never => {
	throw new TapError(code, msg);
};

/**
 * Port of Go's TestAddress.ToAddress. The checks run in the same order, so
 * each error vector trips the check it was written for.
 */
export const toAddress = (ta: TestAddress): TapAddress => {
	const hrp = ta.chain_params_hrp ?? '';
	const assetId = ta.asset_id ?? '';
	const groupKey = ta.group_key ?? '';
	const scriptKey = ta.script_key ?? '';
	const internalKey = ta.internal_key ?? '';

	if (hrp === '') fail(AddressErrorCode.MissingHrp);
	if (!isTapHrp(hrp)) fail(AddressErrorCode.UnsupportedHrp, hrp);
	if (assetId === '' && groupKey === '') {
		fail(AddressErrorCode.MissingAssetIdOrGroupKey);
	}
	if (scriptKey === '') fail(AddressErrorCode.MissingScriptKey);
	if (scriptKey.length !== HEX_COMPRESSED_PUBKEY_LEN) {
		fail(AddressErrorCode.InvalidScriptKeyLength);
	}
	if (internalKey === '') fail(AddressErrorCode.MissingInternalKey);
	if (internalKey.length !== HEX_COMPRESSED_PUBKEY_LEN) {
		fail(AddressErrorCode.InvalidInternalKeyLength);
	}
	if (groupKey !== '' && groupKey.length !== HEX_COMPRESSED_PUBKEY_LEN) {
		fail(AddressErrorCode.InvalidGroupKeyLength);
	}

	const id = Buffer.alloc(32);
	const idBytes = Buffer.from(assetId, 'hex');
	if (idBytes.length > 32) fail(AddressErrorCode.InvalidAssetIdLength);
	idBytes.copy(id);

	const a: TapAddress = {
		version: ta.version ?? 0,
		hrp,
		assetVersion: ta.asset_version ?? 0,
		assetId: id,
		scriptKey: parseCompressedPubKey(
			Buffer.from(scriptKey, 'hex'),
			'script key'
		),
		internalKey: parseCompressedPubKey(
			Buffer.from(internalKey, 'hex'),
			'internal key'
		),
		amount: BigInt(ta.amount ?? 0),
		proofCourierAddr: ta.proof_courier_addr ?? '',
		unknownOddTypes: Object.entries(ta.unknown_odd_types ?? {})
			.map(([k, v]) => ({ type: BigInt(k), value: Buffer.from(v, 'base64') }))
			.sort((x, y) => (x.type < y.type ? -1 : 1))
	};
	if (groupKey !== '') {
		a.groupKey = parseCompressedPubKey(
			Buffer.from(groupKey, 'hex'),
			'group key'
		);
	}
	if (ta.tapscript_sibling) {
		const sibling = decodeTapscriptPreimage(
			Buffer.from(ta.tapscript_sibling, 'hex')
		);
		tapscriptPreimageTapHash(sibling);
		a.tapscriptSibling = sibling;
	}
	return a;
};
