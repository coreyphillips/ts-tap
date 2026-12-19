import { Transaction } from 'bitcoinjs-lib';
import type { lightning } from 'ts-tap';
import type {
	ConversionBinding,
	ExitEvidencePart
} from './lightning-conversion-exits';
import {
	storedConversionLocal,
	type ConversionProposal
} from './lightning-conversion-propose';
import { conversionTermsDigest } from './lightning-conversion-terms';
import {
	conversionNamespace,
	conversionPartKey,
	conversionTermsKey,
	readConversionAttempt,
	readConversionEra,
	readConversionFinal,
	readConversionJson,
	type ConversionAttemptRecord,
	type ConversionEraRow
} from './lightning-dual-conversion-store';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	hex,
	unbytes,
	unpack,
	type LocalPlan,
	type Proposal
} from './lightning-dual-funding-data';
import {
	spliceExitsAt,
	spliceNamespace,
	type ActiveSplice
} from './lightning-dual-splice-store';
import type {
	AssetOpenPair,
	IAssetConversionExitReceipt,
	IAssetConversionTerms,
	IAssetExitBranch,
	IAssetOpenExit
} from './lightning-engine';

/*
 * A channel's asset era (#2151): the funding its commitments, splices and
 * claims start from on this device. Era 0 is the channel's dual-funded
 * opening; a conversion this host confirmed adds an era, named by the
 * `era/` head its confirm writes (#2151 T5b1). Every read of a channel's
 * asset funding by its channel goes through this module, so a new era
 * reaches every site in one place.
 *
 * The era is read from this device's store and never from the engine's
 * context: each site checks that context against these rows, and read from
 * the context those checks would compare a value with itself. No host
 * context names an era: the host tells eras apart by their funding and
 * state numbers, never by the head's own `index`.
 */

const OPENING = 'dual-opening/v1/';
/** The opening's pointer to its attempt: the last of its rows written. */
const POINTER = OPENING + 'channel/';
/** The splice head of the channel's opening era (`dual-splice/v1/active/`). */
const ACTIVE = 'dual-splice/v1/active/';
/** Every refusal of a head, a record or a part that does not make an era. */
const UNREADABLE = 'Unreadable asset conversion era';
/** The current-era sites' refusal of a held era (US:135, SP:210). */
const HELD = 'Funding reorganization is awaiting reconciliation';

/** The conversion attempts' records and parts, every channel's. */
const ATTEMPTS = conversionNamespace + 'attempt/';

/** One row of the Lightning store by its whole key; undefined when absent. */
export type EraRows = (key: string) => string | undefined;
/** The whole keys of the Lightning store under a prefix, in key order. */
export type EraKeys = (prefix: string) => string[];

/** This side of an era, as the sites that serve every era read it. */
export type EraLocal = Pick<
	LocalPlan,
	'owner' | 'walletGeneration' | 'peer' | 'channelId' | 'joint' | 'payout'
>;
/** One side of an era, as the sites that serve every era read it. */
export type EraParticipant = Pick<
	Proposal,
	'jointKey' | 'payoutKey' | 'assets' | 'group'
>;
/** The signed exits of an era's first state, this device's and its peer's. */
export interface EraExits {
	local: IAssetOpenExit;
	remote: IAssetOpenExit;
}

/**
 * Era 0: the channel's dual-funded opening. Pairs are in the channel
 * opener's order, as the engine names a round's and a close's sides. Each
 * member reads its row on its first call and keeps it in this object, and
 * a missing row reads as undefined, so each site keeps its own refusal.
 * `local()` and `participants()` give the opening's whole records, which
 * only the opening's own verifiers read beyond `EraLocal` and
 * `EraParticipant`.
 */
