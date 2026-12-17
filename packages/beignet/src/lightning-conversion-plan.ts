import * as ecc from '@bitcoinerlab/secp256k1';
import {
	asset,
	encoding,
	lightning,
	proof,
	tapchannel,
	tapgarden
} from 'ts-tap';
import { assetEra } from './lightning-asset-era';
import {
	CONVERSION_PROPOSE_TEXTS,
	conversionFeeAt,
	conversionProofsFit,
	conversionWeight,
	type ConversionAssetOutput,
	type ConversionLocalPlan,
	type ConversionProposal
} from './lightning-conversion-propose';
import { CONVERSION_TERMS_TEXTS } from './lightning-conversion-terms';
import {
	conversionEraKey,
	conversionPartKey,
	conversionReservation,
	requireLiveConversion,
	type ConversionAttemptRecord
} from './lightning-dual-conversion-store';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	isP2wpkh,
	normalized,
	pack,
	point,
	unbytes,
	unhex,
	unpack,
	type Side
} from './lightning-dual-funding-data';
import { htlcRecordLimits } from './lightning-dual-splice';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import type { WalletSpliceParentView } from './lightning-dual-splice-proposal';
import {
	scripts,
	type AssetOpenPair,
	type ByOpeningRole,
	type IAssetConversionBitcoin,
	type IAssetConversionContext,
	type IAssetConversionDescription,
	type IAssetConversionFunding,
	type IAssetConversionPlan,
	type IAssetConversionTerms
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import { profileUpdateHead } from './lightning-profile-view';
import type { AssetLightningWallet } from './lightning-service';

/*
 * A conversion's layout and plan (#2151 T2b): what both hosts describe
 * from the two proposals, the verified terms and the engine's facts, and
 * the plan T0 builds over it, whose three calls each answer once under the
 * wallet lock. Describing is pure, so both hosts give the same bytes; the
 * parent to bitcoin is read from this host's own store, never the peer's.
 */

/** What describe, prepare and the plan refuse with, beside T2a's and T1b's texts. */
export const CONVERSION_PLAN_TEXTS = {
	unexpected: 'Unexpected asset conversion proposal',
	local: 'Asset conversion proposals disagree with the local proposal',
	taker: 'Asset conversion taker proposal adds coins or outputs',
	noCoin: 'Asset conversion giver adds no wallet coin',
	direction: 'Asset conversion giver outputs do not suit the direction',
	dust: 'Asset conversion output is below the dust floor',
	bitcoin: 'Asset conversion Bitcoin facts differ from the terms',
	value: 'Asset conversion parent value differs from its terms',
	fee: 'Asset conversion funding fee differs from its budget',
	generation: 'Asset conversion needs a generation 5 asset channel',
	htlcs: 'Asset conversion parent holds HTLC units',
	ledger: 'Asset conversion ledger differs from the terms',
	reservation: 'Asset conversion giver reservation is no longer held',
	notProposed: 'Asset conversion plan input was not proposed by this side',
	authorizations: 'Unexpected asset conversion authorizations',
	layoutDigest: 'Invalid asset conversion layout digest'
} as const;

const X = CONVERSION_PLAN_TEXTS;
const P = CONVERSION_PROPOSE_TEXTS;
const no = (text: string): never =>
	refuse(BeignetLightningErrorCode.ConversionRefused, text);
/** `check`, or `text` for any throw inside it. */
const within = <T>(text: string, check: () => T): T => {
	try {
		return check();
	} catch {
		return no(text);
	}
};
const integer = (value: unknown): bigint =>
	typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value)
		? BigInt(value)
		: no(X.unexpected);
const bySerial = (a: { serialId: bigint }, b: { serialId: bigint }): number =>
	a.serialId < b.serialId ? -1 : a.serialId > b.serialId ? 1 : 0;
/** The engine's sequence for every input: the highest it takes. */
const SEQUENCE = 0xfffffffd;
/** The engine's bound on one input's previous transaction, and on a side's together. */
const MAX_PREV_TX = 65_535;
const MAX_PREV_TXS = 1024 * 1024;

/** The candidate or parent funding internal key of two engine keys, as the splice derives it. */
const fundingKeyOf = (keys: AssetOpenPair<Buffer>): Buffer =>
	normalized(
		scripts().createTaprootFundingScript(
			keys[0],
			keys[1],
			undefined,
			Buffer.alloc(32)
		).internalKey
	);

