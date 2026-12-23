import { Transaction } from 'bitcoinjs-lib';
import { encoding, lightning, tapgarden } from 'ts-tap';
import {
	bytes,
	hex,
	unhex,
	unbytes,
	ownedScript
} from './lightning-dual-funding-data';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	eraSpliceHead,
	paymentEra,
	storeRows,
	type AssetEra,
	type ConversionEra,
	type EraLocal,
	type EraParticipant,
	type OpeningEra
} from './lightning-asset-era';
import type { WalletSpliceExitReceipt } from './lightning-dual-splice-exits';
import {
	readSpliceRecord,
	spliceKey,
	spliceNamespace,
	spliceEvidence,
	type ActiveSplice,
	type SpliceInventory
} from './lightning-dual-splice-store';
import type {
	LocalSplice,
	SpliceProposal
} from './lightning-dual-splice-proposal';
import type {
	UpdateRound,
	UpdateHtlc,
	Device
} from './lightning-dual-update-types';
export interface FundingInventory {
	outpoint: string;
	parent?: {
		outpoint: string;
		changes: { id: string; owner: Device; delta: string }[];
	};
	final: FinalOpeningFunding;
	keys: [string, string];
	localKey: tapgarden.KeyRecord;
	payouts: [string, string];
	balances: Balance[];
}
export interface Balance {
	id: string;
	local: string;
	peer: string;
}
export interface StoredHtlc {
	id: string;
	offeredBy: Device;
	amountMsat: string;
	paymentHash: string;
	cltvExpiry: number;
	allocations: { assetId: string; units: string }[];
}
/**
 * A conversion era's seed as its rounds learn it (#2151 T5b3, contract
 * v1.2 section 3): the digest its first round bound as its prior, and each
 * side's first HTLC id in the era. The seed continues the old ledger's
 * HTLC ids, which no host context carries (beignet#2279), and the engine
 * checks every add's id against the seed's before any host call sees the
 * round, so each side's first add the engine passed names that side's
 * seed id. Once both are known the digest is checked against them.
 */
export interface SeedLedger {
	/** The first round's prior digest, hex: the engine's seed digest. */
	digest: string;
	/** Each side's first HTLC id in the era, decimal; absent until it adds. */
	ids: { local?: string; peer?: string };
}
export interface UpdateLedger {
	balances: Balance[];
	htlcs: StoredHtlc[];
	/**
	 * Each side's next HTLC id, decimal. A conversion era's side that has
	 * not added in the era reads `'0'`, a placeholder never compared.
	 */
	next: { local: string; peer: string };
	/**
	 * A conversion era's only, from its seed plus 1 on, carried round to
	 * round: an opening's ledger never has it, so its receipts keep their
	 * bytes, and a reader of `next` alone reads it as before.
	 */
	seed?: SeedLedger;
}
export const updateKey = (
	r: Pick<UpdateRound, 'channelId' | 'stateNumber' | 'digest'>
) =>
	'update/' +
	r.channelId +
	'/' +
	String(r.stateNumber) +
	'/' +
	hex(r.digest) +
	'/';
const fundingPoint = (f: FinalOpeningFunding) =>
	Transaction.fromBuffer(unbytes(f.transaction)).getId() + ':' + f.fundingIndex;
/** A record of the era, refused when this device holds none. */
function record<T>(value: T | undefined): T {
	if (value === undefined) throw Error('Missing original asset channel record');
	return value;
}
/**
 * A channel's current asset era on this device, with this side's plan of
 * it: an opening's, or a conversion's (#2151 T5b3), whose `local` is the
 * channel opener's role at generation 5.
 */
export interface EnrolledEra {
	era: OpeningEra | ConversionEra;
	local: EraLocal;
}
/** The era `paymentEra` read for a channel, as this device enrolled in it. */
export function enrolledEra(era: AssetEra | undefined): EnrolledEra {
	if (!era) throw Error('Missing original opening');
	const local = era.local();
	if (!local)
		throw Error(
			'Update requires the original enrolled device and channel role'
		);
	return { era, local };
}
/**
 * Each issuance's units of a pair at an era's first state, this side's
 * first, by issuance ID: what the base of the era's ledger starts from.
 */