export interface OpeningEra {
	readonly kind: 'opening';
	/** The engine's era number. */
	readonly index: 0;
	readonly channelId: string;
	/** The opening's attempt, lowercase hex: the key of the era's rows. */
	readonly attempt: string;
	/** The state the era starts at and the digest it binds: none at an opening. */
	readonly seed: { readonly stateNumber: 0n; readonly digest?: undefined };
	/**
	 * Set when a later conversion of the channel is stuck (#2151 T5b1): the
	 * opening is current again, and the engine holds the channel on it.
	 */
	readonly hold?: 'stuck';
	/** This side's plan: `local/<attempt>`. */
	local(): LocalPlan | undefined;
	/** Both proposals, initiator first: `paired/<attempt>`. */
	participants(): AssetOpenPair<Proposal> | undefined;
	/** The confirmed funding: `final/<attempt>`. */
	funding(): FinalOpeningFunding | undefined;
	/** The exits signed at state 0: `exits/<attempt>`. */
	exits(): EraExits | undefined;
	/**
	 * The base64 input histories of both proposals, initiator first, all
	 * gathered before the caller decodes one: a proposal with no `inputs`
	 * throws here even where the other's files would match. No writer keeps
	 * one: `checkedPair` refuses it, and `publicRequest` decodes every
	 * history, before `paired/` is kept.
	 */
	issuanceFiles(): string[] | undefined;
}

/**
 * A conversion era's funding (#2151 T5b1): the conversion's candidate as
 * its `final` part keeps it. No field name is shared with
 * `FinalOpeningFunding`, so no site that reads an opening's funding takes
 * this one by its shape alone.
 */
export interface ConversionEraFunding {
	/** The funding outpoint, display-order txid and output: the record's funding. */
	readonly outpoint: string;
	/** The funding output's tapscript root, 32 bytes in hex. */
	readonly eraRoot: string;
	/** The candidate with no witnesses, base64, as `final` keeps it. */
	readonly stripped: string;
	/** The funding output's value. */
	readonly valueSats: bigint;
}

/**
 * A conversion's retained `exits` receipt as a claim reads it (#2151
 * T5b2): its candidate branch an asset one, the funding the era's claims
 * spend.
 */
export type ConversionEraReceipt = IAssetConversionExitReceipt & {
	candidate: IAssetExitBranch;
};

/**
 * Era k: a conversion of the channel to an asset that this host confirmed
 * (#2151 T5b1), from its `era/` head, its attempt's record and the parts
 * the attempt's steps wrote, which no step deletes for a head's attempt.
 * Pairs are in the channel opener's order, though the parts keep them in
 * the conversion's own initiator order. Each member reads its rows on its
 * first call and keeps them, and a missing or unreadable part reads as
 * undefined, so each site keeps its own refusal. Making one reads the
 * head, the record and `final`, for the cross-checks. A claim's era
 * (#2151 T5b2) is made from the record alone, with no head: its `index`
 * is -1 and it has no `hold`.
 */
export interface ConversionEra {
	readonly kind: 'conversion';
	/** The host's own era number from the head, -1 for a claim's: never compared with the engine's. */
	readonly index: number;
	readonly channelId: string;
	/** The conversion's attempt, lowercase hex: the key of the era's rows. */
	readonly attempt: string;
	/** The conversion's final digest, 64 hex, from its record (#2151 T5b2). */
	readonly finalDigest: string;
	/** Whether this side opened the channel, from its record (#2151 T5b2). */
	readonly isOpener: boolean;
	/** The parent's state N, which the era starts at; its digest is not known here. */
	readonly seed: { readonly stateNumber: bigint; readonly digest?: undefined };
	/**
	 * Set when the engine holds the channel: `reconciling` after a
	 * retraction of this conversion, `stuck` when a later conversion over
	 * this era is stuck and this era is current again.
	 */
	readonly hold?: 'reconciling' | 'stuck';
	/** This side, with `owner` its role as the channel's opener or acceptor. */
	local(): EraLocal | undefined;
	/** Both sides, opener first: their keys, seed units and the giver's group. */
	participants(): AssetOpenPair<EraParticipant> | undefined;
	/** The era's funding: the conversion's candidate. */
	funding(): ConversionEraFunding | undefined;
	/** The seed's exits, this side's and its peer's, from `exit-evidence`. */
	exits(): EraExits | undefined;
	/** The quote giver's input histories, for the issuance's decimals. */
	issuanceFiles(): string[] | undefined;
	/**
	 * The `exits` receipt the conversion's retain kept (#2151 T5b2): the
	 * claims' proofs and commitments of the candidate at the seed. It reads
	 * only as this era's own, else as undefined, as a part that does not
	 * read: the channel's, the record's final digest and its parent's state,
	 * with an asset candidate.
	 */
	receipt(): ConversionEraReceipt | undefined;
	/** The candidate's lock depth, `binding.minimumDepth` (#2151 T5b2). */
	depth(): number | undefined;
}