/** The parent to bitcoin at N, by this attempt's roles. */
export interface ConversionParent {
	root: Buffer;
	/** The parent's joint asset keys, x-only. */
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	histories: readonly proof.File[];
	units: lightning.ConversionUnits[];
	groupKey?: Buffer;
	/** The era's own joint key, which signs this side's share of the parent. */
	localJointKey: tapgarden.KeyRecord;
}

/**
 * The parent the splice's loader read, mapped from the era's roles to
 * this attempt's `owner` (as the splice maps it): refused when a unit is
 * in an HTLC, when its issuances are not the terms' one at its amount, and
 * when its root is not the engine's.
 */
export function conversionParentOf(
	origin: {
		localOwner: Side;
		localJointKey: tapgarden.KeyRecord;
		groupKey?: Buffer;
		parent: lightning.DualFundingSplice;
	},
	owner: Side,
	issuance: { assetId: string; amount: string },
	root: Buffer | undefined
): ConversionParent {
	const parent = origin.parent;
	const swapped = owner !== origin.localOwner;
	const balances = parent.balances.map((b) =>
		swapped ? { ...b, initiator: b.acceptor, acceptor: b.initiator } : b
	);
	if (balances.some((b) => b.encumbered > 0n)) no(X.htlcs);
	if (
		balances.length !== 1 ||
		hex(balances[0].assetId) !== issuance.assetId ||
		balances[0].initiator + balances[0].acceptor !== BigInt(issuance.amount)
	)
		no(X.ledger);
	if (!root?.equals(parent.oldFundingRoot)) no(X.bitcoin);
	return {
		root: Buffer.from(parent.oldFundingRoot),
		initiatorKey: Buffer.from(
			swapped ? parent.acceptorKey : parent.initiatorKey
		),
		acceptorKey: Buffer.from(
			swapped ? parent.initiatorKey : parent.acceptorKey
		),
		histories: parent.histories,
		units: balances.map((b) => ({
			assetId: Buffer.from(b.assetId),
			initiator: b.initiator,
			acceptor: b.acceptor
		})),
		...(origin.groupKey && { groupKey: Buffer.from(origin.groupKey) }),
		localJointKey: origin.localJointKey
	};
}

/**
 * To bitcoin, the parent at N through the splice's loader, which verifies
 * every history and the era's exits: an era row refuses (a converted
 * channel's ledger is not this one, T5b), the opening must be generation
 * 5, and this host's ledger head must be at N, its digest the loader's.
 */
export async function loadConversionParent(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: IAssetConversionContext,
	issuance: { assetId: string; amount: string },
	root: Buffer | undefined
): Promise<ConversionParent> {
	const T = CONVERSION_TERMS_TEXTS;
	if (
		store.transaction(
			(tx) => tx.get(conversionEraKey(ctx.channelId)) !== undefined
		)
	)
		no(T.converted);
	const era = assetEra(store, ctx.channelId)?.local();
	if (!era) return no(T.ledger);
	if (era.walletGeneration !== 5) no(X.generation);
	const stateNumber = BigInt(ctx.parent.stateNumber);
	const head = profileUpdateHead(store, ctx.channelId);
	if ((head?.stateNumber ?? 0n) !== stateNumber) no(T.ledger);
	const view: WalletSpliceParentView = {
		oldOutpoint: {
			hash: Buffer.from(ctx.parent.txid, 'hex').reverse(),
			index: ctx.parent.outputIndex
		},
		stateNumber,
		walletGeneration: 5,
		...(head && { priorDigest: Buffer.from(head.digest, 'hex') })
	};
	const origin = await loadWalletSpliceParent(wallet, store, {
		...view,
		channelId: ctx.channelId,
		peer: ctx.peer,
		attempt: Buffer.from(ctx.attempt),
		isInitiator: ctx.isInitiator,
		currentParent: () => view
	});
	return conversionParentOf(
		origin,
		ctx.isInitiator ? 'initiator' : 'acceptor',
		issuance,
		root
	);
}