export const participantBalances = (
	ps: readonly [EraParticipant, EraParticipant]
): Balance[] => {
	const ids = new Set(ps.flatMap((p) => p.assets.map((a) => a.id)));
	return [...ids].sort().map((id) => ({
		id,
		local: ps[0].assets.find((a) => a.id === id)?.units ?? '0',
		peer: ps[1].assets.find((a) => a.id === id)?.units ?? '0'
	}));
};
/**
 * A conversion era's base funding as a round covers it (#2151 T5b3,
 * contract v1.2 section 2): the era's own, with its `final` built as the
 * conversion's candidate round built its own (CEX:552-559), so each
 * receipt carries what a claim above the seed compares: the part's output
 * index, proofs (base64) and digest (hex) as it keeps them, the binding's
 * lock depth, the candidate with no witnesses, and the era's root. Keys
 * and payouts are the pair's in this side's order, from `participants()`
 * in the channel opener's order, and the balances are the seed's units.
 * It reads no splice row: the era's own children come from
 * `conversionChildren` (#2151 T5b4a), and an earlier era's splice rows
 * never become its root. A member that does not read refuses as a missing
 * record.
 */
function conversionFunding(
	era: ConversionEra,
	local: EraLocal
): FundingInventory {
	const pair = record(era.participants()),
		mine = local.owner === 'initiator' ? 0 : 1;
	const funding = record(era.funding()),
		part = record(era.finalProofs()),
		depth = record(era.depth());
	return {
		outpoint: funding.outpoint,
		final: {
			fundingIndex: part.fundingIndex,
			minimumDepth: depth,
			transaction: funding.stripped,
			root: funding.eraRoot,
			proofs: part.proofs,
			proofDigest: part.proofDigest
		},
		keys: [pair[mine].jointKey, pair[1 - mine].jointKey],
		localKey: local.joint,
		payouts: [pair[mine].payoutKey, pair[1 - mine].payoutKey],
		balances: participantBalances([pair[mine], pair[1 - mine]])
	};
}
/**
 * A conversion era's splice children as a round and the view cover them
 * (#2151 T5b4a, contract v1.2 section 2), the one reader of them, which
 * `liveFundings` and the profile view's `conversionFundings` share, so the
 * view never lists a funding the rounds do not cover, nor misses one they
 * do. The caller builds the base (the era's own funding) apart; this reads:
 * - the root: the era's own splice head's outpoint (`eraSpliceHead`), else
 *   `base`, never era 0's `active/` row, which on asset, plain, asset still
 *   stands and names era 0's child. A reconciling era head refuses with the
 *   held text; era 0's head refuses nothing of this era's;
 * - the narrow reads: each pointer's receipt first, filtered by its parent
 *   and candidate, and only a receipt of this era (whose parent is the root
 *   and whose candidate is not, or whose candidate is the root) has its
 *   `bitcoin-witnesses`, `local`, `inventory`, `final` and `binding` read.
 *   The eras' fundings are disjoint, so no era 0 receipt passes the filter,
 *   and a row of era 0 past its receipt never refuses a round of this era;
 * - the pending children: receipts whose parent is the root, whose
 *   candidate is not, and whose Bitcoin witnesses are kept, as era 0's;
 * - each child's fields: its own splice's joint keys
 *   (`[inv.keys[mi], inv.keys[1 - mi]]`, `mi` this side's splice role) and
 *   `local.joint`, which a round over the child signs with; the era pair's
 *   payout keys, `[mine, other]` by the opener role, the only keys a child
 *   carries over (SX:363); and the inventory's balances by the splice role,
 *   its first-state units.
 * `root` is the root's outpoint; `children` holds the root when it is an
 * adopted child, and each pending child; `pending` the pending children's
 * outpoints, in key order.
 */