/** A channel's asset era: its opening's, or a conversion's. */
export type AssetEra = OpeningEra | ConversionEra;

/**
 * `read` on the first call and its value on every later one. A site makes
 * its era once per call, and an era's rows never change once its head or
 * pointer exists, so a value kept for the call is the one a fresh read
 * would give; nothing is kept across calls.
 */
const once = <T>(read: () => T): (() => T) => {
	let done = false;
	let value: T | undefined;
	return (): T => {
		if (!done) {
			value = read();
			done = true;
		}
		return value as T;
	};
};

/** A row `save` wrote: JSON. */
const saved = <T>(rows: EraRows, key: string): T | undefined => {
	const raw = rows(key);
	return raw === undefined ? undefined : (JSON.parse(raw) as T);
};
/** A row `keep` wrote: the JSON of a packed value's base64. */
const kept = <T>(rows: EraRows, key: string): T | undefined => {
	const raw = rows(key);
	return raw === undefined
		? undefined
		: unpack<T>(unbytes(JSON.parse(raw) as string));
};
/** `read`'s value, or undefined where it throws: a part that does not read. */
const readable = <T>(read: () => T | undefined): T | undefined => {
	try {
		return read();
	} catch {
		return undefined;
	}
};
/**
 * `rows` as a transaction that can only get, for the conversion store's own
 * readers, which take a transaction and read nothing else of it.
 */
const getOnly = (rows: EraRows): lightning.LightningStoreTransaction =>
	({ get: rows }) as unknown as lightning.LightningStoreTransaction;
/** A funding outpoint of a transaction in base64: its display-order txid and output. */
const outpointOf = (transaction: string, index: number): string =>
	Transaction.fromBuffer(unbytes(transaction)).getId() + ':' + index;

/**
 * The attempt of the channel's dual-funded opening, or undefined when it
 * has none: the opening by name, whatever era is current, for the steps
 * that belong to the opening in every era.
 */
export function openingAttempt(
	rows: EraRows,
	channelId: string
): string | undefined {
	const pointer = rows(POINTER + channelId);
	return pointer === undefined
		? undefined
		: hex(unbytes(JSON.parse(pointer) as string));
}

/**
 * The opening's era read through `rows`, from its pointer alone, or
 * undefined when the channel has none on this device: whatever era is
 * current, and never reading the `era/` head (#2151 T5b1). A claim on an
 * era 0 funding reads it (#2151 T5b2), and so does the backup, and the
 * conversion's own ledger reads it until the sites that convert read the
 * era. Making it reads the pointer only, and a malformed pointer throws as
 * `unbytes` refuses it.
 */
export function openingEra(
	rows: EraRows,
	channelId: string
): OpeningEra | undefined {
	const attempt = openingAttempt(rows, channelId);
	if (attempt === undefined) return undefined;
	const row = (name: string): string => OPENING + name + '/' + attempt;
	const participants = once(() =>
		kept<AssetOpenPair<Proposal>>(rows, row('paired'))
	);
	return {
		kind: 'opening',
		index: 0,
		channelId,
		attempt,
		seed: { stateNumber: 0n },
		local: once(() => saved<LocalPlan>(rows, row('local'))),
		participants,
		funding: once(() => kept<FinalOpeningFunding>(rows, row('final'))),
		exits: once(() => kept<EraExits>(rows, row('exits'))),
		issuanceFiles: (): string[] | undefined =>
			participants()?.flatMap((p) =>
				p.inputs.flatMap((input) => input.assets.map((a) => a.history))
			)
	};
}

