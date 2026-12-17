import type { lightning } from 'ts-tap';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	hex,
	unbytes,
	unpack,
	type LocalPlan,
	type Proposal
} from './lightning-dual-funding-data';
import type { AssetOpenPair, IAssetOpenExit } from './lightning-engine';

/*
 * A channel's asset era (#2151): the funding its commitments, splices and
 * claims start from on this device. Era 0 is the channel's dual-funded
 * opening, the only era this version knows; a conversion's record k adds
 * era k. Every read of a channel's asset funding by its channel goes
 * through this module, so a new era reaches every site in one place.
 *
 * The era is read from this device's store and never from the engine's
 * context: each site checks that context against these rows, and read from
 * the context those checks would compare a value with itself.
 */

const OPENING = 'dual-opening/v1/';
/** The opening's pointer to its attempt: the last of its rows written. */
const POINTER = OPENING + 'channel/';

/** One row of the Lightning store by its whole key; undefined when absent. */
export type EraRows = (key: string) => string | undefined;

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
/** A channel's asset era. A conversion's era joins this union (#2151 T5b). */
export type AssetEra = OpeningEra;

/**
 * `read` on the first call and its value on every later one. A site makes
 * its era once per call, and an opening's rows never change once its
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
 * The channel's current asset era read through `rows`, or undefined when
 * the channel has none on this device. Making it reads the pointer only,
 * and a malformed pointer throws as `unbytes` refuses it. An era made over
 * a transaction's `get` is used only inside that transaction: a member
 * read after it ends would find the transaction gone.
 */
export function readAssetEra(
	rows: EraRows,
	channelId: string
): AssetEra | undefined {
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

/** The rows of `store`, one transaction per row, as `stored` reads them. */
export const storeRows =
	(store: lightning.LightningStore): EraRows =>
	(key: string): string | undefined =>
		store.transaction((tx) => tx.get(key));

/** The channel's current asset era in `store`: `readAssetEra` over its rows. */
export const assetEra = (
	store: lightning.LightningStore,
	channelId: string
): AssetEra | undefined => readAssetEra(storeRows(store), channelId);

/**
 * The era a claim on the channel's funding belongs to. Here that is the
 * current era, the opening; a claim's funding becomes a required argument
 * when conversions add eras (#2151 T5b), so each claim site then says
 * which funding it claims, whose era may be a past one.
 */
export const claimEra = (
	rows: EraRows,
	channelId: string
): AssetEra | undefined => readAssetEra(rows, channelId);

/** The channels with a dual-funded opening on this device, in key order. */
export const openingChannels = (
	tx: lightning.LightningStoreTransaction
): string[] => tx.keys(POINTER).map((key) => key.slice(POINTER.length));