export function conversionChildren(
	store: lightning.LightningStore,
	channelId: string,
	era: ConversionEra,
	local: EraLocal,
	base: string
): {
	root: string;
	children: Map<string, FundingInventory>;
	pending: string[];
} {
	const head = eraSpliceHead(storeRows(store), era);
	if (head && head.reconciling)
		throw Error('Funding reorganization is awaiting reconciliation');
	const root = head ? head.outpoint : base;
	const pointers = store.transaction((tx) =>
		tx
			.keys(spliceNamespace + 'exits/' + channelId + '/')
			.map((k) => JSON.parse(tx.get(k)!) as string)
	);
	const at = (
		b: { fundingTxid?: unknown; outputIndex?: unknown } | undefined
	): string | undefined =>
		b && typeof b === 'object'
			? b.fundingTxid + ':' + b.outputIndex
			: undefined;
	const children = new Map<string, FundingInventory>();
	const pending: string[] = [];
	for (const candidateReference of pointers) {
		const prefix = spliceKey(unbytes(candidateReference)),
			receipt = readSpliceRecord<WalletSpliceExitReceipt>(
				store,
				prefix + 'exits'
			);
		// The receipt alone decides whether the splice is this era's: no
		// other row of a splice outside it is read.
		const op = at(receipt.candidate),
			parent = at(receipt.parent);
		if (op === undefined || parent === undefined) continue;
		const isPending =
			parent === root &&
			op !== root &&
			!!spliceEvidence(store, prefix + 'bitcoin-witnesses');
		if (!isPending && op !== root) continue;
		const loc = readSpliceRecord<LocalSplice>(store, prefix + 'local');
		if (receipt.channelId !== channelId || loc.proposal.channelId !== channelId)
			throw Error('Splice update funding belongs to another channel');
		const inv = readSpliceRecord<SpliceInventory>(store, prefix + 'inventory');
		const final = readSpliceRecord<FinalOpeningFunding>(
			store,
			prefix + 'final'
		);
		const side = loc.proposal.owner,
			other = side === 'initiator' ? 'acceptor' : 'initiator',
			mi = side === 'initiator' ? 0 : 1;
		if (
			fundingPoint(final) !== op ||
			final.root !== receipt.candidate.fundingRoot
		)
			throw Error('Retained splice funding receipt changed');
		const binding = readSpliceRecord<{
			pair: [SpliceProposal, SpliceProposal];
		}>(store, prefix + 'binding');
		const changes = binding.pair.flatMap((p) =>
			p.deltas.map((d) => ({
				id: d.id,
				owner: (p.owner === side ? 'local' : 'peer') as Device,
				delta: d.delta
			}))
		);
		// Only the payout keys are the era's: the child's funding output is
		// its own splice's joint keys, so its rounds sign with those, and a
		// child built with the era pair's joint keys would sign for another
		// output than the one the child's funding pays.
		const pair = record(era.participants()),
			mine = local.owner === 'initiator' ? 0 : 1;
		children.set(op, {
			outpoint: op,
			parent: { outpoint: parent, changes },
			final,
			keys: [inv.keys[mi], inv.keys[1 - mi]],
			localKey: loc.joint,
			payouts: [pair[mine].payoutKey, pair[1 - mine].payoutKey],
			balances: inv.balances.map((b) => ({
				id: b.assetId,
				local: b[side],
				peer: b[other]
			}))
		});
		if (isPending) pending.push(op);
	}
	return { root, children, pending };
}
/**
 * The fundings a round of `channelId` covers on this device: the root (the
 * active splice's head or the opening) and each pending candidate of it
 * whose Bitcoin witnesses are kept, root first. A splice not yet witnessed
 * is not among them. This side is the plan's owner. A conversion era's are
 * its base (`conversionFunding`) and its own splice children, by
 * `conversionChildren` (#2151 T5b4a), the root its own head's.
 */
