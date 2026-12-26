import { Transaction } from 'bitcoinjs-lib';
import { asset, encoding, proof, type lightning, type tapgarden } from 'ts-tap';
import type {
	ConversionBinding,
	ExitEvidencePart,
	SeedParts
} from './lightning-conversion-exits';
import {
	candidateSerials,
	changeEntries,
	fundedUnits,
	ownedKeys,
	withdrawalEntries,
	type ConversionOutputRow,
	type OwnedEntry
} from './lightning-conversion-owned';
import type { ConversionParentPart } from './lightning-conversion-plan';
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
	readConversionDigest,
	readConversionEra,
	readConversionFinal,
	readConversionJson,
	readConversionRevert,
	type ConversionAttemptRecord,
	type ConversionEraRow
} from './lightning-dual-conversion-store';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	fundingFiles,
	hex,
	unbytes,
	unpack,
	type LocalPlan,
	type Proposal
} from './lightning-dual-funding-data';
import type { WalletSpliceExitReceipt } from './lightning-dual-splice-exits';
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
/** The splice heads of a channel's conversion eras, one each (#2151 T5b4a). */
const ERA_ACTIVE = 'dual-splice/v1/era-active/';
/** Every refusal of a head, a record or a part that does not make an era. */
const UNREADABLE = 'Unreadable asset conversion era';
/**
 * The current-era sites' refusal of a held era (US:135, SP:210), which the
 * to-bitcoin conversion paths give too (#2151 T5b4c): the ledger they read
 * is the current era's, and a held one's units are the engine's to keep.
 */
export const HELD = 'Funding reorganization is awaiting reconciliation';
/**
 * Every round's refusal of a conversion era whose seed digest differs from
 * the one the engine's first round bound (#2151 T5b3), one of the round's
 * own check texts: it says nothing of balances, keys or paths.
 */
export const SEED_MISMATCH =
	"Asset conversion seed differs from the engine's first round";

/** The conversion attempts' records and parts, every channel's. */
const ATTEMPTS = conversionNamespace + 'attempt/';
/**
 * A conversion era's seed mismatch, by the era's final digest (#2151
 * T5b3): written once, by the round that finds it, and never deleted.
 */
const MISMATCHED = conversionNamespace + 'seed-mismatch/';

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
	/**
	 * With `hold: 'stuck'`, the stuck conversion's seed (#2151 T5b3): no
	 * round of this era is above it, so its head search stops there.
	 */
	readonly ceiling?: bigint;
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
 * The rest of a conversion era's `final` part (#2151 T5b3): what a round's
 * members carry of the funding beside `ConversionEraFunding`, each as the
 * part keeps it, so the era's ledger builds its funding as the
 * conversion's own candidate round built it, and its receipts carry what
 * a claim compares.
 */
export interface ConversionEraProofs {
	/** The funding's proof bundle, base64, as the part keeps it. */
	readonly proofs: string;
	/** The bundle's digest, hex, as the part keeps it. */
	readonly proofDigest: string;
	/** The funding output of the candidate. */
	readonly fundingIndex: number;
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
	/**
	 * Whether this side started the conversion, from its record (#2151
	 * T5b4b): the order the conversion's own parts keep its pair in.
	 */
	readonly isInitiator: boolean;
	/** The parent's state N, which the era starts at; its digest is not known here. */
	readonly seed: { readonly stateNumber: bigint; readonly digest?: undefined };
	/**
	 * Set when the engine holds the channel: `reconciling` after a
	 * retraction of this conversion, `stuck` when a later conversion over
	 * this era is stuck and this era is current again.
	 */
	readonly hold?: 'reconciling' | 'stuck';
	/**
	 * With `hold: 'stuck'`, the stuck conversion's seed (#2151 T5b3): no
	 * round of this era is above it, so its head search stops there.
	 */
	readonly ceiling?: bigint;
	/** This side, with `owner` its role as the channel's opener or acceptor. */
	local(): EraLocal | undefined;
	/** Both sides, opener first: their keys, seed units and the giver's group. */
	participants(): AssetOpenPair<EraParticipant> | undefined;
	/** The era's funding: the conversion's candidate. */
	funding(): ConversionEraFunding | undefined;
	/** The `final` part's proofs, digest and output (#2151 T5b3). */
	finalProofs(): ConversionEraProofs | undefined;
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
	/**
	 * This side's consent to the conversion's plan (#2151 T5b4b): the
	 * `consent` part, its Schnorr signature by this side's fresh joint key,
	 * and `binding.planDigest`, the digest it signed. The splice loader
	 * checks it in place of the opening's `consent/` and `layout/` rows.
	 */
	consent(): { digest: Buffer; signature: Buffer } | undefined;
	/**
	 * The parts the seed's commitments were built from (#2151 T5b4b), as
	 * they are kept: `final`, the pair in the conversion's initiator order,
	 * the terms, the binding and this side's plan, for the rebuild of the
	 * seed's templates at a splice of the era at its seed.
	 */
	seedParts(): SeedParts | undefined;
	/**
	 * The era's live funding (#2151 T5b4a): its own splice head's outpoint
	 * (`eraSpliceHead`) once a splice of the era is adopted, else
	 * `funding()`'s. A head that does not read throws, and never falls back
	 * to `funding()`: an era that reads a later head as missing would take
	 * the funding that splice spent as its live one.
	 */
	liveFunding(): string | undefined;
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
 * The key of a conversion era's own splice head (#2151 T5b4a, contract
 * v1.2 section 1): `dual-splice/v1/era-active/<channelId>/<finalDigest>`,
 * by the conversion's final digest, while the row's own `finalDigest` is
 * the adopted splice's. Era 0 keeps `dual-splice/v1/active/<channelId>`,
 * and no conversion era ever rewrites that row: on asset, plain, asset era
 * 0's head still stands, and an era that read or wrote it would rebase its
 * rounds and splices on era 0's child. One key per era, so a head never
 * names another era's funding, and one builder, so the reader, the tests'
 * rows and the later writer cannot differ.
 */