/** What the layout is built from: the record's, the store's and the engine's. */
export interface ConversionLayoutInput {
	ctx: IAssetConversionContext;
	raws: AssetOpenPair<Buffer>;
	bitcoin: IAssetConversionBitcoin;
	record: ConversionAttemptRecord;
	terms: IAssetConversionTerms;
	local: ConversionLocalPlan;
	/** The giver's splice role, by the terms. */
	giver: Side;
	/** T0's terms digest: zeros at describe, the engine's layout digest at prepare. */
	termsDigest: Buffer;
	/** To bitcoin: the parent at N, read when the pair and the facts hold. */
	parent(): Promise<ConversionParent>;
}

/** The layout of an attempt: T0's request, the pair, and the description. */
export interface ConversionLayout {
	request: lightning.ConversionRequest;
	pair: [ConversionProposal, ConversionProposal];
	parent?: ConversionParent;
	description: IAssetConversionDescription;
}

type DecodedInput = {
	raw: ConversionProposal['inputs'][number];
	prevTx: Buffer;
	tx: proof.MsgTx;
	assets: { ownership: proof.Proof; history: Buffer }[];
};

/**
 * Each proposal unpacks canonically, of version 1, this attempt, channel
 * and terms digest, owners initiator then acceptor, roles as the terms
 * say; ours byte-equal to the local proposal; the joint keys valid and
 * distinct, the payout keys 33 bytes, even, distinct and present exactly
 * to an asset.
 */
function checkedPair(
	input: ConversionLayoutInput
): [ConversionProposal, ConversionProposal] {
	const { raws, record, local, giver } = input;
	const toAsset = record.direction === 'to-asset';
	if (
		!Array.isArray(raws) ||
		raws.length !== 2 ||
		!raws.every((raw) => Buffer.isBuffer(raw))
	)
		no(X.unexpected);
	const pair = raws.map((raw, i) =>
		within(X.unexpected, (): ConversionProposal => {
			const p = unpack<ConversionProposal>(raw);
			const owner: Side = i === 0 ? 'initiator' : 'acceptor';
			if (
				!p ||
				typeof p !== 'object' ||
				p.version !== 1 ||
				p.attempt !== record.attempt ||
				p.channelId !== record.channelId ||
				p.termsDigest !== record.termsDigest ||
				p.owner !== owner ||
				p.role !== (owner === giver ? 'giver' : 'taker') ||
				!Array.isArray(p.inputs) ||
				!Array.isArray(p.outputs) ||
				p.inputs.length > 251 ||
				p.outputs.length > 251 ||
				!ecc.isXOnlyPoint(unhex(p.jointKey, 32)) ||
				(toAsset
					? unhex(p.payoutKey!, 33)[0] !== 2 ||
						!ecc.isPoint(unhex(p.payoutKey!, 33))
					: p.payoutKey !== undefined) ||
				(p.group !== undefined &&
					(!toAsset || p.role !== 'giver' || !ecc.isPoint(unhex(p.group, 33))))
			)
				throw Error('out of form');
			return p;
		})
	) as [ConversionProposal, ConversionProposal];
	if (!pack(local.proposal).equals(raws[local.owner === 'initiator' ? 0 : 1]))
		no(X.local);
	if (
		pair[0].jointKey === pair[1].jointKey ||
		(toAsset && pair[0].payoutKey === pair[1].payoutKey)
	)
		no(X.unexpected);
	return pair;
}

/**
 * The roles' rules: the taker adds nothing; the giver at least one wallet
 * coin and the outputs of its direction, each from the dust floor, its
 * transactions within the engine's bounds and its serials the scheme's.
 * Gives the giver's inputs decoded.
 */
