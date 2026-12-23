import { Transaction } from 'bitcoinjs-lib';
import { asset, proof, tapgarden } from 'ts-tap';
import type { DualRecoveryLocator } from './lightning-dual-backup';
import {
	hex,
	isP2wpkh,
	ownedScript,
	point,
	unbytes
} from './lightning-dual-funding-data';
import type { PendingPayout } from './lightning-dual-payout';
import {
	descendsFrom,
	canonicalFundingPath,
	fundingDescendsFrom
} from './lightning-dual-payout-history';
import type { AssetLightningWallet } from './lightning-service';

const maxRecoveryReceiptBytes = 32 * 1024 * 1024;

/**
 * The base key of an output's payouts (a balance payout or an HTLC claim),
 * for a signed payout: one input and one output, or a claim the engine's fee
 * wallet paid, every input signed and its change a P2WPKH output 1.
 */
export function payoutReceiptKey(
	channelId: string,
	parentTxid: string,
	outputIndex: number,
	payout: Transaction
): string {
	const sponsored = payout.ins.length > 1;
	if (
		!/^[0-9a-f]{64}$/.test(channelId) ||
		!/^[0-9a-f]{64}$/.test(parentTxid) ||
		!Number.isSafeInteger(outputIndex) ||
		outputIndex < 0 ||
		outputIndex > 0xffffffff ||
		payout.version !== 2 ||
		!payout.ins.length ||
		payout.ins.some((input): boolean => !input.witness.length) ||
		payout.outs.length !== (sponsored ? 2 : 1) ||
		(sponsored && !isP2wpkh(payout.outs[1].script)) ||
		point(payout.ins[0]) !== parentTxid + ':' + outputIndex
	)
		throw Error('Recovery receipt differs from the signed terminal payout');
	return (
		'dual-opening/payout/' + channelId + '/' + parentTxid + '/' + outputIndex
	);
}

export function payoutReceiptBytes(
	channelId: string,
	parentTxid: string,
	outputIndex: number,
	p: PendingPayout
): Buffer {
	const descriptor = ({
		pubKey,
		family,
		index
	}: tapgarden.KeyRecord): tapgarden.KeyRecord => ({
		pubKey,
		family,
		index
	});
	const raw = Buffer.from(
		JSON.stringify({
			version: 1,
			channelId,
			parentTxid,
			outputIndex,
			...(p.fundingLineage?.length && {
				fundingLineage: canonicalFundingPath(p.fundingLineage)
			}),
			transaction: p.transaction,
			files: p.files,
			script: descriptor(p.script),
			anchor: descriptor(p.anchor)
		})
	);
	if (raw.length > maxRecoveryReceiptBytes)
		throw Error('Terminal payout receipt exceeds the journal limit');
	return raw;
}

export function readPayoutReceipt(
	owner: DualRecoveryLocator,
	parentTxid: string,
	outputIndex: number,
	payout: Transaction,
	raw: Buffer
): PendingPayout {
	if (!Buffer.isBuffer(raw) || raw.length > maxRecoveryReceiptBytes)
		throw Error('Terminal payout receipt exceeds the journal limit');
	const o = JSON.parse(raw.toString('utf8')) as PendingPayout & {
		version: number;
		channelId: string;
		parentTxid: string;
		outputIndex: number;
	};
	if (
		o.version !== 1 ||
		o.channelId !== owner.channelId ||
		o.parentTxid !== parentTxid ||
		o.outputIndex !== outputIndex ||
		o.transaction !== payout.toHex() ||
		!Array.isArray(o.files) ||
		!o.files.length ||
		![o.script, o.anchor].every(
			(k) =>
				k &&
				Object.keys(k).length === 3 &&
				/^0[23][0-9a-f]{64}$/.test(k.pubKey) &&
				k.family === 212 &&
				Number.isSafeInteger(k.index) &&
				k.index >= 0 &&
				k.index < 0x80000000
		) ||
		o.anchor.index === o.script.index ||
		!payoutReceiptBytes(owner.channelId, parentTxid, outputIndex, o).equals(raw)
	)
		throw Error('Malformed or foreign terminal payout recovery receipt');
	return {
		...(o.fundingLineage?.length && {
			fundingLineage: canonicalFundingPath(o.fundingLineage)
		}),
		transaction: o.transaction,
		files: o.files,
		script: o.script,
		anchor: o.anchor
	};
}

/**
 * Checks a terminal payout receipt before its import. `conversion`
 * (#2151 T5b4b) is set by the import for a conversion era's locator alone,
 * the original device's or a restored device's era row (#2151 T7a): its
 * lineage's first edge is the era's record edge into the era's own
 * funding, taken as verified as HP's claims take it.
 */
export async function verifyPayoutReceipt(
	wallet: AssetLightningWallet,
	owner: DualRecoveryLocator,
	payout: Transaction,
	p: PendingPayout,
	conversion = false
): Promise<void> {
	const keys = [owner.payout, p.script, p.anchor].map(tapgarden.keyFromRecord);
	if (
		wallet.network !== 'regtest' ||
		!(await Promise.all(keys.map((k) => wallet.keys.isLocalKey(k)))).every(
			Boolean
		)
	)
		throw Error('Terminal payout receipt belongs to a different device');
	const files = p.files.map((f) => proof.decodeFile(unbytes(f)));
	const final = files.map(proof.fileLastProof);
	const expected = ownedScript(p.script),
		anchor = keys[2].pubKey.subarray(1);
	const total = final.reduce((n, f) => n + f.asset.amount, 0n);
	if (
		new Set(final.map((f) => hex(asset.assetId(f.asset)))).size !==
			final.length ||
		final.some(
			(f) =>
				!proof.encodeTx(f.anchorTx).equals(payout.toBuffer()) ||
				f.inclusionProof.outputIndex !== 0 ||
				point(f.prevOut) !== point(payout.ins[0]) ||
				!f.asset.scriptKey.equals(expected) ||
				!f.inclusionProof.internalKey.subarray(1).equals(anchor)
		)
	)
		throw Error(
			'Terminal payout proof or destination differs from the authorized transaction'
		);
	if (!files.some((f) => descendsFrom(f, owner.openingOutpoint))) {
		const route = p.fundingLineage,
			tail = route?.[route.length - 1];
		if (!tail)
			throw Error('Terminal payout is missing its original funding lineage');
		const funding = {
			hash: Buffer.from(tail.fundingTxid, 'hex').reverse(),
			index: tail.fundingOutputIndex
		};
		if (
			!files.every((f) => descendsFrom(f, point(funding))) ||
			!(await fundingDescendsFrom(
				wallet,
				funding,
				owner.openingOutpoint,
				route!,
				conversion
			))
		)
			throw Error(
				'Terminal payout differs from its authenticated channel funding path'
			);
	}
	const status = await wallet.chain.transactionStatus?.(
		payout.getHash(),
		payout.outs[0].script
	);
	if (status && status !== 'confirmed')
		throw Error('Terminal payout is absent from the accepted chain');
	await tapgarden.refreshChainInclusion(wallet.chain, { files }, 1);
	for (const f of files) {
		const result = await proof.verifyFile(
			f,
			wallet.freighter.verifierContext()
		);
		if (result.scriptRoot.rootNode().nodeSum() !== total)
			throw Error('Incomplete terminal payout proof set');
	}
}