/** What a head, or the stuck head's `previous`, names of its attempt. */
export interface ConversionEraExpect {
	/** The final digest the record must hold. */
	finalDigest: string;
	/** The era's type, which the record's direction must give. */
	type?: 'asset' | 'plain';
	/** The seed's state, which must be the record's parent's. */
	stateNumber?: string;
	/** The funding, which `final`'s candidate output must be. */
	funding?: string;
}

/**
 * The era a conversion's attempt makes on `channelId` (#2151 T5b1), read
 * through the conversion store's own readers over a get-only view of
 * `rows`. Its cross-checks tie the attempt to what names it, each refused
 * with "Unreadable asset conversion era", so an era is never made from a
 * record of another channel or digest, or from parts of another funding:
 * - the record must be present, read, be live and name `channelId`, with
 *   both roles and a decimal parent state, so the seed and the opener-order
 *   map below have what they read;
 * - its final digest must be `expect`'s;
 * - with `expect.type`, its direction must give that type;
 * - with `expect.stateNumber`, its parent's state must be that seed's;
 * - with `expect.funding`, `final` must read and its candidate output be
 *   that funding: an era's funding is what tells it apart, so it is checked
 *   when the era is made, never left to a member.
 * A head names all four. The stuck head's `previous` names only its digest
 * and index, so its type and funding come from the stuck record's parent,
 * and no state is checked. Every other part reads as undefined when it is
 * missing or does not read, member by member. A claim's era (#2151 T5b2)
 * names all four from the record itself, with no head, and `claimEra`
 * skips an abandoned attempt, whose parts an abandon deletes; a head's
 * attempt is never abandoned (confirm requires it live).
 */
