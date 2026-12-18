import * as ecc from '@bitcoinerlab/secp256k1';
import { Transaction } from 'bitcoinjs-lib';
import { encoding, lightning, tapchannel } from 'ts-tap';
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
	pack,
	unbytes,
	unhex,
	unpack,
	type Side
} from './lightning-dual-funding-data';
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
	type IAssetConversionHostBranch,
	type IAssetConversionHostExitViews,
	type IAssetConversionTerms,
	type IAssetOpenExit,
	type OpeningRole
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The conversion's exits, their first half (#2151 T3a): the scope every
 * exit member checks its views against, the share each host signs and the
 * evidence each verifies. To an asset both hosts co-sign the candidate's
 * first commitment at the channel's state N with the fresh joint keys and
 * revocable payouts; to bitcoin nothing new is signed, since the candidate
 * is plain and the withdrawal transfer was signed at authorize.
 */

/** What the exit members refuse with, beside T2's texts. */
export const CONVERSION_EXIT_TEXTS = {
	frozen: 'Asset conversion exits need the frozen funding',
	funding: 'Asset conversion exit views differ from the frozen funding',
	terms: 'Asset conversion exit views differ from the terms',
	share: 'Unexpected asset conversion exit share',
	local: 'Asset conversion exit shares differ from the local share'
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

/** What the scope read and checked: the attempt's parts and the views, copied. */
export interface ExitScope {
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
	/** The views as checked, copied from the call's. */
	views: IAssetConversionHostExitViews;
}

/**
 * The attempt's parts, read in one transaction: the record this context's,
 * live and in an exit state, and every part the members read readable,
 * `final` with both authorizations' digests (a part T2b's code wrote has
 * none) and, to bitcoin, the `parent` part.
 */
const readParts = (
	store: lightning.LightningStore,
	ctx: IAssetConversionContext
): Omit<ExitScope, 'views'> => {
	const code = BeignetLightningErrorCode.ConversionRefused;
	const attempt = ctx.attempt.toString('hex');
	const direction = ctx.direction === 'to-asset' ? 'to-asset' : 'to-bitcoin';
	return store.transaction((tx) => {
		const record = readConversionAttempt(tx, attempt);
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
			return refuse(code, CONVERSION_PROPOSE_TEXTS.context);
		if (record.state === 'abandoned')
			refuse(code, CONVERSION_PROPOSE_TEXTS.abandoned);
		if (!EXIT_STATES.includes(record.state)) no(X.frozen);
		const toAsset = direction === 'to-asset';
		const part = (name: Parameters<typeof conversionPartKey>[1]): string => {
			const raw = tx.get(conversionPartKey(attempt, name));
			if (raw === undefined) throw Error('missing');
			return raw;
		};
		return within(X.frozen, () => {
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
				owner: ctx.isInitiator ? 'initiator' : 'acceptor',
				record,
				terms: JSON.parse(raw) as IAssetConversionTerms,
				local: storedConversionLocal(tx, attempt),
				pair: [pair[0], pair[1]],
				binding: unpack<ConversionBinding>(unbytes(part('binding'))),
				final,
				...(!toAsset && {
					parent: readConversionJson<ConversionParentPart>(part('parent'))
				})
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
 * balances, points, depths, roles, holder forms).
 */
export function exitScope(
	store: lightning.LightningStore,
	ctx: IAssetConversionContext,
	views: IAssetConversionHostExitViews
): ExitScope {
	const read = readParts(store, ctx);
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
	return { ...read, views: v };
}

/** An attempt's rows as one candidate round at N reads them: the fresh joint and payout keys and the terms' units. */
const candidateRequests = (
	s: ExitScope,
	ctx: IAssetConversionContext
): ReturnType<typeof updateRequest>[] => {
	const { views: v, final, pair, terms } = s;
	const me = ctx.isInitiator ? 0 : 1;
	const mine: OpeningRole = ctx.isOpener ? 'opener' : 'acceptor';
	const theirs: OpeningRole = ctx.isOpener ? 'acceptor' : 'opener';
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
		minimumDepth: s.binding.minimumDepth,
		transaction: final.transaction,
		root: final.root!,
		proofs: final.proofs,
		proofDigest: final.proofDigest
	};
	const inventory: FundingInventory = {
		outpoint,
		final: funding,
		keys: [pair[me].jointKey, pair[1 - me].jointKey],
		localKey: s.local.joint,
		payouts: [pair[me].payoutKey!, pair[1 - me].payoutKey!],
		balances: ledger.balances
	};
	// Generation 5 whatever the wallet enrolled with: the engine claims every
	// asset branch with the revocable payout once its store can recover an
	// asset splice, which the conversion's original wallet always can, so the
	// candidate's payouts are the revocable ones at N.
	const round: UpdateRound = {
		walletGeneration: 5,
		channelId: ctx.channelId,
		stateNumber: BigInt(ctx.parent.stateNumber),
		digest: Buffer.from(v.finalDigest),
		localIsInitiator: ctx.isInitiator,
		changes: [],
		terms: v.terms,
		members: [
			{
				outpoint,
				// The candidate's funding, never the parent's: every digest
				// names the candidate's outpoint.
				funding: v.candidate.funding,
				fundingRoot: unhex(final.root!, 32),
				fundingProofs: unbytes(final.proofs),
				local: v.candidate.local,
				remote: v.candidate.remote
			}
		]
	};
	const order: ('local' | 'remote')[] = ctx.isInitiator
		? ['local', 'remote']
		: ['remote', 'local'];
	return order.map((side) =>
		updateRequest(round, round.members[0], side, inventory, ledger)
	);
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