export const eraSpliceHeadKey = (
	channelId: string,
	finalDigest: string
): string => ERA_ACTIVE + channelId + '/' + finalDigest;

/**
 * A conversion era's splice head as SA keeps a head
 * (`JSON.stringify(bytes(pack(...)))`), or undefined when the era has
 * none. A row that does not read throws, and so does one with no outpoint
 * or `reconciling` of the shape SA writes: a head this build cannot read
 * may name a child, and a reader that took the era's own funding in its
 * place would build rounds and claims on a funding the child spent.
 */
const conversionHead = (
	rows: EraRows,
	channelId: string,
	finalDigest: string
): ActiveSplice | undefined => {
	const head = kept<ActiveSplice>(
		rows,
		eraSpliceHeadKey(channelId, finalDigest)
	);
	if (
		head !== undefined &&
		(typeof head !== 'object' ||
			head === null ||
			typeof head.outpoint !== 'string' ||
			typeof head.reconciling !== 'boolean')
	)
		throw Error(UNREADABLE);
	return head;
};

/**
 * The splice head of `era` (#2151 T5b4a, contract v1.2 section 1): an
 * opening's `active/<channelId>`, read as before, and a conversion era's
 * own `eraSpliceHeadKey` row, never era 0's. Undefined when the era has
 * none; a row that does not read throws.
 */