export function conversionEraOf(
	rows: EraRows,
	channelId: string,
	attempt: string,
	index: number,
	expect: ConversionEraExpect
): ConversionEra {
	const tx = getOnly(rows);
	const no = (): never => {
		throw Error(UNREADABLE);
	};
	let record: ConversionAttemptRecord | undefined;
	try {
		record = readConversionAttempt(tx, attempt);
	} catch {
		return no();
	}
	if (
		!record ||
		record.state === 'abandoned' ||
		record.channelId !== channelId ||
		typeof record.isInitiator !== 'boolean' ||
		typeof record.isOpener !== 'boolean' ||
		typeof record.parent?.stateNumber !== 'string' ||
		!/^(0|[1-9][0-9]*)$/.test(record.parent.stateNumber) ||
		record.finalDigest !== expect.finalDigest ||
		(expect.type !== undefined &&
			expect.type !== (record.direction === 'to-asset' ? 'asset' : 'plain')) ||
		(expect.stateNumber !== undefined &&
			expect.stateNumber !== record.parent.stateNumber)
	)
		return no();
	const r = record;
	const funding = readable((): ConversionEraFunding | undefined => {
		const raw = tx.get(conversionPartKey(attempt, 'final'));
		if (raw === undefined) return undefined;
		const final = readConversionFinal(raw);
		const transaction = Transaction.fromBuffer(unbytes(final.transaction));
		const output = transaction.outs[final.fundingIndex];
		if (!output || !/^[0-9a-f]{64}$/.test(final.root ?? '')) return undefined;
		return {
			outpoint: outpointOf(final.transaction, final.fundingIndex),
			eraRoot: final.root!,
			stripped: final.transaction,
			valueSats: BigInt(output.value)
		};
	});
	if (expect.funding !== undefined && funding?.outpoint !== expect.funding)
		return no();
	// The parts keep a conversion's pair in its own initiator's order, and
	// every round, claim and seed names the channel opener's: the pair is
	// swapped exactly when this side's two roles differ. The taker always
	// starts a conversion, so the giver and taker are its acceptor and
	// initiator, and the four role combinations are each side of a world
	// where the taker opened the channel and of one where the giver did.
	const swap = r.isInitiator !== r.isOpener;
	const pair = once(() =>
		readable(() => {
			const raw = tx.get(conversionPartKey(attempt, 'paired'));
			if (raw === undefined) return undefined;
			const ps = unpack<string[]>(unbytes(raw)).map((p) =>
				unpack<ConversionProposal>(unbytes(p))
			);
			return ps.length === 2 ? ps : undefined;
		})
	);
	const giver = (): ConversionProposal | undefined => {
		const givers = pair()?.filter((p) => p.role === 'giver');
		return givers?.length === 1 ? givers[0] : undefined;
	};
	const terms = once(() =>
		readable(() => {
			const raw = tx.get(conversionTermsKey(attempt));
			if (
				raw === undefined ||
				conversionTermsDigest(raw).toString('hex') !== r.termsDigest
			)
				return undefined;
			return JSON.parse(raw) as IAssetConversionTerms;
		})
	);
	return {
		kind: 'conversion',
		index,
		channelId,
		attempt,
		// The record's own, which the check above made `expect`'s.
		finalDigest: expect.finalDigest,
		isOpener: r.isOpener,
		seed: { stateNumber: BigInt(r.parent.stateNumber) },
		// `owner` is the opener role, which every reader of `EraLocal.owner`
		// indexes the opener-ordered pair by, never the plan's `owner`, which
		// is this side's splice role. Generation 5: the engine claims every
		// asset branch of a conversion with the revocable payout.
		local: once(() =>
			readable(() => {
				const plan = storedConversionLocal(tx, attempt);
				if (!plan.joint || !plan.payout) return undefined;
				return {
					owner: r.isOpener ? ('initiator' as const) : ('acceptor' as const),
					walletGeneration: 5 as const,
					peer: r.peer,
					channelId: r.channelId,
					joint: plan.joint,
					payout: plan.payout
				};
			})
		),
		// Each side's `assets` are its seed units from the terms by opener
		// role, so `assets` means the era's first-state units wherever it is
		// read; the group is the giver's, the one proposal that names it.
		participants: once(() =>
			readable((): AssetOpenPair<EraParticipant> | undefined => {
				const ps = pair();
				const g = giver();
				const units = terms()?.firstCommitment?.units;
				if (
					!ps ||
					!g ||
					!Array.isArray(units) ||
					ps.some((p) => typeof p.payoutKey !== 'string')
				)
					return undefined;
				const [first, second] = swap ? [ps[1], ps[0]] : [ps[0], ps[1]];
				const side = (
					p: ConversionProposal,
					role: 'opener' | 'acceptor'
				): EraParticipant => ({
					jointKey: p.jointKey,
					payoutKey: p.payoutKey!,
					assets: units.map((u) => ({ id: u.assetId, units: u[role] })),
					...(g.group !== undefined && { group: g.group })
				});
				return [side(first, 'opener'), side(second, 'acceptor')];
			})
		),
		funding: (): ConversionEraFunding | undefined => funding,
		exits: once(() =>
			readable((): EraExits | undefined => {
				const raw = tx.get(conversionPartKey(attempt, 'exit-evidence'));
				if (raw === undefined) return undefined;
				const candidate = unpack<ExitEvidencePart>(unbytes(raw)).evidence
					.candidate;
				return candidate?.local && candidate.remote
					? { local: candidate.local, remote: candidate.remote }
					: undefined;
			})
		),
		issuanceFiles: once(() =>
			readable(() =>
				giver()?.inputs.flatMap((input) => input.assets.map((a) => a.history))
			)
		),
		// The receipt is this era's only when it names it: a receipt of
		// another channel, digest or state, or one with a plain candidate,
		// reads as one that does not read, so a claim's receipt text refuses
		// it, never a match over another conversion's proofs. Its proofs are
		// the evidence's, copied into the candidate at the retain, so no
		// claim reads `exit-evidence`.
		receipt: once(() =>
			readable((): ConversionEraReceipt | undefined => {
				const raw = tx.get(conversionPartKey(attempt, 'exits'));
				if (raw === undefined) return undefined;
				const exits = readConversionJson<IAssetConversionExitReceipt>(raw);
				return exits.channelId === channelId &&
					exits.finalDigest === expect.finalDigest &&
					exits.stateNumber === r.parent.stateNumber &&
					exits.candidate?.type === 'asset'
					? (exits as ConversionEraReceipt)
					: undefined;
			})
		),
		depth: once(() =>
			readable(() => {
				const raw = tx.get(conversionPartKey(attempt, 'binding'));
				if (raw === undefined) return undefined;
				const depth = unpack<ConversionBinding>(unbytes(raw)).minimumDepth;
				return Number.isSafeInteger(depth) ? depth : undefined;
			})
		)
	};
}

