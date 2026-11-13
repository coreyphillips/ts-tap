import { encodeTapscriptPreimage } from '../commitment/tapscript';
import { NUMS_KEY } from '../asset/burn';
import { assetId } from '../asset/commitment';
import { newAltLeaf } from '../asset/alt-leaf';
import { bip86ScriptKey, deriveUniqueScriptKey } from '../asset/script-key';
import { proofOutPoint } from '../proof/proof';
import { encodePrevId } from '../asset/codec';
import { TapError } from '../errors';
import { ecc } from '../crypto/keys';
import {
	toPsbtKeyDescriptor,
	type KeyDescriptor,
	type KeyRing
} from '../keychain';
import type { Proof } from '../proof/proof';
import {
	bip32DerivationFromKeyDesc,
	hdCoinType,
	type TweakedScriptKey,
	type VOutput,
	type VOutputScriptKey,
	type VPacket
} from '../tappsbt/interface';
import { setAnchorInternalKey, setInputAsset } from '../tappsbt/create';
import { TAPROOT_ASSETS_KEY_FAMILY } from '../tapgarden/interface';
import {
	AllocationErrorCode,
	allocationsFromTemplate,
	distributeCoins
} from './allocation';
import { assertOutputAnchorsEqual } from './send';
import { TapsendErrorCode } from './errors';

/** A source of uniformly random bytes. */
export type RandomBytes = (length: number) => Uint8Array | Promise<Uint8Array>;

const defaultRandomBytes: RandomBytes = (length) => {
	const webCrypto = (
		globalThis as {
			crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array };
		}
	).crypto;
	if (!webCrypto?.getRandomValues)
		throw new TapError(
			TapsendErrorCode.InvalidAltLeaves,
			'no randomBytes configured and no global crypto.getRandomValues'
		);
	return webCrypto.getRandomValues(new Uint8Array(length));
};

/**
 * A compressed public key whose secret is discarded. Alt leaves only need a
 * key no other leaf uses, so drawing one at random leaves the key ring alone.
 */
export const randomAltLeafKey = async (
	randomBytes: RandomBytes = defaultRandomBytes
): Promise<Buffer> => {
	for (let i = 0; i < 8; i++) {
		const scalar = await randomBytes(32);
		if (scalar.length === 32 && ecc.isPrivate(scalar))
			return Buffer.from(ecc.pointFromScalar(scalar, true)!);
	}
	throw new TapError(
		TapsendErrorCode.InvalidAltLeaves,
		'randomBytes returned no valid scalar'
	);
};

export interface FundingInput {
	proof: Proof;
	scriptKey: TweakedScriptKey;
	anchorKey?: KeyDescriptor;
}

/** Bind chosen coins and all recipient fields to the asset the template requests. */
const validateFundingIdentity = (
	template: VPacket,
	inputs: readonly FundingInput[]
): void => {
	if (!inputs.length) throw new TapError(AllocationErrorCode.MissingInputs);
	const requested = template.inputs[0]?.prevId.id;
	if (!requested || requested.length !== 32)
		throw new TapError(
			AllocationErrorCode.InvalidTemplate,
			'missing asset specifier'
		);
	const zeroId = requested.equals(Buffer.alloc(32));
	if (
		!zeroId &&
		inputs.some((input) => !assetId(input.proof.asset).equals(requested))
	)
		throw new TapError(
			AllocationErrorCode.AssetSpecifierMismatch,
			'chosen inputs do not match template asset ID'
		);
	const addresses = template.outputs.filter((out) => out.address);
	if (zeroId && !addresses.length)
		throw new TapError(
			AllocationErrorCode.InvalidTemplate,
			'group funding requires an address group specifier'
		);
	for (const output of addresses) {
		const address = output.address!;
		const groupAddress =
			address.version === 2 && address.assetId.equals(Buffer.alloc(32));
		if (
			address.hrp !== template.chainParamsHrp ||
			template.version !== (address.version === 0 ? 0 : 1)
		)
			throw new TapError(
				AllocationErrorCode.InvalidTemplate,
				'address network or packet version mismatch'
			);
		if (groupAddress) {
			if (
				!address.groupKey ||
				inputs.some(
					(input) =>
						!input.proof.asset.groupKey?.groupPubKey.equals(address.groupKey!)
				)
			)
				throw new TapError(
					AllocationErrorCode.AssetSpecifierMismatch,
					'chosen inputs do not match address group'
				);
		} else if (
			inputs.some(
				(input) => !assetId(input.proof.asset).equals(address.assetId)
			)
		)
			throw new TapError(
				AllocationErrorCode.AssetSpecifierMismatch,
				'chosen inputs do not match recipient asset ID'
			);
		if (
			address.groupKey &&
			inputs.some(
				(input) =>
					!input.proof.asset.groupKey?.groupPubKey.equals(address.groupKey!)
			)
		)
			throw new TapError(
				AllocationErrorCode.AssetSpecifierMismatch,
				'recipient group mismatch'
			);
		const sibling = output.anchorOutputTapscriptSibling
			? encodeTapscriptPreimage(output.anchorOutputTapscriptSibling)
			: Buffer.alloc(0);
		const addressSibling = address.tapscriptSibling
			? encodeTapscriptPreimage(address.tapscriptSibling)
			: Buffer.alloc(0);
		if (
			!output.scriptKey.pubKey
				.subarray(1)
				.equals(address.scriptKey.subarray(1)) ||
			!output.anchorOutputInternalKey
				?.subarray(1)
				.equals(address.internalKey.subarray(1)) ||
			!sibling.equals(addressSibling) ||
			output.assetVersion !== address.assetVersion ||
			output.interactive !== (address.version === 2) ||
			(address.amount !== 0n && output.amount !== address.amount)
		)
			throw new TapError(
				AllocationErrorCode.InvalidTemplate,
				'recipient fields no longer match address'
			);
	}
};