export const eraSpliceHead = (
	rows: EraRows,
	era: AssetEra
): ActiveSplice | undefined =>
	era.kind === 'opening'
		? kept<ActiveSplice>(rows, ACTIVE + era.channelId)
		: conversionHead(rows, era.channelId, era.finalDigest);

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
 * era 0 funding reads it (#2151 T5b2), and so does the backup; no site that
 * converts reads it since the conversion's ledger is the current era's
 * (#2151 T5b4c). Making it reads the pointer only, and a malformed pointer
 * throws as `unbytes` refuses it.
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
	/**
	 * The era's live funding, which `liveFunding()` must be (#2151 T5b4a):
	 * set only by the stuck head's `previous`, in place of `funding`, since
	 * a stuck conversion's parent is the era's live funding when it started,
	 * an adopted child of the era once one is, never `final`'s outpoint then.
	 */
	live?: string;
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
 *   when the era is made, never left to a member;
 * - with `expect.live` (#2151 T5b4a), its `liveFunding()` must be that
 *   funding, a head that does not read refused.
 * A head names all four. The stuck head's `previous` names only its digest
 * and index, so its type and live funding come from the stuck record's
 * parent, and no state is checked. Every other part reads as undefined
 * when it is missing or does not read, member by member. A claim's era
 * (#2151 T5b2) names all four from the record itself, with no head, and
 * `claimEra` skips an abandoned attempt, whose parts an abandon deletes; a
 * head's attempt is never abandoned (confirm requires it live).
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
	const era: ConversionEra = {
		kind: 'conversion',
		index,
		channelId,
		attempt,
		// The record's own, which the check above made `expect`'s.
		finalDigest: expect.finalDigest,
		isOpener: r.isOpener,
		isInitiator: r.isInitiator,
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
		// The proofs and their digest as the part keeps them, base64 and hex,
		// never re-encoded: the round's members compare the proofs as base64
		// (US:259), and the receipts carry them so into the claims.
		finalProofs: once(() =>
			readable((): ConversionEraProofs | undefined => {
				const raw = tx.get(conversionPartKey(attempt, 'final'));
				if (raw === undefined) return undefined;
				const final = readConversionFinal(raw);
				return typeof final.proofs === 'string' &&
					/^[0-9a-f]{64}$/.test(final.proofDigest) &&
					Number.isSafeInteger(final.fundingIndex)
					? {
							proofs: final.proofs,
							proofDigest: final.proofDigest,
							fundingIndex: final.fundingIndex
						}
					: undefined;
			})
		),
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
		),
		// The plan's consent as the plan kept it: the signature's base64
		// bytes and the binding's digest of what it signed, both checked for
		// their lengths here and verified by the reader, which holds the key.
		consent: once(() =>
			readable(() => {
				const raw = tx.get(conversionPartKey(attempt, 'consent'));
				const binding = tx.get(conversionPartKey(attempt, 'binding'));
				if (raw === undefined || binding === undefined) return undefined;
				const digest = unpack<ConversionBinding>(unbytes(binding)).planDigest;
				const signature = unbytes(raw);
				return /^[0-9a-f]{64}$/.test(digest) && signature.length === 64
					? { digest: Buffer.from(digest, 'hex'), signature }
					: undefined;
			})
		),
		seedParts: once(() =>
			readable((): SeedParts | undefined => {
				const raw = tx.get(conversionPartKey(attempt, 'final'));
				const binding = tx.get(conversionPartKey(attempt, 'binding'));
				const ps = pair();
				const t = terms();
				if (raw === undefined || binding === undefined || !ps || !t)
					return undefined;
				const final = readConversionFinal(raw);
				const depth = unpack<ConversionBinding>(unbytes(binding)).minimumDepth;
				return {
					final,
					pair: [ps[0], ps[1]],
					terms: t,
					binding: { minimumDepth: depth },
					local: { joint: storedConversionLocal(tx, attempt).joint }
				};
			})
		),
		// The era's own head, never era 0's `active/` row, and no `readable`
		// here: a head that does not read throws for every caller, so none
		// takes `final`'s outpoint while a child may be live.
		liveFunding: once((): string | undefined => {
			const head = conversionHead(rows, channelId, expect.finalDigest);
			return head ? head.outpoint : funding?.outpoint;
		})
	};
	// The stuck head's `previous` names the era by its live funding
	// (#2151 T5b4a, contract v1.2 section 4): the stuck record's parent is
	// exactly that funding, the era's head once a child is adopted, else
	// `final`'s, never either. A head that does not read makes no era.
	if (
		expect.live !== undefined &&
		readable(() => era.liveFunding()) !== expect.live
	)
		return no();
	return era;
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
 * parent's outpoint: the head's `previous`, else the opening, each through
 * its own splice head when one stands, since that was the live funding when
 * the conversion started. Anything else does not read.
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
	// The era current again ends at the stuck conversion's seed: a round
	// above it would be one over the stuck era. A defence only (#2151
	// T5b3): conversions alternate types, and only a stuck conversion to
	// bitcoin leaves an asset era current, which writes no round of its
	// own, so no real flow reaches a height above it.
	const ceiling = BigInt(parent.stateNumber);
	// Record k+1's parent is era k's live funding (SQL:3206-3215): the
	// previous era's adopted child once one is, else its `final` outpoint,
	// so the era is matched by `live` alone, never by `funding`, which a
	// stuck conversion over a child would never name (#2151 T5b4a).
	if (head.previous)
		return {
			...conversionEraOf(
				rows,
				channelId,
				head.previous.attempt,
				head.previous.index,
				{ finalDigest: head.previous.finalDigest, type: 'asset', live: at }
			),
			hold: 'stuck',
			ceiling
		};
	const opening = openingEra(rows, channelId);
	if (!opening) return no();
	const live = readable(() => {
		const active = eraSpliceHead(rows, opening);
		if (active) return active.outpoint;
		const funding = opening.funding();
		return funding && outpointOf(funding.transaction, funding.fundingIndex);
	});
	if (live !== at) return no();
	return { ...opening, hold: 'stuck', ceiling };
};

/**
 * The channel's current asset era read through `rows`, or undefined when
 * the channel has none on this device (#2151 T5b1, contract v1.2 section
 * 2). The `era/` head comes first:
 * - none: the opening's era, or undefined without an opening. A retraction
 *   or a stuck revert before this host's confirm, and a late settle, hold
 *   the channel with no head that names their attempt: the era reads here
 *   with no `hold`, and `headlessHold` finds them for every site that
 *   would move units (#2151 T5b3);
 * - a head that does not read throws, which is the reading site's refusal;
 * - a head of a conversion to bitcoin: undefined, the channel has no asset
 *   era;
 * - a head of a conversion to an asset: its era, held `reconciling` when a
 *   retraction marked it;
 * - a stuck head: the era its conversion started from, held (`stuckEra`).
 * Only the profile view reads it, beside the gates: the update sites read
 * `paymentEra`, and every splice site and the conversion's parent
 * `spliceEra` (#2151 T5b4b, T5b4c).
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

/** The keys of `store` under a prefix, one transaction a call, as `storeRows` reads rows. */
export const storeKeys =
	(store: lightning.LightningStore): EraKeys =>
	(prefix: string): string[] =>
		store.transaction((tx) => tx.keys(prefix));

/**
 * Whether the engine holds `channelId` by a hold no `era/` head names
 * (#2151 T5b3, contract v1.2 section 1): a retraction before this host's
 * confirm, a stuck revert before it, and a late settle. Each leaves the
 * channel's current era reading as the era before it, live, so every site
 * that would move units over that era asks this. For each record of the
 * channel that reads, is not abandoned and has a final digest, it reads
 * two rows:
 * - its `revert/` row: a `'stuck'` cause, or any `settle`, is a hold for
 *   good; a `'conflict'` revert without a settle, or a `'parent-close'`
 *   one, is not;
 * - its `digest/` row: `retracted` is a hold.
 * A row of such a record that does not read is a hold: what this build
 * cannot read may be a hold, and a site that read it as live would move
 * units the engine holds. A record that does not read is skipped, as the
 * claim scan skips it, since it names no channel this build can trust. A
 * storage error throws: it is no row's content.
 *
 * Its cost, per call: one key listing of every channel's attempts, a point
 * read of each record, and two point reads for each record of the channel
 * with a final digest. The update sites call it through `paymentEra`
 * about eight times a round on each side, and the view once a read.
 */
export const headlessHold = (
	rows: EraRows,
	keys: EraKeys,
	channelId: string
): boolean => {
	let failed: { error: unknown } | undefined;
	const read: EraRows = (key) => {
		try {
			return rows(key);
		} catch (error) {
			failed = { error };
			throw error;
		}
	};
	const tx = getOnly(read);
	for (const key of keys(ATTEMPTS)) {
		const attempt = key.slice(ATTEMPTS.length);
		// An attempt's parts live under its record's key and a slash.
		if (attempt.includes('/')) continue;
		let record: ConversionAttemptRecord | undefined;
		try {
			record = readConversionAttempt(tx, attempt);
		} catch (error) {
			if (failed) throw failed.error;
			continue;
		}
		if (
			!record ||
			record.channelId !== channelId ||
			record.state === 'abandoned' ||
			record.finalDigest === undefined
		)
			continue;
		try {
			const revert = readConversionRevert(tx, record.finalDigest);
			if (revert && (revert.cause === 'stuck' || revert.settle !== undefined))
				return true;
			if (readConversionDigest(tx, record.finalDigest)?.status === 'retracted')
				return true;
		} catch (error) {
			if (failed) throw failed.error;
			return true;
		}
	}
	return false;
};

/**
 * The channel's current era for a payment (#2151 T5b3, contract v1.2
 * section 1): the era a round's members and the view's units are built
 * over, an opening's or a conversion's, or undefined when the channel has
 * none on this device. A held era throws the held text, whether its head
 * records the hold or no head names it (`headlessHold`): the engine holds
 * the channel on that funding, so a round over it would bind units a
 * reorganisation may yet take back. Only the update state reads it; the
 * splice sites read `spliceEra` (#2151 T5b4b).
 */
export const paymentEra = (
	store: lightning.LightningStore,
	channelId: string
): AssetEra | undefined => {
	const era = readAssetEra(storeRows(store), channelId);
	if (era === undefined) return undefined;
	if (
		era.hold !== undefined ||
		headlessHold(storeRows(store), storeKeys(store), channelId)
	)
		throw Error(HELD);
	return era;
};

/**
 * The one entry of every splice site (#2151 T5b4b, contract v1.2 section
 * 1): the proposal's current check, the parent loaders, the live exits,
 * the state 0 exits, the describe and prepare through them, and the
 * adoption's check and adopt; and of a conversion's parent to bitcoin
 * (#2151 T5b4c, row 16) and its exit members' seed check, since a
 * conversion signs a splice. The channel's current era in `store`, an
 * opening's or a conversion's, or undefined with none. Its order is kept
 * here, so no site reads the era, the holds or the mismatch row itself:
 * 1. the era, read once (one `era/` read);
 * 2. `opts.head(era)`, the proposal's check of the era's own splice head,
 *    before the holds, as that check always ran before the gate's hold, so
 *    an opening's texts keep their order;
 * 3. the held text for an era with a hold, or under a hold no head names
 *    (`headlessHold`): the engine holds the channel on that funding, and a
 *    splice over it would sign over a funding a reorganisation may yet take
 *    back. A held conversion era refuses so too, where it once refused at
 *    every site with that site's no-opening text;
 * 4. unless `opts.mismatch` is false, `SEED_MISMATCH` for a conversion era
 *    whose seed mismatch row stands: a splice of it would carry the
 *    ledger's HTLCs under ids the host and the engine disagree about into
 *    a child whose rounds then refuse, and the force close stays the way
 *    out. Only the sites that start or sign a splice refuse so: the
 *    adoption's check and adopt pass `mismatch: false`, since they finish a
 *    splice already signed and on chain, which refusing would strand, and a
 *    mismatch, unlike a hold, never ends;
 * 5. the era, or undefined with none, which each site refuses with its own
 *    text, as with no opening.
 * Only the adoption's retract never reads it: it finds its era by the
 * claim era's walk, since it must run under a hold.
 */
export const spliceEra = (
	store: lightning.LightningStore,
	channelId: string,
	opts: {
		head?: (era: AssetEra | undefined) => void;
		mismatch?: boolean;
	} = {}
): AssetEra | undefined => {
	const era = readAssetEra(storeRows(store), channelId);
	opts.head?.(era);
	if (era === undefined) return undefined;
	if (
		era.hold !== undefined ||
		headlessHold(storeRows(store), storeKeys(store), channelId)
	)
		throw Error(HELD);
	if (
		opts.mismatch !== false &&
		era.kind === 'conversion' &&
		seedMismatched(storeRows(store), era)
	)
		throw Error(SEED_MISMATCH);
	return era;
};

/**
 * The seed digest of a conversion era once both sides' next HTLC ids are
 * known (#2151 T5b3, contract v1.2 section 3), as the engine hashes it
 * (`finalAssetSeedDigest`): the channel, the seed's state, the funding,
 * its root, the balances, the feerate, the next ids and the commitment
 * txids, each pair in the channel opener's order, and no HTLC, from the
 * head's era and its `exits` receipt. Undefined when the receipt does not
 * read. This host reads the ids from no context (Beignet 0.47.8's confirm
 * context names them, beignet#2279): the rounds learn them from each
 * side's first add the engine passed.
 */
export const conversionSeedDigest = (
	era: ConversionEra,
	ids: { local: string; peer: string }
): string | undefined => {
	const exits = era.receipt();
	if (!exits) return undefined;
	const b = exits.candidate;
	const opener = <T>(local: T, peer: T): [T, T] =>
		era.isOpener ? [local, peer] : [peer, local];
	const txid = (raw: string): string => Transaction.fromHex(raw).getId();
	return hex(
		encoding.taggedHash(
			'beignet/channel-type-seed/v1',
			Buffer.from(
				JSON.stringify([
					era.channelId,
					exits.stateNumber,
					txid(b.funding.fundingTxHex),
					b.funding.fundingOutputIndex,
					b.fundingRoot,
					opener(
						b.localRecovery.localBalanceMsat,
						b.localRecovery.remoteBalanceMsat
					),
					b.feeratePerKw,
					opener(ids.local, ids.peer),
					[],
					opener(txid(b.localCommitment), txid(b.remoteCommitment))
				])
			)
		)
	);
};

/**
 * Whether a conversion era's seed mismatch row stands (#2151 T5b3): one
 * point read by the era's final digest. A row that does not read stands
 * as well: only a mismatch writes one.
 */
export const seedMismatched = (rows: EraRows, era: ConversionEra): boolean =>
	rows(MISMATCHED + era.finalDigest) !== undefined;

/**
 * Whether an era row names a tombstone (#2151 T7c, the prune's leaf rule):
 * its channel's `era/` head as its attempt or its previous one, which the
 * stuck era and the revert read by attempt, or a seed mismatch row at its
 * final digest. A head that does not read names it: its attempt cannot be
 * told.
 */
export const eraNames = (
	rows: EraRows,
	record: Pick<ConversionAttemptRecord, 'attempt' | 'channelId' | 'finalDigest'>
): boolean => {
	if (record.finalDigest && rows(MISMATCHED + record.finalDigest) !== undefined)
		return true;
	try {
		const head = readConversionEra(getOnly(rows), record.channelId);
		return (
			head?.attempt === record.attempt ||
			head?.previous?.attempt === record.attempt
		);
	} catch {
		return true;
	}
};

/**
 * Keeps a conversion era's seed mismatch (#2151 T5b3), keyed by the era's
 * final digest and holding the engine's digest and the host's: a refused
 * round is never secured, so no ledger keeps it, and every later round of
 * the era reads this row first. Written once: true when this call wrote
 * it, so the mismatch is reported once.
 */
export const recordSeedMismatch = (
	store: lightning.LightningStore,
	era: ConversionEra,
	engine: string,
	host: string
): boolean =>
	store.transaction((tx) => {
		const key = MISMATCHED + era.finalDigest;
		if (tx.get(key) !== undefined) return false;
		tx.put(
			key,
			JSON.stringify({
				version: 1,
				channelId: era.channelId,
				finalDigest: era.finalDigest,
				engine,
				host
			})
		);
		return true;
	});

/** A conversion's candidate output as its `final` part keeps it. */
const finalOutpoint = (raw: string): string => {
	const final = readConversionFinal(raw);
	return outpointOf(final.transaction, final.fundingIndex);
};

/**
 * A reader of `rows` that tells a storage error apart from a row that does
 * not read: `skipped` gives undefined for the second and throws the first,
 * which is no row's content, so a scan that went on past it could miss the
 * era a claim is on.
 */
const reading = (
	rows: EraRows
): { read: EraRows; skipped: <T>(run: () => T) => T | undefined } => {
	let failed: { error: unknown } | undefined;
	const read: EraRows = (key) => {
		try {
			return rows(key);
		} catch (error) {
			failed = { error };
			throw error;
		}
	};
	const skipped = <T>(run: () => T): T | undefined => {
		try {
			return run();
		} catch (error) {
			if (failed) throw failed.error;
			return undefined;
		}
	};
	return { read, skipped };
};

/** A receipt the channel's scan read, by the digest of its pointer. */
interface ScannedReceipt {
	digest: string;
	receipt: WalletSpliceExitReceipt;
}
/**
 * The channel's splice receipts that read, each through its pointer, in key
 * order, adopted or pending alike: the parse of the splice loaders, over
 * `read`'s rows, a receipt that does not read skipped. With `only`, the
 * pointer of that digest alone is read.
 */
const channelReceipts = (
	read: EraRows,
	skipped: <T>(run: () => T) => T | undefined,
	keys: EraKeys,
	channelId: string,
	only?: string
): ScannedReceipt[] => {
	const at = spliceNamespace + 'exits/' + channelId + '/';
	const out: ScannedReceipt[] = [];
	for (const key of keys(at)) {
		if (only !== undefined && key !== at + only) continue;
		const receipt = skipped(() =>
			spliceExitsAt(read, channelId, key.slice(at.length))
		);
		if (receipt) out.push({ digest: key.slice(at.length), receipt });
	}
	return out;
};
/** A receipt's candidate outpoint, as step 1 has always matched it. */
const candidateAt = (receipt: WalletSpliceExitReceipt): string | undefined =>
	receipt.candidate
		? receipt.candidate.fundingTxid + ':' + receipt.candidate.outputIndex
		: undefined;
/** A receipt's parent outpoint, or undefined with no parent that reads. */
const parentAt = (receipt: WalletSpliceExitReceipt): string | undefined =>
	receipt.parent && typeof receipt.parent === 'object'
		? receipt.parent.fundingTxid + ':' + receipt.parent.outputIndex
		: undefined;

/**
 * A root of a channel's eras (#2151 T7a, contract v1.1 section 1.2): a
 * live conversion record with a final digest, with its `final` candidate
 * output, or undefined when `final` is missing or does not read. The record
 * is the store's own, read through its reader: its channel, attempt,
 * direction and final digest are what the claims and the backup read of
 * it, and its parent is read only when its era is made.
 */
export interface ConversionRoot {
	readonly record: ConversionAttemptRecord;
	readonly final?: string;
}

/**
 * The roots of `channelId`'s eras, or of every channel's with none (#2151
 * T7a, contract v1.1 section 1.2 and N6): `claimEra`'s record loop, which
 * it calls with its own channel and reads the same rows in the same order,
 * and the backup's, which calls it for every channel at once, since a
 * channel opened plain has no opening that names it. A live record is any
 * record not abandoned: an abandon deletes its parts, and only one before
 * any funding signature is abandoned, so no commitment spends its
 * candidate. A record with no final digest retained no exits, so no
 * commitment spends its candidate either. Neither is a root.
 *
 * `unread` reports whether any attempt record in the scan did not read
 * (S5). `claimEra` ignores it, so that one bad row of another attempt
 * never refuses a claim; the backup refuses on it, since a record that
 * does not read names no channel, and a backup that skipped it would drop
 * its era with no word. A storage error is never skipped: it is no row's
 * content.
 */
export const conversionRoots = (
	rows: EraRows,
	keys: EraKeys,
	channelId?: string
): { roots: ConversionRoot[]; unread: boolean } => {
	const { read, skipped } = reading(rows);
	const tx = getOnly(read);
	const roots: ConversionRoot[] = [];
	let unread = false;
	for (const key of keys(ATTEMPTS)) {
		const attempt = key.slice(ATTEMPTS.length);
		// An attempt's parts live under its record's key and a slash.
		if (attempt.includes('/')) continue;
		// Undefined only when the read threw: a record that does not read.
		const found = skipped(() => ({
			record: readConversionAttempt(tx, attempt)
		}));
		if (!found) unread = true;
		const record = found?.record;
		if (
			!record ||
			(channelId !== undefined && record.channelId !== channelId) ||
			record.state === 'abandoned' ||
			record.finalDigest === undefined
		)
			continue;
		const raw = read(conversionPartKey(attempt, 'final'));
		roots.push({
			record,
			final: raw === undefined ? undefined : skipped(() => finalOutpoint(raw))
		});
	}
	return { roots, unread };
};

/**
 * A giver's owned conversion outputs as the backup projects them (#2151
 * T7b, contract v1.2 section 2 and S6, N1), one row per conversion that
 * gave this side an output of its own: to bitcoin the withdrawal, to an
 * asset the change. Confirm imports those outputs from the conversion's
 * parts, which no backup carries, so a restored primary brings them home
 * only from these rows.
 *
 * Which records: a root of `conversionRoots` (live, with a final digest,
 * from `retained` on in both directions) whose role is `giver`, read by its
 * own fields only, so a taker's record is never read past its role. Held,
 * stuck, reverted, cancelled and late-settled records are included: none
 * of these removes a part, and each candidate can still confirm until the
 * restored import's ending rule says it cannot.
 *
 * The parts must read, through this read-only view of the backup's own
 * transaction (the conversion store's readers, with the checks of the
 * shared part reader: the terms by their digest, a pair of two, `final`'s
 * two authorizations and the plan's reader), else "Incomplete dual funding
 * recovery evidence": a backup never silently drops a giver's conversion.
 * To bitcoin that is the plan, the terms, `paired`, `binding`, `final`,
 * `parent` and `exits`; to an asset the plan, the terms, `paired`,
 * `binding` and `final`, never `exits`, which the change does not read.
 * A record whose parts read and give no owned entry (to an asset with no
 * change) gives no row. The entries come from the builder confirm's file
 * checks use, and the files are those at the owned output only: to an
 * asset the funding output's files stay out.
 */
export const conversionOutputs = (
	rows: EraRows,
	keys: EraKeys
): ConversionOutputRow[] => {
	const out: ConversionOutputRow[] = [];
	for (const { record } of conversionRoots(rows, keys).roots) {
		if (record.role !== 'giver') continue;
		const row = ownedOutput(rows, record);
		if (row) out.push(row);
	}
	return out;
};

/**
 * One giver record's row, or none without an owned entry. A part that does
 * not read refuses with the opening's evidence text; a storage error is
 * thrown as it is, since it is no part's content.
 */
const ownedOutput = (
	rows: EraRows,
	record: ConversionAttemptRecord
): ConversionOutputRow | undefined => {
	const { read, skipped } = reading(rows);
	const got = skipped(() => ({ row: ownedRow(getOnly(read), record) }));
	if (!got) throw Error('Incomplete dual funding recovery evidence');
	return got.row;
};
const ownedRow = (
	tx: lightning.LightningStoreTransaction,
	record: ConversionAttemptRecord
): ConversionOutputRow | undefined => {
	const attempt = record.attempt;
	const toAsset = record.direction === 'to-asset';
	const part = (name: Parameters<typeof conversionPartKey>[1]): string => {
		const raw = tx.get(conversionPartKey(attempt, name));
		if (raw === undefined) throw Error('missing');
		return raw;
	};
	const raw = tx.get(conversionTermsKey(attempt));
	if (
		raw === undefined ||
		conversionTermsDigest(raw).toString('hex') !== record.termsDigest
	)
		throw Error('terms');
	const terms = JSON.parse(raw) as IAssetConversionTerms;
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
	const local = storedConversionLocal(tx, attempt);
	const binding = unpack<ConversionBinding>(unbytes(part('binding')));
	const candidate = proof.decodeTx(unbytes(final.transaction));
	let entries: OwnedEntry[];
	let files: string[];
	let script: tapgarden.KeyRecord;
	let anchor: tapgarden.KeyRecord;
	if (!toAsset) {
		const parent = readConversionJson<ConversionParentPart>(part('parent'));
		const exits = readConversionJson<IAssetConversionExitReceipt>(
			part('exits')
		);
		if (!Array.isArray(exits.withdrawals)) throw Error('withdrawals');
		script = local.withdrawalScript!;
		anchor = local.withdrawalAnchor!;
		({ entries, files } = withdrawalEntries(
			ownedKeys(script, anchor),
			parent.fundingProofs,
			exits.withdrawals
		));
	} else {
		// As confirm reads the candidate's outputs: the giver's change at its
		// serial's place, and the bundle the attempt's own.
		const serials = candidateSerials(pair);
		if (
			serials.length !== candidate.txOut.length ||
			serials.indexOf(2n) !== final.fundingIndex
		)
			throw Error('outputs');
		const given = pair.find((p) => p.role === 'giver');
		if (!given) throw Error('giver');
		const change = given.outputs.find((o) => o.role === 'asset-change');
		if (!change) return undefined;
		entries = changeEntries(
			given,
			fundedUnits(terms),
			serials.indexOf(BigInt(change.serial))
		);
		if (!entries.length) return undefined;
		script = local.changeScript!;
		anchor = local.changeAnchor!;
		const bundle = fundingFiles(unbytes(final.proofs));
		if (bundle.id !== attempt) throw Error('bundle');
		// Only the files at the change's output and issuances: the funding
		// output's files are the joint funding's, which no row imports.
		const owned = new Set(entries.map((e) => e.outputIndex + '/' + e.assetId));
		files = [
			...new Set(
				bundle.files
					.filter((f) => {
						const tip = proof.fileLastProof(f);
						return owned.has(
							tip.inclusionProof.outputIndex +
								'/' +
								hex(asset.assetId(tip.asset))
						);
					})
					.map((f) => hex(proof.encodeFile(f)))
			)
		];
	}
	if (!entries.length) return undefined;
	const keyOf = (k: tapgarden.KeyRecord): tapgarden.KeyRecord => ({
		pubKey: k.pubKey,
		family: k.family,
		index: k.index
	});
	return {
		version: 1,
		kind: toAsset ? 'change' : 'withdrawal',
		channelId: record.channelId,
		attempt,
		finalDigest: record.finalDigest!,
		candidate: hex(proof.encodeTx(candidate, false)),
		minimumDepth: binding.minimumDepth,
		parent: {
			txid: record.parent.txid,
			outputIndex: record.parent.outputIndex
		},
		inputs: local.selected.map((r) => ({
			anchorOutPoint: r.anchorOutPoint,
			assetId: r.assetId,
			scriptKey: r.scriptKey
		})),
		script: keyOf(script),
		anchor: keyOf(anchor),
		expected: entries.map((e) => ({
			outputIndex: e.outputIndex,
			assetId: e.assetId,
			amount: String(e.amount),
			script: e.script,
			internal: e.internal,
			...(e.group !== undefined && { group: e.group })
		})),
		files
	};
};

/**
 * The era of the root at `at` among `roots`, all of `channelId` (#2151
 * T7a, contract v1.1 section 1.2): `claimEra`'s root rule, which the
 * backup's projection shares, so a backup row is made from exactly the
 * era a claim on that funding reads. Undefined when `at` is no root's;
 * `{ era: undefined }` for a to-bitcoin record's (the engine claims that
 * branch with its plain builder); "Unreadable asset conversion era" when
 * two records share `at` (each attempt's keys are fresh, so no writer
 * makes two), or when the record does not make an era. Two records on one
 * output are thrown only where a claim, a walk or the backup reaches that
 * output, so a corrupt pair never refuses another era's claim. No head is
 * read: the record's own expectation holds in every end state, its index
 * unknown here and its hold not a claim's.
 */
export const conversionRootEra = (
	rows: EraRows,
	roots: readonly ConversionRoot[],
	channelId: string,
	at: string
): { era: ConversionEra | undefined } | undefined => {
	const matches = roots.filter((r) => r.final === at);
	if (!matches.length) return undefined;
	if (matches.length > 1) throw Error(UNREADABLE);
	const { record } = matches[0];
	if (record.direction !== 'to-asset') return { era: undefined };
	return {
		era: conversionEraOf(rows, channelId, record.attempt, -1, {
			finalDigest: record.finalDigest!,
			type: 'asset',
			stateNumber: record.parent.stateNumber,
			funding: at
		})
	};
};

/**
 * The era a claim on `funding` belongs to (#2151 T5b2, contract v1.2
 * section 1; #2151 T5b4a, contract v1.2 section 3), read through `rows`
 * and `keys`, with the funding the claim's own: the engine names the
 * commitment's spent funding in every claim, and a commitment can spend
 * any era's, the opening's before or after a conversion, a conversion's
 * candidate before its lock, never adopted, or adopted as the record's
 * funding at the seed, or a splice child of either era. So the era is
 * found by that funding, and never by the current one, which a claim of an
 * earlier era must not take. The roots are the eras' own fundings: the
 * opening's, and the `final` candidate output of each live record of the
 * channel with a final digest, in any end state (a head's, a reconciling
 * or stuck one's, a late settle's and one that never confirmed). In this
 * order:
 * 1. A root first, before any splice receipt is read: the opening for its
 *    own funding; a record's era for its `final` outpoint, `undefined` for
 *    a to-bitcoin record's (the engine claims that branch with its plain
 *    builder), and "Unreadable asset conversion era" when two live records
 *    share it (each attempt's keys are fresh, so no writer makes two). A
 *    candidate before its lock, and three of the holds, leave no head that
 *    names the attempt, and a stuck head's era is the one before it, so the
 *    `era/` head is never read. An abandoned attempt is skipped: an abandon
 *    deletes its parts, and only one before any funding signature is
 *    abandoned, so no commitment spends its candidate.
 * 2. On a channel with no live record to an asset with a final digest, as
 *    before any conversion era could splice: the opening, when `funding` is
 *    the candidate of any splice receipt of the channel that reads, adopted
 *    or pending, no `parent` read.
 * 3. On a channel with one, the walk: the one receipt whose candidate is
 *    `funding`, then the one whose candidate is its parent, and so on, to a
 *    root, whose era step 1 gives. No receipt, a parent no receipt names or
 *    with none, a cycle, or more steps than the channel has receipts gives
 *    `undefined`; two receipts on one candidate throw.
 * 4. Else undefined, each claim site's refusal.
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
	const { read, skipped } = reading(rows);
	const opening = openingEra(rows, channelId);
	// The opening's own funding, matched as every era 0 claim on it was,
	// before any other row is read.
	const own = opening?.funding();
	const openingAt = own && outpointOf(own.transaction, own.fundingIndex);
	if (opening && openingAt === funding) return opening;
	// The records' roots, read once a call, whatever the claim: a root
	// gives its era before any receipt is read, and the walk ends at one.
	// A record that does not read is skipped here, so the report of one is
	// not this site's (#2151 T7a): one bad row must not refuse another
	// era's claim.
	const records = conversionRoots(read, keys, channelId).roots;
	// The root at `at` and its era, or undefined when `at` is no root: the
	// opening's own funding first, then the records' rule.
	const rootAt = (at: string): { era: AssetEra | undefined } | undefined => {
		if (opening && at === openingAt) return { era: opening };
		return conversionRootEra(rows, records, channelId, at);
	};
	// A root first, in both branches below: a claim on an era's own funding
	// keeps its era whatever the receipts hold.
	const root = rootAt(funding);
	if (root) return root.era;
	// With no conversion to an asset, only era 0 splices: every receipt is
	// the opening's, so step 1 is the one before any conversion era could
	// splice, reading no `parent`, and every claim that answered before
	// answers alike, one whose ancestor receipt does not read included.
	if (!records.some((r) => r.record.direction === 'to-asset')) {
		if (!opening) return undefined;
		return channelReceipts(read, skipped, keys, channelId).some(
			({ receipt }) => candidateAt(receipt) === funding
		)
			? opening
			: undefined;
	}
	// With one, a candidate is the era its receipts' parents lead to, which
	// may be the opening's or a conversion's: the eras' fundings are
	// disjoint, so a readable chain reaches its own era's root and no other.
	// Exactly one receipt per candidate: no writer retains a candidate under
	// two digests (the engine refuses it), so two are no writer's and
	// neither is followed. A chain that breaks gives no era, never the
	// opening's: on a converted channel the opening is one era of several.
	const receipts = channelReceipts(read, skipped, keys, channelId);
	const seen = new Set<string>();
	let at = funding;
	for (let step = 0; step <= receipts.length && !seen.has(at); step++) {
		seen.add(at);
		const named = receipts.filter(({ receipt }) => candidateAt(receipt) === at);
		if (!named.length) return undefined;
		if (named.length > 1) throw Error(UNREADABLE);
		const parent = parentAt(named[0].receipt);
		if (parent === undefined) return undefined;
		const found = rootAt(parent);
		if (found) return found.era;
		at = parent;
	}
	return undefined;
};

/**
 * The receipt `finalDigest` names on `channelId` when it reads and its
 * candidate is `funding` (#2151 T5b4a, contract v1.2 section 3, shape
 * (iii)(b)): read through `rows` as the claim era's walk reads it, a
 * receipt that does not read skipped as the walk skips it, and a storage
 * error thrown. Undefined otherwise. Only that digest's pointer is read.
 */
export const eraChildReceipt = (
	rows: EraRows,
	keys: EraKeys,
	channelId: string,
	finalDigest: string,
	funding: string
): WalletSpliceExitReceipt | undefined => {
	const { read, skipped } = reading(rows);
	return channelReceipts(read, skipped, keys, channelId, finalDigest).find(
		({ receipt }) => candidateAt(receipt) === funding
	)?.receipt;
};

/**
 * The prior digests the splices of `era` at its seed bound (#2151 T5b4b,
 * contract v1.2 section 3). A splice at a seed N >= 1 binds the seed's
 * digest, which the host never sees there (beignet#2279) and keeps in its
 * receipt; the era's first round then names the digest the engine holds,
 * and a difference is a seed mismatch. So this gives the `priorDigest` of
 * each receipt of the channel that reads (pending ones included) whose
 * state is the seed's N, that has a prior, and whose `parent` walks, as
 * the claim era walks, to this era's own record funding: never by state
 * alone, since on asset, plain, asset an era 0 splice at era 0's top
 * height N bound era 0's own round digest, and taking it here would write
 * a mismatch that stops every round of the era for good. A receipt that
 * does not read is skipped; a storage error throws.
 */
export const seedSpliceDigests = (
	rows: EraRows,
	keys: EraKeys,
	era: ConversionEra
): string[] => {
	const { read, skipped } = reading(rows);
	const out: string[] = [];
	for (const { receipt } of channelReceipts(
		read,
		skipped,
		keys,
		era.channelId
	)) {
		if (
			receipt.stateNumber !== String(era.seed.stateNumber) ||
			typeof receipt.priorDigest !== 'string'
		)
			continue;
		const parent = parentAt(receipt);
		if (parent === undefined) continue;
		const walked = claimEra(read, keys, era.channelId, parent);
		if (walked?.kind === 'conversion' && walked.finalDigest === era.finalDigest)
			out.push(receipt.priorDigest);
	}
	return out;
};

/**
 * The era of the backup's opening locator of a channel (#2151 T5b2): the
 * opening's, from its pointer alone, whatever era is current, as before
 * claims found their era by funding. A conversion era's locator is a row
 * of its own (#2151 T7a), projected from `conversionRoots`, never from
 * this; the conversion's parts are in no backup.
 */
export const backupEra = (
	rows: EraRows,
	channelId: string
): OpeningEra | undefined => openingEra(rows, channelId);

/** The channels with a dual-funded opening on this device, in key order. */
export const openingChannels = (
	tx: lightning.LightningStoreTransaction
): string[] => tx.keys(POINTER).map((key) => key.slice(POINTER.length));
