import * as ecc from '@bitcoinerlab/secp256k1';
import { encoding, proof, tapgarden, type asset, type lightning } from 'ts-tap';
import type { CloseKeys } from './lightning-close-store';
import {
	hex,
	ownedScript,
	pack,
	unhex,
	unpack,
	type Side
} from './lightning-dual-funding-data';
import type { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import {
	scripts,
	type AssetOpenPair,
	type IAssetCloseBitcoin,
	type IAssetCloseDescription
} from './lightning-engine';

/** The smallest taproot output a default node relays: what an asset output holds. */
const ASSET_SATS = 330n;
/** What the engine lets the opener lose above the fee: one dust balance of each side. */
const DUST_ALLOWANCE = 2n * 546n;

const fail = (text: string): never => {
	throw Error(text);
};

/** The least a default node relays to `script`. The engine's own table is not in every engine's exports. */
export function closeDustLimit(script: Buffer): bigint {
	const form = (length: number, ...start: number[]): boolean =>
		script.length === length && start.every((b, i) => script[i] === b);
	if (form(25, 0x76, 0xa9)) return 546n;
	if (form(23, 0xa9, 0x14)) return 540n;
	if (form(22, 0x00, 0x14)) return 294n;
	if (form(34, 0x00, 0x20)) return 330n;
	return 354n;
}
export const isTaproot = (script: Buffer): boolean =>
	script.length === 34 && script[0] === 0x51 && script[1] === 0x20;

/**
 * The least fee of a close with outputs of these script lengths: the rate
 * over its weight, rounded up, or the relay minimum of 1 sat per vbyte.
 */
export function closeFee(
	scriptLengths: readonly number[],
	feeratePerKw: number
): bigint {
	const weight = scriptLengths.reduce((n, length) => n + 4 * (9 + length), 272);
	const wanted = (BigInt(weight) * BigInt(feeratePerKw) + 999n) / 1000n;
	const relay = BigInt(Math.ceil(weight / 4));
	return wanted > relay ? wanted : relay;
}

export interface CloseOutputValue {
	owner: Side;
	kind: 'asset' | 'bitcoin';
	value: bigint;
}
/**
 * How a close pays out the funding value: each side's units in one asset
 * output, the acceptor's exact balance, and the opener the rest less the
 * fee, which it alone pays. `holds` says which side holds any units, the
 * opener first as in every pair. The outputs are in transaction order.
 */
export function closeOutputs(
	holds: AssetOpenPair<boolean>,
	bitcoin: Pick<
		IAssetCloseBitcoin,
		'balances' | 'fundingSats' | 'scripts' | 'feeratePerKw'
	>
): CloseOutputValue[] {
	const [opener, acceptor] = bitcoin.balances;
	const [openerDust, acceptorDust] = bitcoin.scripts.map(closeDustLimit);
	const out = (
		owner: Side,
		kind: CloseOutputValue['kind'],
		value: bigint
	): CloseOutputValue => ({ owner, kind, value });
	const fee = (outputs: readonly CloseOutputValue[]): bigint =>
		closeFee(
			outputs.map((o) =>
				o.kind === 'asset'
					? 34
					: bitcoin.scripts[o.owner === 'initiator' ? 0 : 1].length
			),
			bitcoin.feeratePerKw
		);
	const theirs: CloseOutputValue[] = [];
	if (holds[1]) {
		const rest = acceptor - ASSET_SATS;
		if (rest >= acceptorDust)
			theirs.push(
				out('acceptor', 'asset', ASSET_SATS),
				out('acceptor', 'bitcoin', rest)
			);
		// Below the smallest output the opener pays the lift.
		else
			theirs.push(
				out('acceptor', 'asset', acceptor < ASSET_SATS ? ASSET_SATS : acceptor)
			);
	} else if (acceptor >= acceptorDust)
		theirs.push(out('acceptor', 'bitcoin', acceptor));
	const left = theirs.reduce((n, o) => n - o.value, bitcoin.fundingSats);
	// Never more than the opener's balance: what is over, the acceptor's
	// dropped dust and the split satoshi, goes to the fee.
	const share = (own: readonly CloseOutputValue[]): bigint => {
		const rest = left - fee([...own, ...theirs]);
		return rest < opener ? rest : opener;
	};
	const asset = holds[0] ? [out('initiator', 'asset', ASSET_SATS)] : [];
	const rest =
		share([...asset, out('initiator', 'bitcoin', 0n)]) -
		(holds[0] ? ASSET_SATS : 0n);
	const poor = "The channel's opener cannot pay for this close at this feerate";
	const ours: CloseOutputValue[] = [];
	if (rest >= openerDust)
		ours.push(...asset, out('initiator', 'bitcoin', rest));
	else if (holds[0]) {
		const whole = share(asset);
		if (whole < ASSET_SATS) fail(poor);
		ours.push(out('initiator', 'asset', whole));
	} else if (left < fee(theirs)) fail(poor);
	const all = [...ours, ...theirs];
	const outputs = [
		...all.filter((o) => o.kind === 'asset'),
		...all.filter((o) => o.kind === 'bitcoin')
	];
	const paid = outputs.reduce((n, o) => n - o.value, bitcoin.fundingSats);
	const least = fee(outputs);
	if (paid < least || paid > least + DUST_ALLOWANCE)
		fail("This close cannot place the opener's remaining satoshis");
	return outputs;
}

/** What a side offers for its asset output. Keys are lowercase hex. */
export interface CloseProposal {
	version: 1;
	channelId: string;
	attempt: string;
	owner: Side;
	/** X-only: signs this side's consent to the core's plan. */
	consentKey: string;
	/** The asset output's internal key, 33 bytes. */
	anchorKey: string;
	/** The asset's script key, 33 bytes with an even prefix. */
	scriptKey: string;
}
export interface CloseTarget {
	channelId: string;
	attempt: string;
}
const encodeProposal = (
	at: CloseTarget,
	owner: Side,
	p: Pick<CloseProposal, 'consentKey' | 'anchorKey' | 'scriptKey'>
): Buffer =>
	pack({
		version: 1,
		channelId: at.channelId,
		attempt: at.attempt,
		owner,
		consentKey: p.consentKey,
		anchorKey: p.anchorKey,
		scriptKey: p.scriptKey
	} satisfies CloseProposal);
/** This side's proposal: the same bytes for an attempt each time. */
export const closeProposal = (
	at: CloseTarget,
	owner: Side,
	keys: CloseKeys
): Buffer =>
	encodeProposal(at, owner, {
		consentKey: hex(ownedScript(keys.consent).subarray(1)),
		anchorKey: hex(tapgarden.keyFromRecord(keys.anchor).pubKey),
		scriptKey: hex(ownedScript(keys.script))
	});

function peerProposal(
	raw: Buffer,
	at: CloseTarget,
	owner: Side
): CloseProposal {
	let p: CloseProposal | undefined;
	try {
		const read = unpack<CloseProposal>(raw);
		const script = unhex(read.scriptKey, 33);
		// The seven fields alone, each as this attempt has it.
		if (
			encodeProposal(at, owner, read).equals(raw) &&
			ecc.isXOnlyPoint(unhex(read.consentKey, 32)) &&
			ecc.isPoint(unhex(read.anchorKey, 33)) &&
			script[0] === 2 &&
			ecc.isPoint(script)
		)
			p = read;
	} catch {
		// Refused below, as every other proposal out of form.
	}
	return p ?? fail('Unexpected asset close proposal');
}
/** Both proposals: this side's own to the byte, and the peer's in form and with keys of its own. */
export function closePair(
	raws: AssetOpenPair<Buffer>,
	at: CloseTarget,
	owner: Side,
	keys: CloseKeys
): AssetOpenPair<CloseProposal> {
	const own = closeProposal(at, owner, keys);
	const mine = owner === 'initiator' ? 0 : 1;
	if (raws.length !== 2 || !own.equals(raws[mine]))
		fail("Asset close proposals differ from this side's own");
	const local = unpack<CloseProposal>(own);
	const peer = peerProposal(
		raws[1 - mine],
		at,
		mine ? 'initiator' : 'acceptor'
	);
	if (
		(['consentKey', 'anchorKey', 'scriptKey'] as const).some(
			(k) => peer[k] === local[k]
		)
	)
		fail("The peer's asset close proposal repeats this side's key");
	return mine ? [peer, local] : [local, peer];
}

/** The joint funding a close spends, by the close's roles. */
export interface CloseParent {
	outpoint: asset.OutPoint;
	root: Buffer;
	/** X-only joint asset keys. */
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	localJointKey: tapgarden.KeyRecord;
	groupKey?: Buffer;
	histories: proof.File[];
	/** The funding output. */
	output: proof.TxOut;
	/** Each issuance with units, ascending by asset ID. */
	units: { assetId: Buffer; initiator: bigint; acceptor: bigint }[];
}
/**
 * The loaded parent turned to the close's roles. The loader answers in the
 * roles of the parent's last splice, which the channel's acceptor may have
 * started, so its joint keys and every balance swap together. Rows are
 * sorted here: the order of a host's own ledger must not show in a digest.
 */
export function closeParent(
	origin: Pick<
		Awaited<ReturnType<typeof loadWalletSpliceParent>>,
		'localOwner' | 'localJointKey' | 'groupKey' | 'parent'
	>,
	owner: Side
): CloseParent {
	const { parent } = origin;
	const turned = origin.localOwner !== owner;
	if (parent.balances.some((b) => b.encumbered !== 0n))
		fail('This channel has units in a payment and cannot close yet');
	return {
		outpoint: parent.oldOutpoint,
		root: parent.oldFundingRoot,
		initiatorKey: turned ? parent.acceptorKey : parent.initiatorKey,
		acceptorKey: turned ? parent.initiatorKey : parent.acceptorKey,
		localJointKey: origin.localJointKey,
		...(origin.groupKey && { groupKey: origin.groupKey }),
		histories: [...parent.histories],
		output: proof.fileLastProof(parent.histories[0]).anchorTx.txOut[
			parent.oldOutpoint.index
		],
		units: parent.balances
			.map((b) => ({
				assetId: b.assetId,
				initiator: turned ? b.acceptor : b.initiator,
				acceptor: turned ? b.initiator : b.acceptor
			}))
			.filter((b) => b.initiator + b.acceptor > 0n)
			.sort((a, b) => Buffer.compare(a.assetId, b.assetId))
	};
}

/** The engine's facts against the parent this host loaded itself. */
export function checkCloseFacts(
	parent: CloseParent,
	bitcoin: IAssetCloseBitcoin
): void {
	const { balances, fundingSats } = bitcoin;
	const split = fundingSats - balances[0] - balances[1];
	if (
		!parent.root.equals(bitcoin.fundingRoot) ||
		parent.output.value !== fundingSats ||
		!scripts()
			.createTaprootFundingScript(
				bitcoin.fundingKeys[0],
				bitcoin.fundingKeys[1],
				undefined,
				parent.root
			)
			.p2trOutput.equals(parent.output.pkScript)
	)
		fail("Asset close facts differ from the channel's funding");
	// Each side's millisatoshis round down, so one satoshi can be split.
	if (balances.some((b) => b < 0n) || (split !== 0n && split !== 1n))
		fail('Asset close balances differ from the funding value');
}

export interface CloseLayout {
	outputs: lightning.ChannelCloseOutput[];
	description: IAssetCloseDescription;
}
/** The closing transaction's outputs and what the engine is told of them. */
export function closeLayout(
	parent: CloseParent,
	pair: AssetOpenPair<CloseProposal>,
	bitcoin: IAssetCloseBitcoin
): CloseLayout {
	const held = (owner: Side): { assetId: Buffer; amount: bigint }[] =>
		parent.units.flatMap((u) =>
			u[owner] > 0n ? [{ assetId: u.assetId, amount: u[owner] }] : []
		);
	const units = { initiator: held('initiator'), acceptor: held('acceptor') };
	const outputs = closeOutputs(
		[units.initiator.length > 0, units.acceptor.length > 0],
		bitcoin
	).map(({ owner, kind, value }): lightning.ChannelCloseOutput => {
		const side = owner === 'initiator' ? 0 : 1;
		return kind === 'bitcoin'
			? { role: 'bitcoin', owner, value, script: bitcoin.scripts[side] }
			: {
					role: 'withdrawal',
					owner,
					value,
					internalKey: unhex(pair[side].anchorKey, 33),
					scriptKey: unhex(pair[side].scriptKey, 33),
					amounts: units[owner]
				};
	});
	return {
		outputs,
		description: {
			outputs: outputs.map((o) => ({
				owner: o.owner,
				kind: o.role === 'bitcoin' ? 'bitcoin' : 'asset',
				valueSats: o.value,
				descriptorHash:
					o.role === 'bitcoin'
						? encoding.sha256(o.script)
						: encoding.taggedHash(
								'TaprootAssets/Close/Output/v1',
								pack([
									o.role,
									hex(o.internalKey),
									hex(o.scriptKey),
									o.amounts.map((a) => [hex(a.assetId), String(a.amount)])
								])
							),
				units:
					o.role === 'bitcoin'
						? []
						: o.amounts.map((a) => ({
								assetId: hex(a.assetId),
								units: a.amount
							}))
			})),
			parentUnits: parent.units.map((u) => ({
				assetId: hex(u.assetId),
				initiator: u.initiator,
				acceptor: u.acceptor
			}))
		}
	};
}

/** The lowest feerate a close is agreed at. */
const LEAST_FEERATE = 253;
const program = (head: string, length: number, tail = ''): Buffer =>
	Buffer.concat([
		Buffer.from(head, 'hex'),
		Buffer.alloc(length, 1),
		Buffer.from(tail, 'hex')
	]);
/**
 * The forms a peer's close address may take: the five standard ones, and
 * the shortest witness program there is, which costs the least.
 */
const PEER_SCRIPTS: readonly Buffer[] = [
	program('0014', 20),
	program('0020', 32),
	program('a914', 20, '87'),
	program('76a914', 20, '88ac'),
	program('5120', 32),
	program('5102', 2)
];
/**
 * Whether no close of these balances can ever pay its fee: the lowest
 * feerate fails with each form the peer's address may take, and a higher
 * one or a longer address only costs more. `script` is this side's own.
 */
export const openerNeverPays = (
	holds: AssetOpenPair<boolean>,
	bitcoin: Pick<IAssetCloseBitcoin, 'balances' | 'fundingSats'>,
	isInitiator: boolean,
	script: Buffer
): boolean =>
	PEER_SCRIPTS.every((peer) => {
		try {
			closeOutputs(holds, {
				...bitcoin,
				scripts: isInitiator ? [script, peer] : [peer, script],
				feeratePerKw: LEAST_FEERATE
			});
			return false;
		} catch {
			return true;
		}
	});