/**
 * The channel's `era/` head through T4a2's reader, with `ended` strict:
 * absent or `'stuck'`, else "Unreadable asset conversion era". T4a2's
 * reader stays tolerant of `ended`, since the lock and the revert must
 * read a head a later build marked; here the head decides the current era,
 * and an end this build does not know must not read as a live era.
 */
const eraHead = (
	rows: EraRows,
	channelId: string
): ConversionEraRow | undefined => {
	const head = readConversionEra(getOnly(rows), channelId);
	if (head && head.ended !== undefined && head.ended !== 'stuck')
		throw Error(UNREADABLE);
	return head;
};

/**
 * A stuck head's era: the era its conversion started from, current again
 * and held. The stuck record's own `parent` decides, not the chain of
 * heads: after a confirm this host missed, the head before it can be of
 * another era than the one the stuck conversion spent. A plain parent
 * gives no era; an asset parent gives the era whose funding is the
 * parent's outpoint: the head's `previous`, else the opening, through the
 * opening's splice head when one stands, since that was the live funding
 * when the conversion started. Anything else does not read.
 */
const stuckEra = (
	rows: EraRows,
	channelId: string,
	head: ConversionEraRow
): AssetEra | undefined => {
	const no = (): never => {
		throw Error(UNREADABLE);
	};
	let record: ConversionAttemptRecord | undefined;
	try {
		record = readConversionAttempt(getOnly(rows), head.attempt);
	} catch {
		return no();
	}
	// The stuck record is the head's own, as a head is checked for its era.
	if (
		!record ||
		record.state === 'abandoned' ||
		record.channelId !== channelId ||
		record.finalDigest !== head.finalDigest ||
		head.type !== (record.direction === 'to-asset' ? 'asset' : 'plain') ||
		record.parent?.stateNumber !== head.stateNumber
	)
		return no();
	const parent = record.parent;
	if (parent.type === 'plain') return undefined;
	if (parent.type !== 'asset') return no();
	const at = parent.txid + ':' + parent.outputIndex;
	if (head.previous)
		return {
			...conversionEraOf(
				rows,
				channelId,
				head.previous.attempt,
				head.previous.index,
				{ finalDigest: head.previous.finalDigest, type: 'asset', funding: at }
			),
			hold: 'stuck'
		};
	const opening = openingEra(rows, channelId);
	if (!opening) return no();
	const live = readable(() => {
		const active = kept<ActiveSplice>(rows, ACTIVE + channelId);
		if (active) return active.outpoint;
		const funding = opening.funding();
		return funding && outpointOf(funding.transaction, funding.fundingIndex);
	});
	if (live !== at) return no();
	return { ...opening, hold: 'stuck' };
};

/**
 * The channel's current asset era read through `rows`, or undefined when
 * the channel has none on this device (#2151 T5b1, contract v1.2 section
 * 2). The `era/` head comes first:
 * - none: the opening's era, or undefined without an opening. A retraction
 *   or a stuck revert before this host's confirm, and a late settle, hold
 *   the channel with no head that names their attempt: the engine's hold
 *   refuses them before any site here;
 * - a head that does not read throws, which is the reading site's refusal;
 * - a head of a conversion to bitcoin: undefined, the channel has no asset
 *   era;
 * - a head of a conversion to an asset: its era, held `reconciling` when a
 *   retraction marked it;
 * - a stuck head: the era its conversion started from, held (`stuckEra`).
 * Only the profile view reads it; every current-era site reads `assetEra`.
 * An era made over a transaction's `get` is used only inside that
 * transaction: a member read after it ends would find the transaction
 * gone.
 */
