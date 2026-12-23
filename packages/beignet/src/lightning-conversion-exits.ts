import * as ecc from '@bitcoinerlab/secp256k1';
import { Transaction } from 'bitcoinjs-lib';
import {
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden
} from 'ts-tap';
import { eraSpliceHead, spliceEra, storeRows } from './lightning-asset-era';
import {
	readConversionFinal,
	type ConversionFinalPart,
	type ConversionParentPart
} from './lightning-conversion-plan';
import {
	CONVERSION_PROPOSE_TEXTS,
	storedConversionLocal,
	type ConversionLocalPlan,
	type ConversionProposal
} from './lightning-conversion-propose';
import { conversionTermsDigest } from './lightning-conversion-terms';
import {
	conversionPartKey,
	conversionTermsKey,
	readConversionAttempt,
	readConversionJson,
	type ConversionAttemptRecord,
	type ConversionState
} from './lightning-dual-conversion-store';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	hex,
	ownedScript,
	pack,
	unbytes,
	unhex,
	unpack,
	type Side
} from './lightning-dual-funding-data';
import { checkDelayedExit } from './lightning-dual-splice-parent';
import { copyUpdateData } from './lightning-dual-update';
import { updateOutputs, updateRequest } from './lightning-dual-update-holder';
import type {
	FundingInventory,
	UpdateLedger
} from './lightning-dual-update-state';
import type { UpdateHolder, UpdateRound } from './lightning-dual-update-types';
import {
	scripts,
	type AssetOpenPair,
	type IAssetConversionContext,
	type IAssetConversionExitEvidence,
	type IAssetConversionExitReceipt,
	type IAssetConversionHostBranch,
	type IAssetConversionHostExitViews,
	type IAssetConversionTerms,
	type IAssetConversionWithdrawalReceipt,
	type IAssetExitBranch,
	type IAssetOpenExit,
	type IAssetSpliceHolderRecovery,
	type IFinalFundingReference,
	type IPlainExitBranch,
	type IPlainHolderRecovery,
	type OpeningRole
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The conversion's exits (#2151 T3): the scope every exit member checks its
 * views against, the share each host signs and the evidence each verifies
 * (T3a), and the receipt retain keeps (T3b). To an asset both hosts co-sign
 * the candidate's first commitment at the channel's state N with the fresh
 * joint keys and revocable payouts; to bitcoin nothing new is signed, since
 * the candidate is plain and the withdrawal transfer was signed at
 * authorize, and the buyer keeps one receipt per withdrawal movement.
 */

/** What the exit members refuse with, beside T2's texts. */
export const CONVERSION_EXIT_TEXTS = {
	frozen: 'Asset conversion exits need the frozen funding',
	funding: 'Asset conversion exit views differ from the frozen funding',
	terms: 'Asset conversion exit views differ from the terms',
	share: 'Unexpected asset conversion exit share',
	local: 'Asset conversion exit shares differ from the local share',
	exact: 'Asset conversion exit commitments differ from the signed views',
	withdrawals: 'Asset conversion withdrawals differ from the frozen funding'
} as const;

const X = CONVERSION_EXIT_TEXTS;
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

/** The states an exit member answers in: from the frozen funding until the attempt ends. */
export const EXIT_STATES: readonly ConversionState[] = [
	'prepared',
	'retained',
	'signed'
];
/** The engine's `MAX_MINIMUM_DEPTH`, which it applies to the opening record a depth comes from. */
const MAX_MINIMUM_DEPTH = 144;

/** The `binding` part prepare writes (#2151 T2b). */
export interface ConversionBinding {
	version: 1;
	layoutDigest: string;
	planDigest: string;
	minimumDepth: number;
	lockTime: number;
	/** The candidate's funding keys, initiator first. */
	fundingKeys: [string, string];
	fundingIndex: number;
}

/**
 * The engine's final digest (LAY:824-850): sha256 of its domain, the
 * layout digest, sha256 of the target type's bytes (never its hex text),
 * the candidate's hash in wire order, its root to an asset or 32 zero
 * bytes to bitcoin (never the parent's), both authorizations' sha256,
 * initiator first, and the proof digest.
 */
export function conversionFinalDigest(input: {
	layoutDigest: Buffer;
	targetType: string;
	transaction: Buffer;
	root?: Buffer;
	authorizations: AssetOpenPair<Buffer>;
	proofDigest: Buffer;
}): Buffer {
	return encoding.sha256(
		Buffer.concat([
			Buffer.from('beignet/asset-conversion/final/v1\0', 'ascii'),
			input.layoutDigest,
			encoding.sha256(Buffer.from(input.targetType, 'hex')),
			Transaction.fromBuffer(input.transaction).getHash(),
			input.root ?? Buffer.alloc(32),
			input.authorizations[0],
			input.authorizations[1],
			input.proofDigest
		])
	);
}

/**
 * What the shared part reader gives (#2151 T4a1): the attempt's record and
 * the parts every member reads, decoded, with `exits`, `funding` and
 * `cancel` as stored, which only the member that reads one decodes.
 */
export interface ConversionParts {
	attempt: string;
	toAsset: boolean;
	/** This side's splice role. */
	owner: Side;
	record: ConversionAttemptRecord;
	terms: IAssetConversionTerms;
	local: ConversionLocalPlan;
	/** Both proposals, initiator first. */
	pair: [ConversionProposal, ConversionProposal];
	binding: ConversionBinding;
	final: ConversionFinalPart;
	/** To bitcoin: the enrolled parent at N. */
	parent?: ConversionParentPart;
	/** The receipt retain kept (T3b), as stored. */
	exits?: string;
	/** What sign answered (T4a1), as stored. */
	funding?: string;
	/** The giver's last cancel answer (T4b1), as stored. */
	cancel?: string;
}

/** What the scope read and checked: the attempt's parts and the views, copied. */
export interface ExitScope extends ConversionParts {
	/** The views as checked, copied from the call's. */
	views: IAssetConversionHostExitViews;
}

/**
 * The context check of the shared part reader (#2151 T4a1, T3a's scope
 * check): the record is this context's in every field it keeps, else the
 * context text, also when there is none.
 */
export const conversionContextRecord =
	(ctx: IAssetConversionContext) =>
	(record: ConversionAttemptRecord | undefined): ConversionAttemptRecord => {
		const direction = ctx.direction === 'to-asset' ? 'to-asset' : 'to-bitcoin';
		if (
			!record ||
			record.channelId !== ctx.channelId ||
			record.peer !== ctx.peer ||
			record.isInitiator !== ctx.isInitiator ||
			record.isOpener !== ctx.isOpener ||
			record.direction !== direction ||
			record.parent?.txid !== ctx.parent.txid ||
			record.parent.outputIndex !== ctx.parent.outputIndex ||
			record.parent.stateNumber !== ctx.parent.stateNumber ||
			record.parent.type !== ctx.parent.type ||
			record.parent.channelType !== ctx.parent.channelType
		)
			return refuse(
				BeignetLightningErrorCode.ConversionRefused,
				CONVERSION_PROPOSE_TEXTS.context
			);
		return record;
	};

/**
 * The shared part reader (#2151 T4a1, factored from T3a's scope): in one
 * transaction the record, which `named` checks first (the context check, or
 * T4a2's by attempt id), then live and in one of `states`, else `text`;
 * then every part the members read, any missing or unreadable one `text`
 * too: the terms by their digest, the pair, `final` through the one
 * two-form reader with both authorizations' digests (a part T2b's code
 * wrote has none), the local plan, the binding and, to bitcoin, the
 * `parent` part. `exits`, `funding` and `cancel` come back as stored;
 * `exit-share` and `exit-evidence` are not read.
 */
export const readConversionParts = (
	store: lightning.LightningStore,
	attempt: string,
	named: (
		record: ConversionAttemptRecord | undefined
	) => ConversionAttemptRecord,
	states: readonly ConversionState[],
	text: string
): ConversionParts => {
	const code = BeignetLightningErrorCode.ConversionRefused;
	return store.transaction((tx) => {
		const record = named(readConversionAttempt(tx, attempt));
		if (record.state === 'abandoned')
			refuse(code, CONVERSION_PROPOSE_TEXTS.abandoned);
		if (!states.includes(record.state)) no(text);
		const toAsset = record.direction === 'to-asset';
		const part = (name: Parameters<typeof conversionPartKey>[1]): string => {
			const raw = tx.get(conversionPartKey(attempt, name));
			if (raw === undefined) throw Error('missing');
			return raw;
		};
		const exits = tx.get(conversionPartKey(attempt, 'exits'));
		const funding = tx.get(conversionPartKey(attempt, 'funding'));
		const cancel = tx.get(conversionPartKey(attempt, 'cancel'));
		return within(text, () => {
			const raw = tx.get(conversionTermsKey(attempt));
			if (
				raw === undefined ||
				conversionTermsDigest(raw).toString('hex') !== record.termsDigest
			)
				throw Error('terms');
			const pair = unpack<string[]>(unbytes(part('paired'))).map((p) =>
				unpack<ConversionProposal>(unbytes(p))
			);
			if (pair.length !== 2) throw Error('pair');
			const final = readConversionFinal(part('final'));
			if (
				!Array.isArray(final.authorizations) ||
				final.authorizations.length !== 2 ||
				!final.authorizations.every(
					(a) => typeof a === 'string' && /^[0-9a-f]{64}$/.test(a)
				)
			)
				throw Error('authorizations');
			return {
				attempt,
				toAsset,
				owner: record.isInitiator ? 'initiator' : 'acceptor',
				record,
				terms: JSON.parse(raw) as IAssetConversionTerms,
				local: storedConversionLocal(tx, attempt),
				pair: [pair[0], pair[1]],
				binding: unpack<ConversionBinding>(unbytes(part('binding'))),
				final,
				...(!toAsset && {
					parent: readConversionJson<ConversionParentPart>(part('parent'))
				}),
				...(exits !== undefined && { exits }),
				...(funding !== undefined && { funding }),
				...(cancel !== undefined && { cancel })
			};
		});
	});
};

/** A holder view as an update holder: one input, no witness, every output named once, no HTLC. */
const checkedHolder = (h: UpdateHolder): void => {
	const {
		toLocal,
		toRemote,
		anchorLocal,
		anchorRemote,
		htlcs,
		htlcOriginalIndices,
		...unknown
	} = h.outputMap;
	const indices = [toLocal, toRemote, anchorLocal, anchorRemote].filter(
		(i): i is number => i !== undefined
	);
	if (
		!Buffer.isBuffer(h.point) ||
		h.point.length !== 33 ||
		!ecc.isPoint(h.point) ||
		typeof h.localBalanceMsat !== 'bigint' ||
		h.localBalanceMsat < 0n ||
		typeof h.remoteBalanceMsat !== 'bigint' ||
		h.remoteBalanceMsat < 0n ||
		!Array.isArray(h.htlcs) ||
		h.htlcs.length ||
		!Array.isArray(h.htlcOutputs) ||
		h.htlcOutputs.length ||
		!Array.isArray(htlcs) ||
		htlcs.length ||
		!Array.isArray(htlcOriginalIndices) ||
		htlcOriginalIndices.length ||
		Object.keys(unknown).length ||
		!Number.isInteger(h.toSelfDelay) ||
		h.toSelfDelay < 1 ||
		h.toSelfDelay > 65535 ||
		!ecc.isPoint(h.keys.revocationPubkey) ||
		!ecc.isPoint(h.keys.localDelayedPubkey) ||
		h.tx.version !== 2 ||
		h.tx.ins.length !== 1 ||
		h.tx.ins[0].script.length ||
		h.tx.hasWitnesses() ||
		indices.some(
			(i) => !Number.isSafeInteger(i) || i < 0 || i >= h.tx.outs.length
		) ||
		new Set(indices).size !== indices.length ||
		indices.length !== h.tx.outs.length
	)
		throw Error('holder');
};

/** The funding script `keys` open, with `root` or without one. */
const opens = (
	f: IAssetConversionHostBranch['funding'],
	output: { script: Buffer } | undefined,
	root: Buffer | undefined
): boolean =>
	!!output &&
	typeof f.localFundingPubkey === 'string' &&
	typeof f.remoteFundingPubkey === 'string' &&
	f.localFundingPubkey !== f.remoteFundingPubkey &&
	scripts()
		.createTaprootFundingScript(
			unhex(f.localFundingPubkey, 33),
			unhex(f.remoteFundingPubkey, 33),
			undefined,
			root
		)
		.p2trOutput.equals(output.script);
/** The engine's key index, taken as given: a safe index of its key family. */
const keyIndex = (n: unknown): boolean =>
	Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= 0x7fffffff;

/**
 * The scope every exit member checks before any work and before any
 * replay answer (#2151 T3a, section 2): the attempt's parts, then the
 * views against them. The final digest is the engine's formula over the
 * parts; the candidate's funding is `final`'s transaction under the
 * binding's keys and, to an asset, `final`'s root; the parent's is the
 * context's outpoint, to bitcoin the `parent` part's funding under its
 * root; the terms, the roles, the depths the views name and every holder's
 * form are the attempt's. Refuses with the frozen-funding text (digests,
 * fundings, keys, roots, types) or the terms text (feerates, dusts,
 * balances, points, depths, roles, holder forms). To bitcoin from a
 * converted era's record member at its seed (#2151 T5b4c), each stored seed
 * exit's own delayed keys too, refused with "Signed opening exit differs
 * from the agreed owner and issuance"; the era is read through `spliceEra`
 * then, so a held era refuses with the held text, a seed-mismatched one
 * with its own, and an `era/` head that does not read with "Unreadable
 * asset conversion era".
 */
export function exitScope(
	store: lightning.LightningStore,
	ctx: IAssetConversionContext,
	views: IAssetConversionHostExitViews
): ExitScope {
	const read = readConversionParts(
		store,
		ctx.attempt.toString('hex'),
		conversionContextRecord(ctx),
		EXIT_STATES,
		X.frozen
	);
	const { toAsset, terms, binding, final, parent } = read;
	const v = within(X.funding, () => {
		const copy = copyUpdateData(views);
		if (!copy || typeof copy !== 'object') throw Error('views');
		return copy;
	});
	const me = ctx.isInitiator ? 0 : 1;
	const mine: OpeningRole = ctx.isOpener ? 'opener' : 'acceptor';
	const theirs: OpeningRole = ctx.isOpener ? 'acceptor' : 'opener';
	// The frozen funding: digests, fundings, keys, roots and types.
	within(X.funding, () => {
		const transaction = unbytes(final.transaction);
		const candidate = Transaction.fromBuffer(transaction);
		const root = toAsset ? unhex(final.root!, 32) : undefined;
		const digest = conversionFinalDigest({
			layoutDigest: unhex(binding.layoutDigest, 32),
			targetType: terms.targetType,
			transaction,
			root,
			authorizations: [
				unhex(final.authorizations![0], 32),
				unhex(final.authorizations![1], 32)
			],
			proofDigest: unhex(final.proofDigest, 32)
		});
		const c = v.candidate;
		const p = v.parent;
		const keys = binding.fundingKeys;
		if (
			!Buffer.isBuffer(v.finalDigest) ||
			!v.finalDigest.equals(digest) ||
			!Buffer.isBuffer(v.layoutDigest) ||
			hex(v.layoutDigest) !== binding.layoutDigest ||
			c.type !== (toAsset ? 'asset' : 'plain') ||
			p.type !== (toAsset ? 'plain' : 'asset') ||
			c.channelType !== terms.targetType ||
			p.channelType !== ctx.parent.channelType ||
			c.funding.fundingTxHex !== transaction.toString('hex') ||
			c.funding.fundingOutputIndex !== final.fundingIndex ||
			binding.fundingIndex !== final.fundingIndex ||
			c.funding.localFundingPubkey !== keys[me] ||
			c.funding.remoteFundingPubkey !== keys[1 - me] ||
			!keyIndex(c.funding.localFundingKeyIndex) ||
			!opens(c.funding, candidate.outs[final.fundingIndex], root) ||
			(c.type === 'asset'
				? !Buffer.isBuffer(c.fundingRoot) || !c.fundingRoot.equals(root!)
				: 'fundingRoot' in c) ||
			(toAsset ? v.withdrawals !== undefined : !Array.isArray(v.withdrawals))
		)
			throw Error('candidate');
		const parentTx = Transaction.fromHex(p.funding.fundingTxHex);
		const parentRoot =
			p.type === 'asset' ? unhex(parent!.fundingRoot, 32) : undefined;
		if (
			parentTx.getId() !== ctx.parent.txid ||
			p.funding.fundingOutputIndex !== ctx.parent.outputIndex ||
			!keyIndex(p.funding.localFundingKeyIndex) ||
			!opens(p.funding, parentTx.outs[p.funding.fundingOutputIndex], parentRoot)
		)
			throw Error('parent');
		if (p.type === 'asset') {
			// To bitcoin: the parent this host enrolled at N, under its root.
			const f = parent!.funding;
			if (
				!Buffer.isBuffer(p.fundingRoot) ||
				!p.fundingRoot.equals(parentRoot!) ||
				p.funding.fundingTxHex !== f.fundingTxHex ||
				p.funding.fundingOutputIndex !== f.fundingOutputIndex ||
				(f.localFundingPubkey !== undefined &&
					p.funding.localFundingPubkey !== f.localFundingPubkey) ||
				(f.remoteFundingPubkey !== undefined &&
					p.funding.remoteFundingPubkey !== f.remoteFundingPubkey) ||
				(f.localFundingKeyIndex !== undefined &&
					p.funding.localFundingKeyIndex !== f.localFundingKeyIndex)
			)
				throw Error('enrolled parent');
		} else if ('fundingRoot' in p) throw Error('plain parent root');
		// Every holder spends its own branch's funding outpoint.
		for (const [branch, tx, index] of [
			[p, parentTx, p.funding.fundingOutputIndex],
			[c, candidate, final.fundingIndex]
		] as const)
			for (const side of ['local', 'remote'] as const) {
				const input = branch[side].tx.ins[0];
				if (!input?.hash.equals(tx.getHash()) || input.index !== index)
					throw Error('holder input');
			}
	});
	// The terms: feerates, dusts, balances, points, depths, roles and forms.
	within(X.terms, () => {
		const t = v.terms;
		const c = v.candidate;
		const p = v.parent;
		const balances = terms.firstCommitment.balanceMsat;
		const points = [
			t.localBasepoints.paymentBasepoint,
			t.remoteBasepoints.paymentBasepoint
		];
		if (me) points.reverse();
		if (
			t.commitmentFeeratePerKw !==
				terms.firstCommitment.commitmentFeeratePerKw ||
			t.localDustLimitSatoshis !==
				Number(terms.candidate.dustLimitSats[mine]) ||
			t.remoteDustLimitSatoshis !==
				Number(terms.candidate.dustLimitSats[theirs]) ||
			v.originalInitiator !== ctx.isOpener ||
			v.fundingFeeratePerkw !== terms.fees.feeratePerKw ||
			!Array.isArray(v.paymentBasepoints) ||
			v.paymentBasepoints.length !== 2 ||
			v.paymentBasepoints.some(
				(b, i) => !Buffer.isBuffer(b) || hex(b) !== points[i]
			)
		)
			throw Error('terms');
		for (const side of ['local', 'remote'] as const) {
			checkedHolder(p[side]);
			checkedHolder(c[side]);
			if (
				c[side].localBalanceMsat !== BigInt(balances[mine]) ||
				c[side].remoteBalanceMsat !== BigInt(balances[theirs]) ||
				!c[side].point.equals(p[side].point)
			)
				throw Error('candidate holder');
			const held = parent?.holders?.[side];
			if (
				held &&
				(hex(p[side].point) !== held.point ||
					String(p[side].localBalanceMsat) !== held.localBalanceMsat ||
					String(p[side].remoteBalanceMsat) !== held.remoteBalanceMsat)
			)
				throw Error('parent holder');
		}
		// The depths, where the views name them (N7): the parent's within
		// the engine's bound, the candidate's the binding's lock depth.
		if (
			p.minimumDepth !== undefined &&
			(!Number.isSafeInteger(p.minimumDepth) ||
				p.minimumDepth < 1 ||
				p.minimumDepth > MAX_MINIMUM_DEPTH)
		)
			throw Error('parent depth');
		if (c.minimumDepth !== undefined && c.minimumDepth !== binding.minimumDepth)
			throw Error('candidate depth');
	});
	// To bitcoin, a converted era's record member at its seed (#2151 T5b4c,
	// contract v1.2 section 3): the parent's exits are the record's stored
	// seed exits, whose holders' own delayed keys the conversion's splice
	// loader leaves to the exit members, since no conversion part keeps a
	// holder's revocation key. The engine's own checks compare those exits
	// with the member its record writer built from the same stored bytes, so
	// this is the host's one check that each unit on a holder's own `to_local`
	// is locked to its payout key under the remedy at N; without it the host
	// would sign a funding whose parent, at N, pays its units to a key it
	// does not hold. It runs to bitcoin only: to an asset the parent is plain
	// and no era is read, as before. It sits outside the two blocks above, so
	// its text is the check's own and never theirs. A parent above the seed
	// keeps its round's checks, and an in-era child its splice's.
	if (!toAsset) {
		const era = spliceEra(store, ctx.channelId);
		if (
			era?.kind === 'conversion' &&
			String(era.seed.stateNumber) === ctx.parent.stateNumber &&
			!eraSpliceHead(storeRows(store), era) &&
			era.funding()?.outpoint === ctx.parent.txid + ':' + ctx.parent.outputIndex
		) {
			const local = era.local(),
				pair = era.participants();
			if (!local || !pair) throw Error('Missing original asset channel record');
			const own = local.owner === 'initiator' ? 0 : 1;
			// The context's parent as the core's `OutPoint`, as
			// `parentOutPoint(ctx)` builds it: hash in wire order.
			const outpoint = {
				hash: Buffer.from(ctx.parent.txid, 'hex').reverse(),
				index: ctx.parent.outputIndex
			};
			for (const side of ['local', 'remote'] as const)
				checkDelayedExit(
					parent!.exits[side],
					pair[side === 'local' ? own : 1 - own].payoutKey,
					ctx.channelId,
					ctx.parent.stateNumber,
					outpoint,
					v.parent[side].keys.revocationPubkey
				);
		}
	}
	return { ...read, views: v };
}

/**
 * The parts of a conversion to an asset that its seed's commitments are
 * built from (#2151 T5b4b, contract v1.2 section 2): `final`, the pair
 * (initiator first, as the part keeps it), the terms' units, the
 * binding's lock depth and this side's fresh joint key. A conversion's
 * scope is one; a converted era gives its own through `seedParts()`.
 */
export interface SeedParts {
	final: Pick<
		ConversionFinalPart,
		'transaction' | 'fundingIndex' | 'root' | 'proofs' | 'proofDigest'
	>;
	pair: readonly [
		Pick<ConversionProposal, 'jointKey' | 'payoutKey'>,
		Pick<ConversionProposal, 'jointKey' | 'payoutKey'>
	];
	terms: {
		firstCommitment: Pick<IAssetConversionTerms['firstCommitment'], 'units'>;
	};
	binding: Pick<ConversionBinding, 'minimumDepth'>;
	local: Pick<ConversionLocalPlan, 'joint'>;
}
/** The record's roles and the seed's state: the conversion's context, or a converted era's own. */
export interface SeedRoles {
	channelId: string;
	isInitiator: boolean;
	isOpener: boolean;
	/** The parent's state N, decimal: the seed's. */
	stateNumber: string;
}
/** The views the seed's two commitments are rebuilt from: the terms, the funding reference and each holder's. */
export interface SeedViews {
	finalDigest: Buffer;
	terms: UpdateRound['terms'];
	funding: UpdateRound['members'][number]['funding'];
	local: UpdateHolder;
	remote: UpdateHolder;
}

/**
 * The seed's two holder requests over `views` (#2151 T5b4b, contract v1.2
 * section 2, factored out of `candidateRequests`, which calls it with the
 * conversion's own candidate views, unchanged byte for byte). No part
 * keeps the conversion's engine views or its template txids, so a splice
 * at a seed N >= 1 rebuilds its parent's templates here from the splice's
 * own parent views: `updateRequest` checks each view's keys and delay
 * against the terms at its point, and each output's script against its
 * leafless tree, before the view's own transaction is taken as the
 * template. A view it refuses refuses the splice with its text.
 */
export const seedRequests = (
	parts: SeedParts,
	roles: SeedRoles,
	views: SeedViews
): Record<'local' | 'remote', ReturnType<typeof updateRequest>> => {
	const { final, pair, terms } = parts;
	const me = roles.isInitiator ? 0 : 1;
	const mine: OpeningRole = roles.isOpener ? 'opener' : 'acceptor';
	const theirs: OpeningRole = roles.isOpener ? 'acceptor' : 'opener';
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	const outpoint = tx.getId() + ':' + final.fundingIndex;
	const ledger: UpdateLedger = {
		balances: (terms.firstCommitment.units ?? []).map((u) => ({
			id: u.assetId,
			local: u[mine],
			peer: u[theirs]
		})),
		htlcs: [],
		next: { local: '0', peer: '0' }
	};
	const funding: FinalOpeningFunding = {
		fundingIndex: final.fundingIndex,
		minimumDepth: parts.binding.minimumDepth,
		transaction: final.transaction,
		root: final.root!,
		proofs: final.proofs,
		proofDigest: final.proofDigest
	};
	const inventory: FundingInventory = {
		outpoint,
		final: funding,
		keys: [pair[me].jointKey, pair[1 - me].jointKey],
		localKey: parts.local.joint,
		payouts: [pair[me].payoutKey!, pair[1 - me].payoutKey!],
		balances: ledger.balances
	};
	// Generation 5 whatever the wallet enrolled with: the engine claims every
	// asset branch with the revocable payout once its store can recover an
	// asset splice, which the conversion's original wallet always can, so the
	// candidate's payouts are the revocable ones at N.
	const round: UpdateRound = {
		walletGeneration: 5,
		channelId: roles.channelId,
		stateNumber: BigInt(roles.stateNumber),
		digest: Buffer.from(views.finalDigest),
		localIsInitiator: roles.isInitiator,
		changes: [],
		terms: views.terms,
		members: [
			{
				outpoint,
				// The candidate's funding, never the parent's: every digest
				// names the candidate's outpoint.
				funding: views.funding,
				fundingRoot: unhex(final.root!, 32),
				fundingProofs: unbytes(final.proofs),
				local: views.local,
				remote: views.remote
			}
		]
	};
	// Built in initiator-holder order, as `candidateRequests` always built
	// them, so when both views are refused the text is the one it gave.
	const order: ('local' | 'remote')[] = roles.isInitiator
		? ['local', 'remote']
		: ['remote', 'local'];
	const built = new Map(
		order.map((side) => [
			side,
			updateRequest(round, round.members[0], side, inventory, ledger)
		])
	);
	return { local: built.get('local')!, remote: built.get('remote')! };
};

/** An attempt's rows as one candidate round at N reads them: the fresh joint and payout keys and the terms' units, in initiator-holder order. */
const candidateRequests = (
	s: ExitScope,
	ctx: IAssetConversionContext
): ReturnType<typeof updateRequest>[] => {
	const v = s.views;
	const { local, remote } = seedRequests(
		s,
		{
			channelId: ctx.channelId,
			isInitiator: ctx.isInitiator,
			isOpener: ctx.isOpener,
			stateNumber: ctx.parent.stateNumber
		},
		{
			finalDigest: v.finalDigest,
			terms: v.terms,
			funding: v.candidate.funding,
			local: v.candidate.local,
			remote: v.candidate.remote
		}
	);
	return ctx.isInitiator ? [local, remote] : [remote, local];
};

/** One holder's signatures in a share: by issuance, in digest order. */
type HolderShare = { id: string; sig: string }[];
/** A share as both hosts pack it. */
type ExitShare =
	| {
			version: 1;
			kind: 'candidate';
			digest: string;
			/** Initiator's holder first. */
			holders: [HolderShare, HolderShare];
	  }
	| { version: 1; kind: 'withdrawals'; digest: string; proofDigest: string };

/**
 * This side's share (#2151 T3a, section 3). To an asset, each candidate
 * holder's joint commitment digests, in initiator-holder order, signed by
 * this side's fresh joint key and checked against it. To bitcoin nothing is
 * signed: the candidate is plain, the parent's exits at N are the enrolled
 * ones, and the withdrawal transfer was signed at authorize and bound by
 * the proof digest, so the share is an acknowledgment, equal at both hosts.
 */
export async function exitShare(
	s: ExitScope,
	ctx: IAssetConversionContext,
	sign: (sigHash: Buffer) => Promise<Buffer>
): Promise<Buffer> {
	const digest = hex(s.views.finalDigest);
	if (!s.toAsset)
		return pack({
			version: 1,
			kind: 'withdrawals',
			digest,
			proofDigest: s.final.proofDigest
		} satisfies ExitShare);
	const me = ctx.isInitiator ? 0 : 1;
	const key = unhex(s.pair[me].jointKey, 32);
	const holders: HolderShare[] = [];
	for (const c of candidateRequests(s, ctx)) {
		const signed: HolderShare = [];
		for (const { assetId, sigHash } of tapchannel.jointCommitmentDigests(
			c.req
		)) {
			const sig = await sign(sigHash);
			if (!ecc.verifySchnorr(sigHash, key, sig))
				throw Error('Local joint authorization does not verify');
			signed.push({ id: hex(assetId), sig: hex(sig) });
		}
		holders.push(signed);
	}
	return pack({
		version: 1,
		kind: 'candidate',
		digest,
		holders: [holders[0], holders[1]]
	} satisfies ExitShare);
}

/** A leaf in its public form. */
const publicLeaf = (
	l: { script: Buffer; leafVersion?: number } | undefined
): IAssetOpenExit['toLocal'] =>
	l && { script: hex(l.script), leafVersion: l.leafVersion };

/**
 * The evidence of both shares (#2151 T3a, section 4). To an asset each
 * candidate holder's commitment completed from both shares' signatures,
 * ours first, its output values unmoved; the parent written as `null`, as
 * the engine needs a plain branch's evidence. To bitcoin both shares are
 * this side's own bytes, and the evidence is the enrolled parent's exits,
 * the candidate written as `null`. A share that does not complete is
 * refused, never answered.
 */
export function exitEvidence(
	s: ExitScope,
	ctx: IAssetConversionContext,
	shares: AssetOpenPair<Buffer>,
	own: Buffer
): IAssetConversionExitEvidence {
	if (!s.toAsset) {
		if (!shares.every((share) => share.equals(own))) no(X.share);
		return { parent: s.parent!.exits, candidate: null };
	}
	const mine = ctx.isInitiator ? 0 : 1;
	const digest = hex(s.views.finalDigest);
	const pair = within(X.share, () =>
		shares.map((raw) => {
			const share = unpack<ExitShare>(raw);
			if (
				!share ||
				share.version !== 1 ||
				share.kind !== 'candidate' ||
				share.digest !== digest ||
				!Array.isArray(share.holders) ||
				share.holders.length !== 2 ||
				!share.holders.every((h) => Array.isArray(h))
			)
				throw Error('share');
			return share;
		})
	);
	const requests = candidateRequests(s, ctx);
	const completed = within(X.share, () =>
		requests.map((c, n) => {
			const ds = tapchannel.jointCommitmentDigests(c.req);
			const lists = pair.map((share) => share.holders[n]);
			if (lists.some((list) => list.length !== ds.length)) throw Error('count');
			const joint = ds.map(({ assetId }, i) => {
				if (lists.some((list) => list[i]?.id !== hex(assetId)))
					throw Error('issuance');
				return {
					assetId,
					firstSignature: unhex(lists[mine][i].sig, 64),
					secondSignature: unhex(lists[1 - mine][i].sig, 64)
				};
			});
			const { evidence } = updateOutputs(
				c,
				tapchannel.completeJointCommitment(c.req, joint)
			);
			return {
				toLocal: publicLeaf(evidence.toLocal),
				toRemote: publicLeaf(evidence.toRemote),
				proofs: hex(evidence.proofs)
			};
		})
	);
	// Back from initiator-holder order to this side's local and remote.
	return {
		parent: null,
		candidate: {
			local: completed[mine],
			remote: completed[1 - mine]
		}
	};
}

/** The `exit-evidence` part: both shares' digests and the evidence. */
export interface ExitEvidencePart {
	shares: [string, string];
	evidence: IAssetConversionExitEvidence;
}

/** The two shares' digests a stored `exit-evidence` is bound to (N3). */
export const shareDigests = (
	shares: AssetOpenPair<Buffer>
): [string, string] => [
	hex(encoding.sha256(shares[0])),
	hex(encoding.sha256(shares[1]))
];

/** The four commitments the engine hands retain: each branch's local, signed, and remote. */
export type ConversionExactCommitments = Record<
	'parent' | 'candidate',
	Record<'local' | 'remote', Transaction>
>;

/**
 * The plain parent's minimum depth where the engine's views name none
 * (#2151 T3b, section 14): the depth every released Beignet accepted
 * with. A foreign acceptor's other depth makes the engine refuse the
 * receipt before any funding signature, and the abandon releases.
 */
const ASSUMED_PLAIN_DEPTH = 3;

/** A funding reference by its five fields, as the engine keeps one. */
const fundingReference = (
	f: IFinalFundingReference
): IFinalFundingReference => ({
	fundingTxHex: f.fundingTxHex,
	fundingOutputIndex: f.fundingOutputIndex,
	localFundingPubkey: f.localFundingPubkey,
	remoteFundingPubkey: f.remoteFundingPubkey,
	localFundingKeyIndex: f.localFundingKeyIndex
});

/**
 * A holder view with the outputs its exit's proofs anchor (as DSX:476-490
 * reads them): the proofs' one anchor spends the branch's funding output
 * and has the view's outputs, values unmoved; their scripts replace the
 * view's leafless ones.
 */
const anchoredView = (
	view: UpdateHolder,
	exit: IAssetOpenExit,
	funding: Transaction,
	index: number
): Transaction => {
	const c = tapchannelmsg.decodeCommitment(unhex(exit.proofs));
	const assets = [...c.localAssets, ...c.remoteAssets];
	const template = assets[0]?.proof.anchorTx;
	const prev = template?.txIn[0]?.prevOut;
	const expected = Transaction.fromBuffer(view.tx.toBuffer());
	if (
		!template ||
		template.txIn.length !== 1 ||
		!prev?.hash.equals(funding.getHash()) ||
		prev.index !== index ||
		template.txOut.length !== expected.outs.length ||
		!assets.every((a) =>
			proof.encodeTx(a.proof.anchorTx).equals(proof.encodeTx(template))
		)
	)
		throw Error('anchor');
	template.txOut.forEach((out, i) => {
		if (BigInt(expected.outs[i].value) !== out.value) throw Error('value');
		expected.outs[i].script = Buffer.from(out.pkScript);
	});
	return expected;
};

/** `exact` as hex, copied: what a stored receipt's commitments are compared with. */
export const exactHex = (
	exact: ConversionExactCommitments
): Record<'parent' | 'candidate', Record<'local' | 'remote', string>> =>
	within(X.exact, () => {
		const copy = copyUpdateData(exact);
		const hexOf = (tx: unknown): string => {
			if (!(tx instanceof Transaction)) throw Error('transaction');
			return tx.toHex();
		};
		return {
			parent: {
				local: hexOf(copy.parent.local),
				remote: hexOf(copy.parent.remote)
			},
			candidate: {
				local: hexOf(copy.candidate.local),
				remote: hexOf(copy.candidate.remote)
			}
		};
	});

/**
 * `exact`, copied and checked (#2151 T3b, section 5 with N6): each of the
 * four spends its branch's funding outpoint; a remote one has no witness;
 * a local one, of either type, one 64-byte Schnorr signature its funding
 * output's key verifies (the parent's on the views' funding, the
 * candidate's on `final`'s); an asset branch's are its holder views with
 * the outputs its evidence's proofs anchor, which to an asset are
 * `updateOutputs`' own, since verify made those proofs from them; and to
 * bitcoin the parent's are the enrolled receipt's commitments where the
 * part has them. Else the commitments text.
 */
export function exactCommitments(
	s: ExitScope,
	exact: ConversionExactCommitments,
	evidence: IAssetConversionExitEvidence
): ConversionExactCommitments {
	return within(X.exact, () => {
		const copy = copyUpdateData(exact);
		const holders = ['local', 'remote'] as const;
		const branches = ['parent', 'candidate'] as const;
		const fundings = {
			parent: Transaction.fromHex(s.views.parent.funding.fundingTxHex),
			candidate: Transaction.fromBuffer(unbytes(s.final.transaction))
		};
		const indices = {
			parent: s.views.parent.funding.fundingOutputIndex,
			candidate: s.final.fundingIndex
		};
		const result = {} as ConversionExactCommitments;
		for (const b of branches) {
			const funding = fundings[b];
			const index = indices[b];
			const prevout = funding.outs[index];
			const pair = {} as Record<'local' | 'remote', Transaction>;
			for (const side of holders) {
				const tx = copy[b][side];
				if (!(tx instanceof Transaction)) throw Error('transaction');
				const input = tx.ins[0];
				if (
					tx.ins.length !== 1 ||
					!input.hash.equals(funding.getHash()) ||
					input.index !== index
				)
					throw Error('outpoint');
				if (side === 'remote') {
					if (tx.hasWitnesses()) throw Error('remote witness');
				} else {
					const w = input.witness;
					if (
						w.length !== 1 ||
						w[0].length !== 64 ||
						!ecc.verifySchnorr(
							tx.hashForWitnessV1(0, [prevout.script], [prevout.value], 0),
							prevout.script.subarray(2),
							w[0]
						)
					)
						throw Error('local signature');
				}
				const exit = evidence[b]?.[side];
				if (s.views[b].type === 'asset') {
					const bare = Transaction.fromBuffer(tx.toBuffer());
					bare.setWitness(0, []);
					if (
						!exit ||
						!bare
							.toBuffer()
							.equals(
								anchoredView(s.views[b][side], exit, funding, index).toBuffer()
							)
					)
						throw Error('outputs');
				}
				pair[side] = tx;
			}
			result[b] = pair;
		}
		const held = s.parent?.commitments;
		if (
			held &&
			(result.parent.local.toHex() !== held.local ||
				result.parent.remote.toHex() !== held.remote)
		)
			throw Error('enrolled commitments');
		return result;
	});
}

/** A branch's commitments, its funding outpoint and its reference, as the views and `exact` give them. */
const branchBase = (
	s: ExitScope,
	b: 'parent' | 'candidate',
	exact: ConversionExactCommitments
): Pick<
	IPlainExitBranch,
	| 'funding'
	| 'fundingTxid'
	| 'outputIndex'
	| 'localCommitment'
	| 'remoteCommitment'
> => {
	const f = s.views[b].funding;
	return {
		funding: fundingReference(f),
		fundingTxid: Transaction.fromHex(f.fundingTxHex).getId(),
		outputIndex: f.fundingOutputIndex,
		localCommitment: exact[b].local.toHex(),
		remoteCommitment: exact[b].remote.toHex()
	};
};

/**
 * A plain branch in the engine's form (SIG:294-338, :717-794): each
 * holder's point and balances from its view, at the terms' commitment
 * feerate, with no HTLC.
 */
const plainBranch = (
	s: ExitScope,
	b: 'parent' | 'candidate',
	exact: ConversionExactCommitments,
	minimumDepth: number
): IPlainExitBranch => {
	const v = s.views[b];
	const recovery = (h: UpdateHolder): IPlainHolderRecovery => ({
		point: hex(h.point),
		localBalanceMsat: String(h.localBalanceMsat),
		remoteBalanceMsat: String(h.remoteBalanceMsat),
		feeratePerKw: s.views.terms.commitmentFeeratePerKw,
		htlcs: []
	});
	const {
		funding,
		fundingTxid,
		outputIndex,
		localCommitment,
		remoteCommitment
	} = branchBase(s, b, exact);
	return {
		type: 'plain',
		channelType: v.channelType,
		minimumDepth,
		funding,
		fundingTxid,
		outputIndex,
		localCommitment,
		remoteCommitment,
		localRecovery: recovery(v.local),
		remoteRecovery: recovery(v.remote)
	};
};

/**
 * An asset branch in the engine's form (SIG:766-768, SQL:3692-3777): each
 * holder's point and balances from its view, its leaves from the
 * evidence, and its own balance output from the view's map whether or not
 * it holds units, as the engine names it on every asset branch it stores
 * (a giver with no unit on the candidate still names its `to_local`).
 */
const assetBranch = (
	s: ExitScope,
	b: 'parent' | 'candidate',
	exact: ConversionExactCommitments,
	o: {
		minimumDepth: number;
		fundingRoot: string;
		fundingProofs: string;
		exits: Record<'local' | 'remote', IAssetOpenExit>;
	}
): IAssetExitBranch => {
	const v = s.views[b];
	const leaf = (
		l: IAssetOpenExit['toLocal']
	): IAssetSpliceHolderRecovery['toLocal'] => (l ? { ...l } : null);
	const recovery = (side: 'local' | 'remote'): IAssetSpliceHolderRecovery => {
		const h = v[side];
		return {
			point: hex(h.point),
			localBalanceMsat: String(h.localBalanceMsat),
			remoteBalanceMsat: String(h.remoteBalanceMsat),
			ownedOutputIndex:
				(side === 'local' ? h.outputMap.toLocal : h.outputMap.toRemote) ?? null,
			toLocal: leaf(o.exits[side].toLocal),
			toRemote: leaf(o.exits[side].toRemote),
			htlcs: []
		};
	};
	const {
		funding,
		fundingTxid,
		outputIndex,
		localCommitment,
		remoteCommitment
	} = branchBase(s, b, exact);
	return {
		type: 'asset',
		feeratePerKw: s.views.terms.commitmentFeeratePerKw,
		minimumDepth: o.minimumDepth,
		funding,
		fundingTxid,
		outputIndex,
		fundingRoot: o.fundingRoot,
		fundingProofs: o.fundingProofs,
		localCommitment,
		localProofs: o.exits.local.proofs,
		remoteCommitment,
		remoteProofs: o.exits.remote.proofs,
		localRecovery: recovery('local'),
		remoteRecovery: recovery('remote')
	};
};

/**
 * To bitcoin, the buyer's withdrawal receipts (#2151 T3b, section 6 with
 * N4), checked before any write. The codec bytes are `final`'s, the ones
 * the proof digest binds, and name this attempt. Every withdrawal of the
 * views names the giver's one withdrawal (its serial and that serial's
 * place in the frozen funding), its owner by that serial, and one side's
 * whole units at N in the `parent` part, one entry per side that holds
 * any, so the entries add up to both sides' units. Each owned movement's
 * output and issuance has a codec file whose last proof sits in the
 * frozen funding at that output, holds the owned movements' units there,
 * and pays the asset script key and anchor internal key of this side's
 * withdrawal, which its import will claim with. One receipt per owned
 * movement, two into one output and issuance carrying the same file; the
 * taker owns none and answers `[]`. Else the withdrawals text.
 */
export function withdrawalReceipts(
	s: ExitScope,
	ctx: IAssetConversionContext
): IAssetConversionWithdrawalReceipt[] {
	return within(X.withdrawals, () => {
		const { views: v, final, pair, parent, local } = s;
		const transaction = proof.decodeTx(unbytes(final.transaction));
		const raw = unbytes(final.proofs);
		if (hex(encoding.sha256(raw)) !== final.proofDigest) throw Error('digest');
		const codec = lightning.decodeConversionProofs(raw);
		if (!codec.attemptId.equals(ctx.attempt)) throw Error('attempt');
		const g = pair.findIndex((p) => p.role === 'giver');
		const given = pair[g];
		const outs = given.outputs.filter((o) => o.role === 'withdrawal');
		if (outs.length !== 1) throw Error('withdrawal');
		const serial = BigInt(outs[0].serial);
		const serials = [2n, ...given.outputs.map((o) => BigInt(o.serial))].sort(
			(a, b) => (a < b ? -1 : a > b ? 1 : 0)
		);
		const index = serials.indexOf(serial);
		if (serials.length !== transaction.txOut.length) throw Error('outputs');
		const owner = (g === 0) === ctx.isInitiator ? 'local' : 'remote';
		const units = parent!.units;
		const entries = v.withdrawals ?? [];
		const sides = new Set<string>();
		for (const w of entries) {
			const row = units.find((u) => u.assetId === w.assetId);
			if (
				!row ||
				(w.from !== 'initiator' && w.from !== 'acceptor') ||
				w.outputSerial !== serial ||
				w.outputIndex !== index ||
				w.owner !== owner ||
				typeof w.units !== 'bigint' ||
				w.units <= 0n ||
				w.units !== BigInt(row[w.from]) ||
				sides.has(w.assetId + '/' + w.from)
			)
				throw Error('entry');
			sides.add(w.assetId + '/' + w.from);
		}
		// Every side's units at N leave, each in one movement.
		if (
			units.some((u) =>
				(['initiator', 'acceptor'] as const).some(
					(from) => BigInt(u[from]) > 0n && !sides.has(u.assetId + '/' + from)
				)
			)
		)
			throw Error('units');
		const owned = entries.filter((w) => w.owner === 'local');
		const files = new Map<string, Buffer>();
		for (const w of owned) {
			const key = w.outputIndex + '/' + w.assetId;
			if (files.has(key)) continue;
			const r = codec.receipts.find(
				(x) => x.outputIndex === w.outputIndex && hex(x.assetId) === w.assetId
			);
			const tip = r?.proof;
			const held = owned
				.filter(
					(m) => m.outputIndex === w.outputIndex && m.assetId === w.assetId
				)
				.reduce((n, m) => n + m.units, 0n);
			if (
				!r ||
				!tip ||
				tip.asset.amount !== held ||
				tip.inclusionProof.outputIndex !== w.outputIndex ||
				!proof
					.encodeTx(tip.anchorTx, false)
					.equals(proof.encodeTx(transaction, false)) ||
				!tip.asset.scriptKey.equals(ownedScript(local.withdrawalScript!)) ||
				!tip.inclusionProof.internalKey.equals(
					tapgarden.keyFromRecord(local.withdrawalAnchor!).pubKey
				)
			)
				throw Error('file');
			files.set(key, proof.encodeFile(r.provenance));
		}
		return owned.map((w) => ({
			outputIndex: w.outputIndex,
			assetId: w.assetId,
			units: String(w.units),
			proof: hex(files.get(w.outputIndex + '/' + w.assetId)!)
		}));
	});
}

/**
 * The receipt retain keeps and answers (#2151 T3b, section 5): both
 * branches built to the engine's forms from the views, `exact`, the
 * evidence and the parts, never from the engine's store, at the terms'
 * commitment feerate, which the engine takes for both candidates and the
 * asset parent; the candidate at the lock depth, an asset parent at the
 * `parent` part's, a plain parent at the depth the views name, else 3.
 */
export function exitReceipt(
	s: ExitScope,
	ctx: IAssetConversionContext,
	exact: ConversionExactCommitments,
	evidence: IAssetConversionExitEvidence,
	withdrawals: IAssetConversionWithdrawalReceipt[]
): IAssetConversionExitReceipt {
	const depth = s.binding.minimumDepth;
	return within(X.frozen, () => ({
		channelId: ctx.channelId,
		finalDigest: hex(s.views.finalDigest),
		stateNumber: ctx.parent.stateNumber,
		parent: s.toAsset
			? plainBranch(
					s,
					'parent',
					exact,
					s.views.parent.minimumDepth ?? ASSUMED_PLAIN_DEPTH
				)
			: assetBranch(s, 'parent', exact, {
					minimumDepth: s.parent!.minimumDepth,
					fundingRoot: s.parent!.fundingRoot,
					fundingProofs: s.parent!.fundingProofs,
					exits: evidence.parent!
				}),
		candidate: s.toAsset
			? assetBranch(s, 'candidate', exact, {
					minimumDepth: depth,
					fundingRoot: s.final.root!,
					fundingProofs: hex(unbytes(s.final.proofs)),
					exits: evidence.candidate!
				})
			: plainBranch(s, 'candidate', exact, depth),
		withdrawals
	}));
}