export function liveFundings(
	store: lightning.LightningStore,
	channelId: string,
	{ era, local }: EnrolledEra
): { live: string[]; candidates: Map<string, FundingInventory> } {
	if (era.kind === 'conversion') {
		const base = conversionFunding(era, local);
		const { root, children, pending } = conversionChildren(
			store,
			channelId,
			era,
			local,
			base.outpoint
		);
		return {
			live: [...new Set([root, ...pending])],
			candidates: new Map([[base.outpoint, base], ...children])
		};
	}
	const pair = record(era.participants()),
		mine = local.owner === 'initiator' ? 0 : 1;
	const original = record(era.funding());
	const payouts: [string, string] = [
		pair[mine].payoutKey,
		pair[1 - mine].payoutKey
	];
	const base: FundingInventory = {
		outpoint: fundingPoint(original),
		final: original,
		keys: [pair[mine].jointKey, pair[1 - mine].jointKey],
		localKey: local.joint,
		payouts,
		balances: participantBalances([pair[mine], pair[1 - mine]])
	};
	const head =
		spliceEvidence(store, 'active/' + channelId) &&
		readSpliceRecord<ActiveSplice>(store, 'active/' + channelId);
	if (head && head.reconciling)
		throw Error('Funding reorganization is awaiting reconciliation');
	const root = head ? head.outpoint : base.outpoint;
	const candidates = new Map<string, FundingInventory>();
	candidates.set(base.outpoint, base);
	const pointers = store.transaction((tx) =>
		tx
			.keys(spliceNamespace + 'exits/' + channelId + '/')
			.map((k) => JSON.parse(tx.get(k)!) as string)
	);
	const pending: string[] = [];
	for (const candidateReference of pointers) {
		const prefix = spliceKey(unbytes(candidateReference)),
			receipt = readSpliceRecord<WalletSpliceExitReceipt>(
				store,
				prefix + 'exits'
			);
		const loc = readSpliceRecord<LocalSplice>(store, prefix + 'local');
		if (receipt.channelId !== channelId || loc.proposal.channelId !== channelId)
			throw Error('Splice update funding belongs to another channel');
		const op =
			receipt.candidate.fundingTxid + ':' + receipt.candidate.outputIndex;
		const isPending =
			receipt.parent.fundingTxid + ':' + receipt.parent.outputIndex === root &&
			op !== root &&
			!!spliceEvidence(store, prefix + 'bitcoin-witnesses');
		if (!isPending && op !== root) continue;
		const inv = readSpliceRecord<SpliceInventory>(store, prefix + 'inventory');
		const final = readSpliceRecord<FinalOpeningFunding>(
			store,
			prefix + 'final'
		);
		const side = loc.proposal.owner,
			other = side === 'initiator' ? 'acceptor' : 'initiator',
			mi = side === 'initiator' ? 0 : 1;
		if (
			fundingPoint(final) !== op ||
			final.root !== receipt.candidate.fundingRoot
		)
			throw Error('Retained splice funding receipt changed');
		const binding = readSpliceRecord<{
			pair: [SpliceProposal, SpliceProposal];
		}>(store, prefix + 'binding');
		const changes = binding.pair.flatMap((p) =>
			p.deltas.map((d) => ({
				id: d.id,
				owner: (p.owner === side ? 'local' : 'peer') as Device,
				delta: d.delta
			}))
		);
		candidates.set(op, {
			outpoint: op,
			parent: {
				outpoint: receipt.parent.fundingTxid + ':' + receipt.parent.outputIndex,
				changes
			},
			final,
			keys: [inv.keys[mi], inv.keys[1 - mi]],
			localKey: loc.joint,
			payouts,
			balances: inv.balances.map((b) => ({
				id: b.assetId,
				local: b[side],
				peer: b[other]
			}))
		});
		if (isPending) pending.push(op);
	}
	return { live: [...new Set([root, ...pending])], candidates };
}
/** Select the authenticated funding inventory and the next still enforceable candidate on this device. */
export function updateFunding(
	store: lightning.LightningStore,
	r: UpdateRound
): FundingInventory[] {
	return updateEra(store, r).fundings;
}
/**
 * `updateFunding` with the era it read (#2151 T5b3): a round's own checks
 * read the era's kind and seed for its first round and its seed's ids.
 */