export function readAssetEra(
	rows: EraRows,
	channelId: string
): AssetEra | undefined {
	const head = eraHead(rows, channelId);
	if (head === undefined) return openingEra(rows, channelId);
	if (head.ended === 'stuck') return stuckEra(rows, channelId, head);
	if (head.type === 'plain') return undefined;
	const era = conversionEraOf(rows, channelId, head.attempt, head.index, {
		finalDigest: head.finalDigest,
		type: head.type,
		stateNumber: head.stateNumber,
		funding: head.funding.txid + ':' + head.funding.outputIndex
	});
	return head.reconciling ? { ...era, hold: 'reconciling' } : era;
}

/** The rows of `store`, one transaction per row, as `stored` reads them. */
export const storeRows =
	(store: lightning.LightningStore): EraRows =>
	(key: string): string | undefined =>
		store.transaction((tx) => tx.get(key));

/**
 * The one entry of every current-era site (#2151 T5b1, contract v1.2
 * section 4): the channel's current era in `store` when it is a live
 * opening, else undefined. A conversion era answers undefined, so each
 * site takes its no-era path with its own text until a later version
 * widens this gate for that site: before then no site may splice, update
 * or recover over a funding it was not built for. A held opening throws
 * the held text before any site reads it, since the engine holds the
 * channel on that funding, and a site that read it as live would act on
 * a funding a reorganisation may yet take back.
 */
export const assetEra = (
	store: lightning.LightningStore,
	channelId: string
): OpeningEra | undefined => {
	const era = readAssetEra(storeRows(store), channelId);
	if (era === undefined || era.kind === 'conversion') return undefined;
	if (era.hold !== undefined) throw Error(HELD);
	return era;
};

/** The keys of `store` under a prefix, one transaction a call, as `storeRows` reads rows. */
export const storeKeys =
	(store: lightning.LightningStore): EraKeys =>
	(prefix: string): string[] =>
		store.transaction((tx) => tx.keys(prefix));

/** A conversion's candidate output as its `final` part keeps it. */
const finalOutpoint = (raw: string): string => {
	const final = readConversionFinal(raw);
	return outpointOf(final.transaction, final.fundingIndex);
};

/**
 * The era a claim on `funding` belongs to (#2151 T5b2, contract v1.2
 * section 1), read through `rows` and `keys`, with the funding the claim's
 * own: the engine names the commitment's spent funding in every claim, and
 * a commitment can spend any era's, the opening's before or after a
 * conversion, or a conversion's candidate before its lock, never adopted,
 * or adopted as the record's funding at the seed. So the era is found by
 * that funding, and never by the current one, which a claim of an earlier
 * era must not take. In this order:
 * 1. The opening, when `funding` is its funding or the candidate of any
 *    splice receipt of the channel, whatever its state: an adopted
 *    splice's, and one still pending with no `active/` head, which a peer
 *    can close on before the lock. Until a conversion era splices, every
 *    such receipt is era 0's.
 * 2. Else the channel's conversion attempt whose `final` candidate output
 *    is `funding`, in any end state: a head's, a reconciling or stuck
 *    one's, a late settle's and one that never confirmed. A candidate
 *    before its lock, and three of those holds, leave no head that names
 *    the attempt, and a stuck head's era is the one before it, so the
 *    `era/` head is never read. An abandoned attempt is skipped: an abandon
 *    deletes its parts, and only one before any funding signature is
 *    abandoned, so no commitment spends its candidate. A to-bitcoin
 *    attempt's candidate is plain and answers undefined: the engine claims
 *    it with its plain builder. Two live attempts on one candidate throw
 *    "Unreadable asset conversion era": each attempt's keys are fresh, so
 *    no writer makes two.
 * 3. Else undefined, each claim site's refusal.
 *
 * It runs inside the recovery locator's and the backup's transactions,
 * which do not nest, so it reads only through `rows` and `keys`, never a
 * store reader. A row that does not read is skipped, here and in the
 * receipts: one bad row of another attempt, or of another channel, must
 * not refuse every claim the scan serves. A storage error is never
 * skipped: it is no row's content, and a scan that went on past it could
 * miss the era a claim is on.
 *
 * A conversion era made here reads only the record and its parts, so its
 * `index` is -1 and it has no `hold`: the hold refuses the current-era
 * sites only, and a held channel's force-close outputs are claimable.
 */