function checkedRoles(
	input: ConversionLayoutInput,
	pair: [ConversionProposal, ConversionProposal]
): DecodedInput[] {
	const { terms, giver } = input;
	const toAsset = input.record.direction === 'to-asset';
	const o = giver === 'initiator' ? 0 : 1;
	const given = pair[o];
	const taken = pair[1 - o];
	if (taken.inputs.length || taken.outputs.length) no(X.taker);
	const isAnchor = (i: ConversionProposal['inputs'][number]): boolean =>
		Array.isArray(i?.assets) && i.assets.length > 0;
	const anchors = given.inputs.filter(isAnchor);
	if (anchors.length === given.inputs.length) no(X.noCoin);
	const issuance = terms.units.issuances[0];
	const roles = given.outputs.map((out) => out?.role);
	const count = (role: string): number =>
		roles.filter((r) => r === role).length;
	const withdrawal = given.outputs.find(
		(out): out is ConversionAssetOutput => out?.role === 'withdrawal'
	);
	if (
		toAsset
			? count('withdrawal') > 0 ||
				count('asset-change') > 1 ||
				count('bitcoin') > 1 ||
				roles.length !== count('asset-change') + count('bitcoin')
			: anchors.length > 0 ||
				count('withdrawal') !== 1 ||
				count('bitcoin') > 1 ||
				roles.length !== 1 + count('bitcoin') ||
				JSON.stringify(withdrawal?.amounts) !==
					JSON.stringify([
						{ assetId: issuance.assetId, amount: issuance.amount }
					])
	)
		no(X.direction);
	// The anchors' units, decoded once: to an asset only the issuance's.
	const decoded = given.inputs.map((raw): DecodedInput => {
		const prevTx = within(X.unexpected, () => unbytes(raw.prevTx));
		const assets = within(X.unexpected, () =>
			raw.assets.map((a) => ({
				ownership: proof.decodeProof(unbytes(a.proof)),
				history: unbytes(a.history)
			}))
		);
		return { raw, prevTx, tx: undefined as never, assets };
	});
	if (
		decoded.some((d) =>
			d.assets.some(
				(a) => hex(asset.assetId(a.ownership.asset)) !== issuance.assetId
			)
		)
	)
		no(X.direction);
	const floor = [
		BigInt(terms.candidate.dustLimitSats.opener),
		BigInt(terms.candidate.dustLimitSats.acceptor)
	].reduce((a, b) => (a > b ? a : b), 546n);
	if (given.outputs.some((out) => integer(out.sats) < floor)) no(X.dust);
	// The engine's check 4 at each side, so the taker names it too.
	for (const side of pair) {
		const sizes =
			side === given
				? decoded.map((d) => d.prevTx.length)
				: side.inputs.map((i) =>
						within(X.unexpected, () => unbytes(i.prevTx).length)
					);
		if (
			sizes.some((size) => size > MAX_PREV_TX) ||
			sizes.reduce((a, b) => a + b, 0) > MAX_PREV_TXS
		)
			no(P.large);
	}
	// Section 2's serials: anchors first, then coins; each output at its own.
	const at: Record<string, number> = {
		'asset-change': 4,
		withdrawal: 6,
		bitcoin: 8
	};
	if (
		decoded.some(
			(d, n) =>
				d.raw.serial !==
					String(
						n < anchors.length
							? 1000 + 2 * n + o
							: 3000 + 2 * (n - anchors.length) + o
					) ||
				isAnchor(d.raw) !== n < anchors.length ||
				!Number.isSafeInteger(d.raw.vout) ||
				d.raw.vout < 0
		) ||
		given.outputs.some((out) => out.serial !== String(at[out.role] + o))
	)
		no(X.unexpected);
	return decoded.map((d) => ({
		...d,
		tx: within(X.unexpected, () => proof.decodeTx(d.prevTx))
	}));
}

/**
 * The engine's facts against the terms, in initiator order, and N2: the
 * parent's value the engine's check 2 binds is the terms' P.
 */
function checkedBitcoin(input: ConversionLayoutInput): bigint {
	const { ctx, terms, bitcoin } = input;
	const toAsset = input.record.direction === 'to-asset';
	const order = <V>(p: ByOpeningRole<V>): [V, V] =>
		ctx.isInitiator === ctx.isOpener
			? [p.opener, p.acceptor]
			: [p.acceptor, p.opener];
	const keys = (v: unknown): boolean =>
		Array.isArray(v) &&
		v.length === 2 &&
		v.every((k) => Buffer.isBuffer(k) && k.length === 33);
	const pair = <V>(v: unknown, expected: [V, V]): boolean =>
		Array.isArray(v) &&
		v.length === 2 &&
		v[0] === expected[0] &&
		v[1] === expected[1];
	within(X.bitcoin, () => {
		const b = bitcoin;
		if (
			b.feeratePerKw !== terms.fees.feeratePerKw ||
			b.minimumDepth !== terms.lockDepth ||
			!Number.isSafeInteger(b.lockTime) ||
			b.lockTime < 0 ||
			b.lockTime > 0xffffffff ||
			!keys(b.fundingKeys) ||
			b.candidate.type !== (toAsset ? 'asset' : 'plain') ||
			b.candidate.channelType !== terms.targetType ||
			!pair(
				b.candidate.dustLimitSats,
				order(terms.candidate.dustLimitSats).map(BigInt) as [bigint, bigint]
			) ||
			!pair(
				b.candidate.maxAcceptedHtlcs,
				order(terms.candidate.maxAcceptedHtlcs)
			) ||
			b.parent.type !== (toAsset ? 'plain' : 'asset') ||
			b.parent.channelType !== ctx.parent.channelType ||
			typeof b.parent.valueSats !== 'bigint' ||
			!keys(b.parent.fundingKeys) ||
			(toAsset
				? b.parent.root !== undefined
				: !Buffer.isBuffer(b.parent.root) || b.parent.root.length !== 32)
		)
			throw Error('differs');
	});
	const msat =
		BigInt(terms.firstCommitment.balanceMsat.opener) +
		BigInt(terms.firstCommitment.balanceMsat.acceptor);
	const contributions =
		BigInt(terms.contributions.opener) + BigInt(terms.contributions.acceptor);
	if (
		msat % 1000n !== 0n ||
		msat / 1000n - contributions !== bitcoin.parent.valueSats
	)
		no(X.value);
	return bitcoin.parent.valueSats;
}