export function updateEra(
	store: lightning.LightningStore,
	r: UpdateRound
): { era: AssetEra; fundings: FundingInventory[] } {
	unhex(r.channelId, 32);
	if (
		!Buffer.isBuffer(r.digest) ||
		r.digest.length !== 32 ||
		typeof r.stateNumber !== 'bigint' ||
		r.stateNumber < 1n ||
		r.stateNumber >= 1n << 48n
	)
		throw Error('Invalid state update identity');
	// Split in this order so that every throw keeps its place: the era,
	// its plan against the round, then the live fundings, which the
	// profile's view reads the same way with no round. A conversion era's
	// plan is the opener's role at generation 5, so its round must be too.
	const enrolled = enrolledEra(paymentEra(store, r.channelId)),
		local = enrolled.local;
	if (
		local.walletGeneration !== (r.walletGeneration ?? 4) ||
		local.channelId !== r.channelId ||
		(local.owner === 'initiator') !== r.localIsInitiator
	)
		throw Error(
			'Update requires the original enrolled device and channel role'
		);
	const { live: fundings, candidates } = liveFundings(
		store,
		r.channelId,
		enrolled
	);
	const live = new Set(fundings);
	if (
		live.size !== r.members.length ||
		new Set(r.members.map((x) => x.outpoint)).size !== live.size
	)
		throw Error('Update must cover every enforceable funding output');
	// One encoding for every era: the proofs as base64, as both the
	// opening's `final` and a conversion's `final` part keep them. Only a
	// conversion's `exits` receipt keeps hex proofs, and no member reads it.
	const members = r.members.map((m) => {
		const f = candidates.get(m.outpoint);
		if (
			!f ||
			!live.has(m.outpoint) ||
			f.keys[0] !== hex(ownedScript(f.localKey).subarray(1)) ||
			hex(m.fundingRoot) !== f.final.root ||
			bytes(m.fundingProofs) !== f.final.proofs ||
			m.funding.fundingTxHex !==
				Transaction.fromBuffer(unbytes(f.final.transaction)).toHex() ||
			m.funding.fundingOutputIndex !== f.final.fundingIndex
		)
			throw Error('Update funding differs from the approved wallet generation');
		return f;
	});
	return { era: enrolled.era, fundings: members };
}
const other = (s: Device): Device => (s === 'local' ? 'peer' : 'local');
export function htlcRow(h: UpdateHtlc): StoredHtlc {
	if (
		(h.offeredBy !== 'local' && h.offeredBy !== 'peer') ||
		typeof h.id !== 'bigint' ||
		h.id < 0n ||
		h.id > 0xffffffffffffffffn ||
		typeof h.amountMsat !== 'bigint' ||
		h.amountMsat <= 0n ||
		!Buffer.isBuffer(h.paymentHash) ||
		h.paymentHash.length !== 32 ||
		!Number.isSafeInteger(h.cltvExpiry) ||
		h.cltvExpiry < 0 ||
		h.cltvExpiry > 0xffffffff
	)
		throw Error('Invalid asset update HTLC');
	const allocations = h.allocations
		.map((a) => {
			unhex(a.assetId, 32);
			if (
				typeof a.units !== 'bigint' ||
				a.units < 1n ||
				a.units > 0xffffffffffffffffn
			)
				throw Error('Invalid issuance-specific HTLC amount');
			return { assetId: a.assetId, units: String(a.units) };
		})
		.sort((a, b) => a.assetId.localeCompare(b.assetId));
	if (new Set(allocations.map((a) => a.assetId)).size !== allocations.length)
		throw Error('Duplicate HTLC issuance');
	return {
		id: String(h.id),
		offeredBy: h.offeredBy,
		amountMsat: String(h.amountMsat),
		paymentHash: hex(h.paymentHash),
		cltvExpiry: h.cltvExpiry,
		allocations
	};
}
export function advanceLedger(
	r: UpdateRound,
	initial: FundingInventory,
	prior?: UpdateLedger
): UpdateLedger {
	const l: UpdateLedger = prior
		? JSON.parse(JSON.stringify(prior))
		: {
				balances: initial.balances.map((b) => ({ ...b })),
				htlcs: [],
				next: { local: '0', peer: '0' }
			};
	for (const c of r.changes) {
		if (c.kind === 'fee') {
			if (!Number.isSafeInteger(c.feeratePerKw) || c.feeratePerKw < 1)
				throw Error('Invalid update fee');
			continue;
		}
		if (c.kind === 'add') {
			// The record one host leaves the other's: empty or one 32-byte
			// quote id, so a later form needs a new payments version. The
			// onion is the engine's and is never read here.
			if (
				c.hostRecord !== undefined &&
				(!Buffer.isBuffer(c.hostRecord) ||
					(c.hostRecord.length !== 0 && c.hostRecord.length !== 32))
			)
				throw Error('Invalid asset update host record');
			const h = htlcRow(c.htlc);
			// A conversion era's side that has not added in the era yet takes
			// this add's id as its seed's next id (beignet#2279): the engine
			// checked it against the seed (ASB:261-277) before any host call
			// saw the round, and every member signs from the batch's own next
			// ids (ASB:708-725), so it is the engine's checked id. Its `next`
			// of '0' is a placeholder and is never compared. Only an add
			// learns, and only once; every later add of the side is checked.
			const seed = l.seed;
			if (seed && seed.ids[h.offeredBy] === undefined)
				seed.ids[h.offeredBy] = h.id;
			else if (l.next[h.offeredBy] !== h.id)
				throw Error('Unexpected HTLC id for offerer');
			for (const a of h.allocations) {
				const b = l.balances.find((balance) => balance.id === a.assetId);
				if (!b || BigInt(b[h.offeredBy]) < BigInt(a.units))
					throw Error('Insufficient free units for this offerer and issuance');
				b[h.offeredBy] = String(BigInt(b[h.offeredBy]) - BigInt(a.units));
			}
			l.htlcs.push(h);
			l.next[h.offeredBy] = String(c.htlc.id + 1n);
		} else {
			if (c.kind !== 'fulfill' && c.kind !== 'fail' && c.kind !== 'malformed')
				throw Error('Unknown asset update');
			// A malformed fail returns the units to the offerer as a fail
			// does. Its form is BOLT 2's: the hash of a 1,366-byte onion and
			// a code with BADONION set.
			if (
				c.kind === 'malformed' &&
				(!Buffer.isBuffer(c.sha256OfOnion) ||
					c.sha256OfOnion.length !== 32 ||
					!Number.isInteger(c.failureCode) ||
					c.failureCode < 0x8000 ||
					c.failureCode > 0xffff)
			)
				throw Error('Invalid malformed asset HTLC fail');
			const i = l.htlcs.findIndex(
				(h) => h.offeredBy === c.offeredBy && h.id === String(c.id)
			);
			if (i < 0) throw Error('Missing prior directional HTLC');
			const h = l.htlcs[i];
			if (
				c.kind === 'fulfill' &&
				(!Buffer.isBuffer(c.preimage) ||
					c.preimage.length !== 32 ||
					hex(encoding.sha256(c.preimage)) !== h.paymentHash)
			)
				throw Error('Fulfillment does not open the payment hash');
			const who = c.kind === 'fulfill' ? other(h.offeredBy) : h.offeredBy;
			for (const a of h.allocations) {
				const b = l.balances.find((balance) => balance.id === a.assetId)!;
				b[who] = String(BigInt(b[who]) + BigInt(a.units));
			}
			l.htlcs.splice(i, 1);
		}
	}
	return l;
}