export const claimEra = (
	rows: EraRows,
	keys: EraKeys,
	channelId: string,
	funding: string
): AssetEra | undefined => {
	let failed: { error: unknown } | undefined;
	const read: EraRows = (key) => {
		try {
			return rows(key);
		} catch (error) {
			failed = { error };
			throw error;
		}
	};
	// A row that does not read is undefined; a storage error is thrown.
	const skipped = <T>(run: () => T): T | undefined => {
		try {
			return run();
		} catch (error) {
			if (failed) throw failed.error;
			return undefined;
		}
	};
	const opening = openingEra(rows, channelId);
	if (opening) {
		// The opening's own funding, matched as every era 0 claim on it was.
		const own = opening.funding();
		if (own && outpointOf(own.transaction, own.fundingIndex) === funding)
			return opening;
		// Every splice receipt's candidate, adopted or not: the parse of the
		// splice loaders, over this transaction's rows.
		const at = spliceNamespace + 'exits/' + channelId + '/';
		for (const key of keys(at)) {
			const receipt = skipped(() =>
				spliceExitsAt(read, channelId, key.slice(at.length))
			);
			if (
				receipt?.candidate &&
				receipt.candidate.fundingTxid + ':' + receipt.candidate.outputIndex ===
					funding
			)
				return opening;
		}
	}
	const tx = getOnly(read);
	const matches: ConversionAttemptRecord[] = [];
	for (const key of keys(ATTEMPTS)) {
		const attempt = key.slice(ATTEMPTS.length);
		// An attempt's parts live under its record's key and a slash.
		if (attempt.includes('/')) continue;
		const record = skipped(() => readConversionAttempt(tx, attempt));
		// A record with no final digest retained no exits, so no commitment
		// spends its candidate.
		if (
			!record ||
			record.channelId !== channelId ||
			record.state === 'abandoned' ||
			record.finalDigest === undefined
		)
			continue;
		const raw = read(conversionPartKey(attempt, 'final'));
		if (raw !== undefined && skipped(() => finalOutpoint(raw)) === funding)
			matches.push(record);
	}
	// Two candidates of one output are no writer's; neither is taken.
	if (matches.length > 1) throw Error(UNREADABLE);
	const [record] = matches;
	if (!record || record.direction !== 'to-asset') return undefined;
	// The record's own expectation, in every end state: no head is read, so
	// its index is unknown here and its hold is not this site's.
	return conversionEraOf(rows, channelId, record.attempt, -1, {
		finalDigest: record.finalDigest!,
		type: 'asset',
		stateNumber: record.parent.stateNumber,
		funding
	});
};

/**
 * The era of the backup's locator of a channel (#2151 T5b2): the
 * opening's, from its pointer alone, whatever era is current, as before
 * claims found their era by funding. A conversion era's locators and
 * parts in the backup are a later version's, so a wallet restored from it
 * does not claim a converted channel's outputs.
 */
export const backupEra = (
	rows: EraRows,
	channelId: string
): OpeningEra | undefined => openingEra(rows, channelId);

/** The channels with a dual-funded opening on this device, in key order. */
export const openingChannels = (
	tx: lightning.LightningStoreTransaction
): string[] => tx.keys(POINTER).map((key) => key.slice(POINTER.length));