/** Funds a template with chosen, verified inputs without holding signing keys. */
export const createFundedPacketWithInputs = async (
	template: VPacket,
	inputs: readonly FundingInput[],
	keyRing: KeyRing,
	randomBytes?: RandomBytes
): Promise<VPacket[]> => {
	validateFundingIdentity(template, inputs);
	const inputSum = inputs.reduce(
		(total, i) => total + i.proof.asset.amount,
		0n
	);
	const { allocations, interactive } = allocationsFromTemplate(
		template,
		inputSum
	);
	// Reusable addresses encode a raw receiver key. Each tranche commits a
	// unique Pedersen script root; fresh alt leaves randomize the commitment.
	for (const allocation of allocations) {
		if (allocation.address?.version !== 2) continue;
		const receiver = allocation.address.scriptKey;
		allocation.genScriptKey = (id): VOutputScriptKey => ({
			pubKey: deriveUniqueScriptKey(receiver, id)
		});
	}
	const packets = distributeCoins(
		inputs.map((i) => i.proof),
		allocations,
		template.chainParamsHrp,
		interactive,
		template.version
	);
	const selected = new Map(
		inputs.map((i) => {
			const p = i.proof;
			return [
				encodePrevId({
					outPoint: proofOutPoint(p),
					id: assetId(p.asset),
					scriptKey: p.asset.scriptKey
				}).toString('hex'),
				i
			];
		})
	);
	const coinType = hdCoinType(template.chainParamsHrp);
	for (const pkt of packets) {
		pkt.inputs.forEach((input, index) => {
			const source = selected.get(encodePrevId(input.prevId).toString('hex'));
			if (!source) throw new TapError(AllocationErrorCode.MissingInputs);
			setInputAsset(pkt, index, source.proof.asset, source.scriptKey);
			if (source.anchorKey) {
				if (
					!source.anchorKey.pubKey
						.subarray(1)
						.equals(input.anchor.internalKey!.subarray(1))
				)
					throw new TapError(
						AllocationErrorCode.InvalidTemplate,
						'anchor key mismatch'
					);
				// Taproot commitments use x-only keys. Retain the host descriptor
				// parity for wallet key lookup after accepting either proof parity.
				input.anchor.internalKey = Buffer.from(source.anchorKey.pubKey);
				const [d, tr] = bip32DerivationFromKeyDesc(
					toPsbtKeyDescriptor(source.anchorKey),
					coinType
				);
				input.anchor.bip32Derivation = [d];
				input.anchor.trBip32Derivation = [tr];
			}
		});
		for (const out of pkt.outputs) {
			if (out.address?.version === 2) {
				out.altLeaves = [
					...out.altLeaves,
					newAltLeaf(await randomAltLeafKey(randomBytes))
				];
			}
			if (out.amount > 0n && out.scriptKey.pubKey.equals(NUMS_KEY)) {
				const key = await keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
				out.scriptKey = {
					pubKey: bip86ScriptKey(key.pubKey),
					tweakedScriptKey: {
						rawKey: toPsbtKeyDescriptor(key),
						tweak: Buffer.alloc(0)
					}
				};
			}
		}
	}
	const anchors = new Map<number, VOutput>();
	for (const packet of packets)
		for (const out of packet.outputs) {
			if (out.anchorOutputInternalKey) anchors.set(out.anchorOutputIndex, out);
		}
	for (const packet of packets)
		for (const out of packet.outputs) {
			if (out.anchorOutputInternalKey) continue;
			const prior = anchors.get(out.anchorOutputIndex);
			if (prior) {
				out.anchorOutputInternalKey = prior.anchorOutputInternalKey;
				out.anchorOutputBip32Derivation = prior.anchorOutputBip32Derivation;
				out.anchorOutputTaprootBip32Derivation =
					prior.anchorOutputTaprootBip32Derivation;
				out.anchorOutputTapscriptSibling = prior.anchorOutputTapscriptSibling;
			} else {
				setAnchorInternalKey(
					out,
					toPsbtKeyDescriptor(
						await keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY)
					),
					coinType
				);
				anchors.set(out.anchorOutputIndex, out);
			}
		}
	assertOutputAnchorsEqual(packets);
	return packets;
};