/** Carry earlier irrevocable ownership and bound HTLCs onto a replacement funding inventory. */
export function rebasedLedger(
	parent: UpdateLedger,
	f: FundingInventory
): UpdateLedger {
	if (!f.parent) throw Error('Missing authenticated predecessor funding');
	const joined: UpdateLedger = JSON.parse(JSON.stringify(parent));
	const byId = new Map(joined.balances.map((b) => [b.id, b]));
	for (const change of f.parent.changes) {
		const row = byId.get(change.id) ?? { id: change.id, local: '0', peer: '0' };
		const post = BigInt(row[change.owner]) + BigInt(change.delta);
		if (post < 0n || post > 0xffffffffffffffffn)
			throw Error('Splice delta exceeds prior free units');
		row[change.owner] = String(post);
		byId.set(row.id, row);
	}
	const expected = new Set(f.balances.map((b) => b.id));
	for (const b of byId.values())
		if (
			!expected.has(b.id) &&
			(BigInt(b.local) ||
				BigInt(b.peer) ||
				joined.htlcs.some((h) => h.allocations.some((a) => a.assetId === b.id)))
		)
			throw Error('Splice omitted an outstanding issuance');
	joined.balances = [...byId.values()]
		.filter((b) => expected.has(b.id))
		.sort((a, b) => a.id.localeCompare(b.id));
	return joined;
}