/** The descriptor of an output: the splice's fields under the conversion's tag. */
const descriptorHash = (o: lightning.DualFundingOutput): Buffer => {
	const fields =
		o.role === 'funding'
			? [hex(o.internalKey)]
			: o.role === 'bitcoin'
				? [hex(o.script), o.bip86InternalKey && hex(o.bip86InternalKey)]
				: [
						hex(o.internalKey),
						hex(o.scriptKey),
						...(o.role === 'withdrawal'
							? o.amounts.map((a) => [hex(a.assetId), String(a.amount)])
							: [])
					];
	return encoding.taggedHash(
		'TaprootAssets/Conversion/Output/v1',
		pack([o.role, ...fields])
	);
};

/**
 * The layout of a conversion: the pair's and the roles' checks, the
 * engine's facts and N2, to bitcoin the parent at N, the giver's fee from
 * R to B and N1 again; then T0's request (every input at the engine's
 * sequence) and the description both hosts give alike.
 */
export async function conversionLayout(
	input: ConversionLayoutInput
): Promise<ConversionLayout> {
	const { ctx, terms, bitcoin, giver } = input;
	const toAsset = input.record.direction === 'to-asset';
	const order = <V>(p: ByOpeningRole<V>): [V, V] =>
		ctx.isInitiator === ctx.isOpener
			? [p.opener, p.acceptor]
			: [p.acceptor, p.opener];
	const pair = checkedPair(input);
	const inputs = checkedRoles(input, pair);
	const value = checkedBitcoin(input);
	const given = pair[giver === 'initiator' ? 0 : 1];
	let parent: ConversionParent | undefined;
	if (!toAsset) {
		parent = await input.parent();
		// The fresh keys are not the parent's (T0's rule, named here).
		const old = [hex(parent.initiatorKey), hex(parent.acceptorKey)];
		if (pair.some((p) => old.includes(p.jointKey))) no(X.unexpected);
		// N2 to bitcoin: the histories' anchor pays the parent's value.
		const anchor = proof.fileLastProof(parent.histories[0]).anchorTx;
		if (anchor.txOut[ctx.parent.outputIndex]?.value !== value) no(X.value);
	}
	// The giver's fee, from R of the described transaction to B.
	const kinds: ('p2tr' | 'p2wpkh')[] = [];
	let inSats = 0n;
	for (const i of inputs) {
		const spent = i.tx.txOut[i.raw.vout] ?? no(X.unexpected);
		inSats += spent.value;
		if (i.assets.length) kinds.push('p2tr');
		else if (isP2wpkh(spent.pkScript)) kinds.push('p2wpkh');
		else if (
			i.raw.bip86 !== undefined &&
			spent.pkScript.length === 34 &&
			spent.pkScript[0] === 0x51
		)
			kinds.push('p2tr');
		else no(P.native);
	}
	const outSats = given.outputs.reduce((n, out) => n + integer(out.sats), 0n);
	const fee = inSats - BigInt(terms.contributions[terms.giver]) - outSats;
	const weight = conversionWeight(
		kinds,
		given.outputs.map((out) =>
			out.role === 'bitcoin'
				? within(X.unexpected, () => unhex(out.script).length)
				: 34
		)
	);
	if (
		fee < conversionFeeAt(terms.fees.feeratePerKw, weight) ||
		fee > BigInt(terms.fees.budgets[terms.giver])
	)
		no(X.fee);
	// N1 again: to an asset over the pair's histories, so the taker checks
	// too; to bitcoin over the parent's own files.
	if (
		!conversionProofsFit(
			toAsset ? 'to-asset' : 'to-bitcoin',
			toAsset
				? inputs.flatMap((i) => i.assets.map((a) => a.history.length))
				: parent!.histories.map((file) => proof.encodeFile(file).length),
			given.outputs.some((out) => out.role === 'asset-change')
		)
	)
		no(P.proofs);
	const outpoint = {
		hash: Buffer.from(ctx.parent.txid, 'hex').reverse(),
		index: ctx.parent.outputIndex
	};
	const funded: lightning.DualFundingInput[] = inputs.map((i) => ({
		owner: giver,
		serialId: BigInt(i.raw.serial),
		prevTx: i.tx,
		outputIndex: i.raw.vout,
		sequence: SEQUENCE,
		...(i.raw.bip86 !== undefined && {
			bip86InternalKey: within(X.unexpected, () => unhex(i.raw.bip86!, 33))
		}),
		...(i.assets.length && {
			assets: i.assets.map((a) => ({
				ownership: a.ownership,
				provenance: proof.decodeFile(a.history)
			}))
		})
	}));
	const outputs: lightning.DualFundingOutput[] = [
		{
			role: 'funding' as const,
			serialId: 2n,
			value:
				value +
				BigInt(terms.contributions.opener) +
				BigInt(terms.contributions.acceptor),
			internalKey: fundingKeyOf(bitcoin.fundingKeys)
		},
		...given.outputs.map((out): lightning.DualFundingOutput => {
			const common = {
				owner: giver,
				serialId: BigInt(out.serial),
				value: integer(out.sats)
			};
			return within(X.unexpected, (): lightning.DualFundingOutput => {
				if (out.role === 'bitcoin')
					return {
						...common,
						role: 'bitcoin',
						script: unhex(out.script),
						bip86InternalKey: unhex(out.key, 33)
					};
				const keys = {
					internalKey: unhex(out.key, 33),
					scriptKey: unhex(out.script, 33)
				};
				return out.role === 'asset-change'
					? { ...common, role: 'asset-change', ...keys }
					: {
							...common,
							role: 'withdrawal',
							...keys,
							amounts: out.amounts!.map((a) => ({
								assetId: unhex(a.assetId, 32),
								amount: integer(a.amount)
							}))
						};
			});
		})
	].sort(bySerial);
	const shared = { serialId: 0n, outpoint, sequence: SEQUENCE };
	const base = {
		attemptId: Buffer.from(ctx.attempt),
		termsDigest: Buffer.from(input.termsDigest),
		initiatorKey: unhex(pair[0].jointKey, 32),
		acceptorKey: unhex(pair[1].jointKey, 32),
		lockTime: bitcoin.lockTime,
		inputs: funded.sort(bySerial),
		outputs
	};
	const request: lightning.ConversionRequest = toAsset
		? {
				...base,
				...(given.group !== undefined && { groupKey: unhex(given.group, 33) }),
				direction: 'to-asset',
				seller: giver,
				parent: {
					...shared,
					internalKey: fundingKeyOf(bitcoin.parent.fundingKeys),
					valueSats: value
				},
				units: (terms.firstCommitment.units ?? []).map((u) => {
					const [initiator, acceptor] = order(u).map(BigInt);
					return { assetId: unhex(u.assetId, 32), initiator, acceptor };
				})
			}
		: {
				...base,
				...(parent!.groupKey && { groupKey: parent!.groupKey }),
				direction: 'to-bitcoin',
				buyer: giver,
				parent: {
					...shared,
					root: parent!.root,
					initiatorKey: parent!.initiatorKey,
					acceptorKey: parent!.acceptorKey,
					histories: parent!.histories,
					units: parent!.units
				}
			};
	const movements = lightning.conversionMovements(request);
	const description: IAssetConversionDescription = {
		inputs: [
			{
				serialId: 0n,
				txid: Buffer.from(outpoint.hash),
				vout: outpoint.index,
				sequence: SEQUENCE,
				isShared: true
			},
			...base.inputs.map((i) => ({
				serialId: i.serialId,
				txid: proof.txid(i.prevTx),
				vout: i.outputIndex,
				sequence: i.sequence,
				isShared: false,
				prevTx: proof.encodeTx(i.prevTx, false)
			}))
		],
		outputs: outputs.map((out) => ({
			serialId: out.serialId,
			kind:
				out.role === 'funding' || out.role === 'withdrawal'
					? out.role
					: 'change',
			valueSats: out.value,
			descriptorHash: descriptorHash(out)
		})),
		movements: movements.map((m) => ({
			assetId: hex(m.assetId),
			from: m.from,
			outputSerial: m.outputSerial,
			units: m.units
		})),
		parentUnits: toAsset
			? []
			: [...parent!.units]
					.sort((a, b) => Buffer.compare(a.assetId, b.assetId))
					.map((u) => ({
						assetId: hex(u.assetId),
						initiator: u.initiator,
						acceptor: u.acceptor
					})),
		feeBudgets: order(terms.fees.budgets).map(BigInt),
		relativeSatoshis: order(terms.contributions).map(BigInt),
		...(toAsset && {
			commitmentRecordLimits: htlcRecordLimits(
				bitcoin.candidate.maxAcceptedHtlcs,
				1
			)
		})
	};
	return { request, pair, ...(parent && { parent }), description };
}

/** The plan's last part: the frozen funding as both hosts give it. */
interface FinalPart {
	version: 1;
	transaction: string;
	fundingIndex: number;
	/** To an asset only. */
	root?: string;
	/** To an asset the bundle; to bitcoin the core's codec bytes, for the receipts (T3). */
	proofs: string;
	proofDigest: string;
	layoutDigest: string;
}

/** What the plan's calls read. */
export interface ConversionPlanInput {
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	attempt: string;
	direction: lightning.ConversionDirection;
	/** This side's splice role. */
	owner: Side;
	local: ConversionLocalPlan;
	plan: lightning.DualFundingPlan;
	layoutDigest: Buffer;
	parent?: ConversionParent;
	outpoint: { hash: Buffer; index: number };
}

/**
 * The plan's three calls, each through `once`: inside the wallet lock and
 * after the tombstone read, a stored part answers byte for byte; else the
 * call's work, then its part, in a transaction that reads the tombstone
 * again. Finalize's answer is always rebuilt from its part, so a replay
 * gives the same object: to bitcoin never a root or proofs.
 */
export function conversionPlan(
	input: ConversionPlanInput
): IAssetConversionPlan {
	const { wallet, store, attempt, owner, local, plan, parent } = input;
	const toAsset = input.direction === 'to-asset';
	const live = (tx: lightning.LightningStoreTransaction): void => {
		if (!requireLiveConversion(tx, attempt))
			no('Asset conversion context differs from its record');
	};
	const once = (
		part: 'consent' | 'auth' | 'final',
		action: () => Promise<Buffer>
	): Promise<Buffer> =>
		wallet.lock('wallet', async () => {
			const key = conversionPartKey(attempt, part);
			const kept = store.transaction((tx) => {
				live(tx);
				return tx.get(key);
			});
			if (kept !== undefined) return unbytes(kept);
			const result = await action();
			const first = store.transaction((tx) => {
				live(tx);
				const was = tx.get(key);
				if (was === undefined) tx.put(key, bytes(result));
				return was;
			});
			return first === undefined ? result : unbytes(first);
		});
	const acks = (
		consents: AssetOpenPair<Buffer>
	): lightning.DualFundingConsent => ({
		initiator: Buffer.from(consents[0]),
		acceptor: Buffer.from(consents[1])
	});
	const parentAt = point(input.outpoint);
	const joint =
		parent &&
		tapchannel.jointFundingScript(parent.initiatorKey, parent.acceptorKey)
			.scriptKey;
	/** This side's signature of a spend it proposed: the parent's share, or the giver's anchor. */
	const sign = (spend: lightning.DualFundingSpend): Promise<Buffer> => {
		if (parent && point(spend.outpoint) === parentAt) {
			if (
				!joint!.equals(spend.scriptKey) ||
				!parent.units.some((u) => u.assetId.equals(spend.assetId))
			)
				no(X.notProposed);
			return wallet.keys.signVirtualTx({
				key: tapgarden.keyFromRecord(parent.localJointKey),
				sigHash: spend.sigHash
			});
		}
		const record = local.selected.find(
			(r) =>
				r.anchorOutPoint === point(spend.outpoint) &&
				r.assetId === hex(spend.assetId) &&
				r.scriptKey === hex(spend.scriptKey)
		);
		if (!record?.scriptKeyDescriptor) return no(X.notProposed);
		return wallet.keys.signVirtualTx({
			key: tapgarden.keyFromRecord(record.scriptKeyDescriptor),
			sigHash: spend.sigHash,
			tapscriptRoot: record.scriptKeyTweak
				? unhex(record.scriptKeyTweak)
				: undefined
		});
	};
	/** The giver's units are still its own and reserved by the attempt's tag. */
	const held = async (): Promise<void> => {
		if (!local.selected.length) return;
		const tag = conversionReservation(attempt);
		const records = await wallet.stores.assets.listAssets();
		for (const r of local.selected) {
			const now = records.find(
				(c) =>
					c.assetId === r.assetId &&
					c.scriptKey === r.scriptKey &&
					c.anchorOutPoint === r.anchorOutPoint
			);
			if (
				!now ||
				now.spent ||
				now.spentExternally ||
				now.watchOnly ||
				now.asset !== r.asset ||
				now.reservedBy !== tag
			)
				no(X.reservation);
		}
	};
	const fundingOf = (raw: Buffer): IAssetConversionFunding => {
		const part = unpack<FinalPart>(raw);
		return {
			layoutDigest: unhex(part.layoutDigest, 32),
			transaction: unbytes(part.transaction),
			proofDigest: unhex(part.proofDigest, 32),
			...(toAsset && {
				fundingRoot: unhex(part.root!, 32),
				fundingProofs: unbytes(part.proofs)
			})
		};
	};
	return {
		digest: Buffer.from(plan.layoutDigest),
		consent: () =>
			once('consent', () =>
				wallet.keys.signVirtualTx({
					key: tapgarden.keyFromRecord(local.joint),
					sigHash: plan.layoutDigest
				})
			),
		authorize: (consents) =>
			once('auth', async () => {
				const spends = lightning
					.authorizeDualFunding(plan, acks(consents))
					.filter((s) => s.owner === owner);
				await held();
				const signatures: string[] = [];
				for (const spend of spends) signatures.push(hex(await sign(spend)));
				return pack(signatures);
			}),
		finalize: async (consents, authorizations) =>
			fundingOf(
				await once('final', async () => {
					const ack = acks(consents);
					const spends = lightning.authorizeDualFunding(plan, ack);
					const lists = within(X.authorizations, () => {
						if (authorizations.length !== 2) throw Error('two');
						return authorizations.map((raw) => unpack<string[]>(raw));
					});
					if (lists.some((list) => !Array.isArray(list))) no(X.authorizations);
					const used = [0, 0];
					const witnesses = spends.map((s) => {
						const side = s.owner === 'initiator' ? 0 : 1;
						const signature = lists[side][used[side]++];
						if (
							typeof signature !== 'string' ||
							!/^[0-9a-f]{128}$/.test(signature)
						)
							no(X.authorizations);
						return { ...s, signature: Buffer.from(signature, 'hex') };
					});
					if (lists.some((list, i) => list.length !== used[i]))
						no(X.authorizations);
					const complete = lightning.completeConversionFunding(
						plan,
						ack,
						witnesses
					);
					const transaction = bytes(proof.encodeTx(complete.transaction));
					const common = {
						version: 1 as const,
						transaction,
						fundingIndex: complete.fundingIndex
					};
					if (toAsset) {
						// The opening's bundle, without the splice's purpose.
						const proofs = encodeFundingEvidence(
							attempt,
							complete.prove().map((r) => r.provenance)
						);
						return pack({
							...common,
							root: hex(complete.fundingRoot!),
							proofs: bytes(proofs),
							proofDigest: hex(encoding.sha256(proofs)),
							layoutDigest: hex(input.layoutDigest)
						} satisfies FinalPart);
					}
					return pack({
						...common,
						proofs: bytes(complete.proofs!),
						proofDigest: hex(complete.proofDigest!),
						layoutDigest: hex(input.layoutDigest)
					} satisfies FinalPart);
				})
			)
	};
}
