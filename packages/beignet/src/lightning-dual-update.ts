import * as ecc from '@bitcoinerlab/secp256k1';
import { Transaction } from 'bitcoinjs-lib';
import {
	encoding,
	lightning,
	tapchannel,
	tapchannelmsg,
	tapgarden
} from 'ts-tap';
import type { AssetLightningWallet } from './lightning-service';
import {
	bytes,
	hex,
	unhex,
	unbytes,
	pack,
	unpack
} from './lightning-dual-funding-data';
import {
	retainSplice,
	spliceEvidence,
	readSpliceRecord
} from './lightning-dual-splice-store';
import {
	conversionSeedDigest,
	recordSeedMismatch,
	seedMismatched,
	seedSpliceDigests,
	SEED_MISMATCH,
	storeKeys,
	storeRows,
	type ConversionEra
} from './lightning-asset-era';
import {
	advanceLedger,
	updateEra,
	updateFunding,
	updateKey,
	type FundingInventory,
	type UpdateLedger
} from './lightning-dual-update-state';
import { updateRequest, updateOutputs } from './lightning-dual-update-holder';
import type {
	UpdateRound,
	UpdateHtlcSigner,
	MemberEvidence,
	PeerMember,
	SignedMember
} from './lightning-dual-update-types';
import type { AssetOpenPair } from './lightning-engine';

type Side = 'local' | 'remote';
const holders: Side[] = ['local', 'remote'];
type JointShare = { id: string; sig: string }[];
interface Shares<T> {
	kind: 'joint' | 'htlc';
	digest: string;
	members: { outpoint: string; holders: [T, T] }[];
}
export interface UpdateReceipt {
	localTemplateTxid: string;
	remoteTemplateTxid: string;
	funding: UpdateRound['members'][number]['funding'];
	localPoint: string;
	remotePoint: string;
	localBalanceMsat: string;
	remoteBalanceMsat: string;
	minimumDepth: number;
	outpoint: string;
	fundingRoot: string;
	fundingProofs: string;
	localCommitment: string;
	remoteCommitment: string;
	localProofs: string;
	remoteProofs: string;
	localHtlcSignatures: string;
	remoteHtlcSignatures: string;
	ledger: UpdateLedger;
}
/**
 * A parent's secured receipt as a splice reads it (#2151 T5b4b, contract
 * v1.2 section 2): a round's `UpdateReceipt`, or at a conversion era's
 * seed the seed view, which only the splice's row 20 returns. The seed
 * view has no HTLC signatures, which the engine refuses for a parent the
 * conversion created, and no template txids, which no part keeps: the
 * live exits set both txids from their rebuild before reading them, and
 * no other reader of row 20 reads them.
 */
export type SeedUpdateReceipt = Omit<
	UpdateReceipt,
	| 'localTemplateTxid'
	| 'remoteTemplateTxid'
	| 'localHtlcSignatures'
	| 'remoteHtlcSignatures'
> &
	Partial<
		Pick<
			UpdateReceipt,
			| 'localTemplateTxid'
			| 'remoteTemplateTxid'
			| 'localHtlcSignatures'
			| 'remoteHtlcSignatures'
		>
	>;
interface Retained {
	channelId: string;
	digest: string;
	stateNumber: string;
	members: UpdateReceipt[];
}

export function copyUpdateData<T>(input: T): T {
	if (Buffer.isBuffer(input)) return Buffer.from(input) as T;
	if (Array.isArray(input)) return input.map(copyUpdateData) as T;
	if (input && typeof input === 'object') {
		// A separately installed engine can supply a different bitcoinjs constructor.
		const value = input as Partial<Transaction>;
		if (Array.isArray(value.ins) && Array.isArray(value.outs)) {
			const serialized = value.toBuffer?.();
			if (!Buffer.isBuffer(serialized))
				throw Error('Missing serialized Bitcoin transaction');
			const raw = Buffer.from(serialized);
			const tx = Transaction.fromBuffer(raw);
			if (!tx.toBuffer().equals(raw))
				throw Error('Noncanonical serialized Bitcoin transaction');
			return tx as T;
		}
		return Object.fromEntries(
			Object.keys(input)
				.sort()
				.map((k) => [k, copyUpdateData((input as Record<string, unknown>)[k])])
		) as T;
	}
	return input;
}
export const updateFingerprint = (value: unknown) =>
	encoding.sha256(
		Buffer.from(
			JSON.stringify(value, (_k, v) =>
				typeof v === 'bigint' ? { uint: String(v) } : v
			)
		)
	);
export interface SpliceUpdateScope {
	prefix: string;
	funding: FundingInventory;
	ledger: UpdateLedger;
	current(): void;
}
const scopeKey = (r: UpdateRound, scope?: SpliceUpdateScope) =>
	scope?.prefix ?? updateKey(r);
const agreementKey = (r: UpdateRound, scope?: SpliceUpdateScope) =>
	scope
		? scope.prefix + 'agreement'
		: 'update/' + r.channelId + '/' + r.stateNumber + '/agreement';
/** A prior digest a round can bind: 32 bytes. */
const isDigest = (d: unknown): d is Buffer =>
	Buffer.isBuffer(d) && d.length === 32;
/**
 * A conversion era's seed digest checked against what its first round
 * bound, once both sides' ids are known (#2151 T5b3, contract v1.2
 * section 3): one hash, every round, so a mismatch found by any call is
 * found again by every later one until its row stands. A receipt that does
 * not read refuses the round and never skips the check. A mismatch keeps
 * its row before it throws, in whichever call finds it, the check included:
 * a refused round is never secured, so no ledger could keep it, and a
 * later round of one side alone, or a replay with no check before it,
 * would otherwise pass over a seed the host computed as another. It is
 * reported once, by the call that wrote the row, with the era's final
 * digest and both digests.
 */
function checkSeed(
	store: lightning.LightningStore,
	era: ConversionEra,
	ledger: UpdateLedger,
	report?: (error: unknown) => void
): void {
	const seed = ledger.seed;
	if (!seed || seed.ids.local === undefined || seed.ids.peer === undefined)
		return;
	const host = conversionSeedDigest(era, {
		local: seed.ids.local,
		peer: seed.ids.peer
	});
	if (host === undefined) throw Error('Missing original asset channel record');
	if (host === seed.digest) return;
	if (recordSeedMismatch(store, era, seed.digest, host))
		try {
			report?.(
				Object.assign(Error(SEED_MISMATCH), {
					channelId: era.channelId,
					finalDigest: era.finalDigest,
					engineDigest: seed.digest,
					hostDigest: host
				})
			);
		} catch {
			// The refusal below stands.
		}
	throw Error(SEED_MISMATCH);
}
/**
 * The seed digest the era's splices at its seed bound, checked at its
 * first round (#2151 T5b4b, contract v1.2 section 3): a splice at a seed
 * N >= 1 binds the seed's digest unseen (beignet#2279), and the first
 * round's prior is the digest the engine holds, so each splice receipt of
 * the era at N with a prior must have bound that one. A difference is a
 * seed mismatch, kept and reported once as `checkSeed` keeps one, in
 * whichever call finds it. The receipts are the era's own by the claim
 * era's walk from their parents (`seedSpliceDigests`), never by their
 * state alone. Once both ids are known `checkSeed` checks the digest the
 * round bound, and so the splices' too.
 */
function checkSeedSplices(
	store: lightning.LightningStore,
	era: ConversionEra,
	seed: string,
	report?: (error: unknown) => void
): void {
	for (const bound of seedSpliceDigests(
		storeRows(store),
		storeKeys(store),
		era
	)) {
		if (bound === seed) continue;
		if (recordSeedMismatch(store, era, seed, bound))
			try {
				report?.(
					Object.assign(Error(SEED_MISMATCH), {
						channelId: era.channelId,
						finalDigest: era.finalDigest,
						engineDigest: seed,
						hostDigest: bound
					})
				);
			} catch {
				// The refusal below stands.
			}
		throw Error(SEED_MISMATCH);
	}
}
/**
 * Each member's views of a round. `sponsored`, the host's payments opt-in,
 * lets an HTLC output keep dust only, its claim paid by a wallet coin
 * (`updateRequest`); every member reads the round as the check did.
 * `report` hears a conversion era's seed mismatch once (`checkSeed`).
 */
function contexts(
	store: lightning.LightningStore,
	r: UpdateRound,
	scope?: SpliceUpdateScope,
	sponsored = false,
	report?: (error: unknown) => void
) {
	if (scope) {
		scope.current();
		const f = scope.funding,
			m = r.members[0],
			ledger = scope.ledger;
		if (r.members.length !== 1 || m.outpoint !== f.outpoint)
			throw Error('Splice exit must bind its approved new funding');
		return [
			{
				f,
				m,
				ledger,
				views: {
					local: updateRequest(r, m, 'local', f, ledger, sponsored),
					remote: updateRequest(r, m, 'remote', f, ledger, sponsored)
				}
			}
		];
	}
	const { era, fundings: all } = updateEra(store, r);
	// A conversion era whose seed was found to differ refuses every round,
	// at any height, before its ledger is read: one point read by its final
	// digest, in every call, the members' included.
	if (era.kind === 'conversion' && seedMismatched(storeRows(store), era))
		throw Error(SEED_MISMATCH);
	// The engine binds the seed's digest as the prior of the first round
	// above it at every seed N, 0 included (ASB:200, :664), so a
	// conversion era's first round needs one, where an opening's state 1
	// has none. No round of an era is at or below its seed.
	const first =
		era.kind === 'conversion' && r.stateNumber === era.seed.stateNumber + 1n;
	if (
		era.kind === 'conversion'
			? r.stateNumber <= era.seed.stateNumber || !isDigest(r.priorDigest)
			: r.stateNumber === 1n
				? r.priorDigest !== undefined
				: !isDigest(r.priorDigest)
	)
		throw Error('Missing or unexpected predecessor state digest');
	if (first && era.kind === 'conversion')
		checkSeedSplices(store, era, hex(r.priorDigest!), report);
	return all.map((f, i) => {
		const m = r.members[i];
		// The first round's prior is the seed's ledger, which no receipt
		// keeps: the seed's units, no HTLC, and each side's id unlearned,
		// its `next` a placeholder. The digest it bound is the engine's seed
		// digest, kept with the ids each side's first add sets.
		const secured =
			!first && r.priorDigest
				? loadWalletUpdateReceipt(
						store,
						r.channelId,
						hex(r.priorDigest),
						String(r.stateNumber - 1n),
						m.outpoint
					)
				: undefined;
		if (
			secured &&
			(secured.fundingRoot !== f.final.root ||
				secured.fundingProofs !== f.final.proofs)
		)
			throw Error('Secured predecessor belongs to another funding generation');
		const prior: UpdateLedger | undefined = first
			? {
					balances: f.balances.map((b) => ({ ...b })),
					htlcs: [],
					next: { local: '0', peer: '0' },
					seed: { digest: hex(r.priorDigest!), ids: {} }
				}
			: secured?.ledger;
		const ledger = advanceLedger(r, f, prior);
		if (era.kind === 'conversion') checkSeed(store, era, ledger, report);
		const views = {
			local: updateRequest(r, m, 'local', f, ledger, sponsored),
			remote: updateRequest(r, m, 'remote', f, ledger, sponsored)
		};
		return { f, m, ledger, views };
	});
}
/**
 * The texts of a round's own checks: the host's constants, which say
 * nothing of balances, keys or paths, so a refusal sends them to the peer
 * as they are. Any other error is a store or decode fault.
 */
export const CHECK_TEXTS: ReadonlySet<string> = new Set([
	// The funding and the round's identity.
	'Invalid state update identity',
	'Missing original opening',
	'Missing original asset channel record',
	'Update requires the original enrolled device and channel role',
	'Funding reorganization is awaiting reconciliation',
	'Splice update funding belongs to another channel',
	'Retained splice funding receipt changed',
	'Update must cover every enforceable funding output',
	'Update funding differs from the approved wallet generation',
	// The predecessor and its secured receipt.
	'Splice exit must bind its approved new funding',
	'Missing or unexpected predecessor state digest',
	'Secured predecessor belongs to another funding generation',
	'Missing durable splice record',
	'Wrong replacement update funding',
	'Missing updated holder recovery evidence',
	// A conversion era's seed (#2151 T5b3).
	"Asset conversion seed differs from the engine's first round",
	// The ledger.
	'Invalid update fee',
	'Invalid asset update HTLC',
	'Invalid issuance-specific HTLC amount',
	'Duplicate HTLC issuance',
	'Unexpected HTLC id for offerer',
	'Insufficient free units for this offerer and issuance',
	'Unknown asset update',
	'Missing prior directional HTLC',
	'Fulfillment does not open the payment hash',
	'Invalid asset update host record',
	'Invalid malformed asset HTLC fail',
	'Asset update height was agreed with another round',
	// Each holder's view.
	'Commitment spend keys or delay differ from channel terms',
	'Update commitment spends unexpected funding',
	'Logical HTLC state differs from the authorized update',
	'Missing asset commitment carrier',
	'Commitment output differs from its negotiated Bitcoin tree',
	'Asset output cannot pay the agreed recovery fee and dust',
	'Mismatched HTLC output map',
	'HTLC wire and carrier metadata disagree',
	'Duplicate or reversed HTLC carrier',
	'HTLC spend tree, hash or amount changed',
	'Bitcoin HTLC signature digest differs from its exact second-level spend',
	'Unknown Bitcoin commitment output',
	'Asset HTLC was trimmed from the Bitcoin commitment'
]);
/**
 * Judges a round before either side records it: every read and check
 * `signWalletUpdate` makes before it takes a key, so a round this passes
 * fails at the members only by a key, the lock or the store, never by its
 * content. Synchronous, with no wallet lock: it writes nothing but a
 * conversion era's seed mismatch row, once, when it is the call that finds
 * the mismatch (#2151 T5b3), which `onError` then hears once. A throw
 * refuses the round, and the engine sends its text to the peer, so a fault
 * of the store goes to `onError` and is refused as one text of the host's
 * own. `sponsored` is the host's payments opt-in, as every member reads it.
 */
export function checkWalletUpdate(
	store: lightning.LightningStore,
	source: UpdateRound,
	onError?: (error: unknown) => void,
	sponsored = false
): void {
	try {
		const r = copyUpdateData(source);
		// The round's own slot would refuse another round at a height
		// already agreed, but only after both offers.
		const agreed = spliceEvidence(store, agreementKey(r));
		if (agreed !== undefined && agreed !== bytes(r.digest))
			throw Error('Asset update height was agreed with another round');
		contexts(store, r, undefined, sponsored, onError);
	} catch (error) {
		if (error instanceof Error && CHECK_TEXTS.has(error.message)) throw error;
		// The engine sends the refusal's text to the peer, so a report that
		// throws never takes the place of the host's own.
		try {
			onError?.(error);
		} catch {
			// The refusal below stands.
		}
		throw Error('Asset update check could not read this channel');
	}
}
function slot(
	store: lightning.LightningStore,
	r: UpdateRound,
	scope?: SpliceUpdateScope
) {
	retainSplice(store, agreementKey(r, scope), r.digest);
	retainSplice(store, scopeKey(r, scope) + 'transcript', updateFingerprint(r));
}
function checkBinding(
	store: lightning.LightningStore,
	r: UpdateRound,
	scope?: SpliceUpdateScope
) {
	if (
		spliceEvidence(store, agreementKey(r, scope)) !== bytes(r.digest) ||
		spliceEvidence(store, scopeKey(r, scope) + 'transcript') !==
			bytes(updateFingerprint(r))
	)
		throw Error('Update template differs from original device approval');
}
export async function signWalletUpdate(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: UpdateRound,
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
): Promise<Buffer> {
	const r = copyUpdateData(source);
	return wallet.lock('wallet', async () => {
		if (wallet.network !== 'regtest')
			throw Error('Joint asset updates require an enrolled regtest wallet');
		const group = contexts(store, r, scope, sponsored, onError);
		slot(store, r, scope);
		const prior = spliceEvidence(store, scopeKey(r, scope) + 'local');
		if (prior) return unbytes(prior);
		const result: Shares<JointShare> = {
			kind: 'joint',
			digest: hex(r.digest),
			members: []
		};
		for (const { f, m, views } of group) {
			if (!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(f.localKey))))
				throw Error('Missing original local joint funding key');
			const parts: JointShare[] = [];
			for (const side of r.localIsInitiator
				? holders
				: [...holders].reverse()) {
				const c = views[side],
					joint: JointShare = [];
				for (const { assetId, sigHash } of tapchannel.jointCommitmentDigests(
					c.req
				)) {
					const sig = await wallet.keys.signVirtualTx({
						key: tapgarden.keyFromRecord(f.localKey),
						sigHash
					});
					if (!ecc.verifySchnorr(sigHash, unhex(f.keys[0], 32), sig))
						throw Error('Local joint authorization does not verify');
					joint.push({ id: hex(assetId), sig: hex(sig) });
				}
				parts.push(joint);
			}
			result.members.push({
				outpoint: m.outpoint,
				holders: [parts[0], parts[1]]
			});
		}
		if (scope) scope.current();
		else updateFunding(store, r);
		const out = pack(result);
		retainSplice(store, scopeKey(r, scope) + 'local', out);
		return out;
	});
}
function jointResults(
	store: lightning.LightningStore,
	r: UpdateRound,
	pieces: AssetOpenPair<Buffer>,
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
) {
	checkBinding(store, r, scope);
	const group = contexts(store, r, scope, sponsored, onError),
		mine = r.localIsInitiator ? 0 : 1;
	if (
		spliceEvidence(store, scopeKey(r, scope) + 'local') !== bytes(pieces[mine])
	)
		throw Error('Missing or substituted local update shares');
	const pair = pieces.map((s) => unpack<Shares<JointShare>>(s));
	if (
		pair.some(
			(s) =>
				s.kind !== 'joint' ||
				s.digest !== hex(r.digest) ||
				s.members.length !== group.length
		)
	)
		throw Error('Update shares refer to different members or state');
	return group.map(({ f, m, ledger, views }) => {
		const checked = (side: Side) => {
			const c = views[side],
				n = (side === 'local') === r.localIsInitiator ? 0 : 1;
			const shares = pair.map((s) => {
				const subset = s.members.filter((x) => x.outpoint === m.outpoint);
				if (subset.length !== 1 || subset[0].holders.length !== 2)
					throw Error('Unknown, duplicate or missing update funding member');
				return subset[0].holders[n];
			});
			const ds = tapchannel.jointCommitmentDigests(c.req);
			if (shares.some((s) => s.length !== ds.length))
				throw Error('Unexpected joint funding authorization count');
			const joint = ds.map(({ assetId }, i) => {
				if (shares.some((s) => s[i].id !== hex(assetId)))
					throw Error('Mismatched joint funding issuance');
				return {
					assetId,
					firstSignature: unhex(shares[mine][i].sig, 64),
					secondSignature: unhex(shares[1 - mine][i].sig, 64)
				};
			});
			return updateOutputs(c, tapchannel.completeJointCommitment(c.req, joint));
		};
		return { f, m, ledger, local: checked('local'), remote: checked('remote') };
	});
}
export async function signWalletUpdateHtlcs(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: UpdateRound,
	pieces: AssetOpenPair<Buffer>,
	signer: UpdateHtlcSigner,
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
): Promise<Buffer> {
	const r = copyUpdateData(source),
		pair = copyUpdateData(pieces);
	return wallet.lock('wallet', async () => {
		const group = jointResults(store, r, pair, scope, sponsored, onError);
		retainSplice(store, scopeKey(r, scope) + 'joints', pack(pair.map(bytes)));
		const past = spliceEvidence(store, scopeKey(r, scope) + 'local-htlcs');
		if (past) return unbytes(past);
		const result: Shares<string> = {
			kind: 'htlc',
			digest: hex(r.digest),
			members: []
		};
		for (const g of group) {
			const partial = (side: Side) => {
				const rows = g[side].requests.map((row) =>
					row.map(({ local, entry }) =>
						tapchannel.assetSignature(
							local,
							signer.signHtlc(
								Buffer.from(local.sigHash),
								Buffer.from(g.m[side].point),
								unhex(r.terms.localBasepoints.htlcBasepoint, 33),
								g.m.outpoint,
								entry.offeredBy,
								entry.id,
								hex(local.assetId)
							)
						)
					)
				);
				return bytes(tapchannelmsg.encodeHtlcPartialSigs(rows));
			};
			result.members.push({
				outpoint: g.m.outpoint,
				holders: r.localIsInitiator
					? [partial('local'), partial('remote')]
					: [partial('remote'), partial('local')]
			});
		}
		if (scope) scope.current();
		else updateFunding(store, r);
		const out = pack(result);
		retainSplice(store, scopeKey(r, scope) + 'local-htlcs', out);
		return out;
	});
}
function verify(
	store: lightning.LightningStore,
	r: UpdateRound,
	joints: AssetOpenPair<Buffer>,
	htlcs: AssetOpenPair<Buffer>,
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
) {
	const group = jointResults(store, r, joints, scope, sponsored, onError),
		mine = r.localIsInitiator ? 0 : 1;
	if (
		spliceEvidence(store, scopeKey(r, scope) + 'joints') !==
			bytes(pack(joints.map(bytes))) ||
		spliceEvidence(store, scopeKey(r, scope) + 'local-htlcs') !==
			bytes(htlcs[mine])
	)
		throw Error('Missing local authorization of the exact HTLC parents');
	const pair = htlcs.map((s) => unpack<Shares<string>>(s));
	if (
		pair.some(
			(s) =>
				s.kind !== 'htlc' ||
				s.digest !== hex(r.digest) ||
				s.members.length !== group.length
		)
	)
		throw Error('Unexpected HTLC share phase or round');
	return group.map((g) => {
		const checked = (side: Side) => {
			const n = (side === 'local') === r.localIsInitiator ? 0 : 1;
			const raws = pair.map((s) => {
				const m = s.members.filter((x) => x.outpoint === g.m.outpoint);
				if (m.length !== 1 || m[0].holders.length !== 2)
					throw Error('Missing or duplicate HTLC funding generation');
				return unbytes(m[0].holders[n]);
			});
			const signatures = raws.map(tapchannelmsg.decodeHtlcPartialSigs),
				final = g[side];
			if (signatures.some((rows) => rows.length !== final.requests.length))
				throw Error('Missing signed HTLC output');
			final.requests.forEach((reqs, i) => {
				if (signatures.some((rows) => rows[i].length !== reqs.length))
					throw Error('Missing signed HTLC issuance');
				reqs.forEach((req, j) => {
					tapchannel.verifyAssetSignature(req.local, signatures[mine][i][j]);
					tapchannel.verifyAssetSignature(req.peer, signatures[1 - mine][i][j]);
				});
			});
			const sender = side === 'local' ? 1 - mine : mine;
			return {
				tx: final.tx,
				evidence: { ...final.evidence, htlcSignatures: raws[sender] }
			};
		};
		return { ...g, local: checked('local'), remote: checked('remote') };
	});
}
export async function verifyWalletUpdate(
	store: lightning.LightningStore,
	source: UpdateRound,
	input: AssetOpenPair<Buffer>,
	htlcs: AssetOpenPair<Buffer>,
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
): Promise<MemberEvidence[]> {
	const r = copyUpdateData(source),
		s = copyUpdateData(input);
	const partials = copyUpdateData(htlcs);
	const full = verify(store, r, s, partials, scope, sponsored, onError);
	retainSplice(
		store,
		scopeKey(r, scope) + 'partials',
		pack(partials.map(bytes))
	);
	return full.map((m) => ({
		outpoint: m.m.outpoint,
		local: m.local.evidence,
		remote: m.remote.evidence
	}));
}
export async function retainWalletUpdate(
	store: lightning.LightningStore,
	source: UpdateRound,
	input: readonly SignedMember[],
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
): Promise<void> {
	const r = copyUpdateData(source),
		signed = copyUpdateData(input),
		saved = readSpliceRecord<[string, string]>(
			store,
			scopeKey(r, scope) + 'joints'
		),
		partials = readSpliceRecord<[string, string]>(
			store,
			scopeKey(r, scope) + 'partials'
		);
	const group = verify(
		store,
		r,
		[unbytes(saved[0]), unbytes(saved[1])],
		[unbytes(partials[0]), unbytes(partials[1])],
		scope,
		sponsored,
		onError
	);
	if (signed.length !== group.length)
		throw Error('Missing cross-signed funding member');
	const members = group.map((g) => {
		const selected = signed.filter((s) => s.outpoint === g.m.outpoint);
		if (selected.length !== 1) throw Error('Unexpected cross-signed member');
		const member = selected[0],
			funding = Transaction.fromHex(g.m.funding.fundingTxHex),
			prev = funding.outs[g.m.funding.fundingOutputIndex];
		for (const side of holders) {
			const tx = Transaction.fromHex(member[side].toHex()),
				witness = tx.ins[0]?.witness;
			if (!witness) throw Error('Missing cross-signed commitment');
			tx.setWitness(0, []);
			const supplied =
				side === 'local' ? member.localEvidence : member.remoteEvidence;
			if (
				tx.toHex() !== g[side].tx.toHex() ||
				!updateFingerprint(copyUpdateData(supplied)).equals(
					updateFingerprint(copyUpdateData(g[side].evidence))
				)
			)
				throw Error(
					'Updated transaction or auxiliary proofs do not match the negotiated holder'
				);
			if (side === 'local' || witness.length) {
				if (
					witness.length !== 1 ||
					witness[0].length !== 64 ||
					!ecc.verifySchnorr(
						tx.hashForWitnessV1(0, [prev.script], [prev.value], 0),
						prev.script.subarray(2),
						witness[0]
					)
				)
					throw Error('Invalid updated Bitcoin commitment witness');
			}
		}
		return {
			outpoint: g.m.outpoint,
			funding: g.m.funding,
			localTemplateTxid: g.m.local.tx.getId(),
			remoteTemplateTxid: g.m.remote.tx.getId(),
			minimumDepth: g.f.final.minimumDepth,
			fundingRoot: g.f.final.root,
			fundingProofs: g.f.final.proofs,
			localPoint: hex(g.m.local.point),
			remotePoint: hex(g.m.remote.point),
			localBalanceMsat: String(g.m.local.localBalanceMsat),
			remoteBalanceMsat: String(g.m.local.remoteBalanceMsat),
			localCommitment: member.local.toHex(),
			remoteCommitment: member.remote.toHex(),
			localProofs: hex(g.local.evidence.proofs),
			remoteProofs: hex(g.remote.evidence.proofs),
			localHtlcSignatures: hex(g.local.evidence.htlcSignatures),
			remoteHtlcSignatures: hex(g.remote.evidence.htlcSignatures),
			ledger: g.ledger
		};
	});
	retainSplice(
		store,
		scopeKey(r, scope) + 'retained',
		pack({
			channelId: r.channelId,
			digest: hex(r.digest),
			stateNumber: String(r.stateNumber),
			members
		} satisfies Retained)
	);
}
/** The peer's side of a round this device signed but has not secured. */
export type PeerUpdateReceipt = Pick<
	UpdateReceipt,
	| 'outpoint'
	| 'funding'
	| 'remoteTemplateTxid'
	| 'minimumDepth'
	| 'fundingRoot'
	| 'fundingProofs'
	| 'remotePoint'
	| 'remoteCommitment'
	| 'remoteProofs'
	| 'remoteHtlcSignatures'
	| 'ledger'
>;
interface PeerRetained {
	channelId: string;
	digest: string;
	stateNumber: string;
	members: PeerUpdateReceipt[];
}
/**
 * Keep the peer's exact commitment on every member before this device signs
 * it. The peer can publish it before it returns its own signatures.
 */
export async function retainWalletPeerUpdate(
	store: lightning.LightningStore,
	source: UpdateRound,
	input: readonly PeerMember[],
	scope?: SpliceUpdateScope,
	sponsored = false,
	onError?: (error: unknown) => void
): Promise<void> {
	const r = copyUpdateData(source),
		supplied = copyUpdateData(input),
		saved = readSpliceRecord<[string, string]>(
			store,
			scopeKey(r, scope) + 'joints'
		),
		partials = readSpliceRecord<[string, string]>(
			store,
			scopeKey(r, scope) + 'partials'
		);
	const group = verify(
		store,
		r,
		[unbytes(saved[0]), unbytes(saved[1])],
		[unbytes(partials[0]), unbytes(partials[1])],
		scope,
		sponsored,
		onError
	);
	if (supplied.length !== group.length)
		throw Error('Missing peer commitment member');
	const members = group.map((g): PeerUpdateReceipt => {
		const selected = supplied.filter((s) => s.outpoint === g.m.outpoint);
		if (selected.length !== 1) throw Error('Unexpected peer commitment member');
		const [member] = selected;
		if (
			member.remote.hasWitnesses() ||
			member.remote.toHex() !== g.remote.tx.toHex() ||
			!updateFingerprint(copyUpdateData(member.remoteEvidence)).equals(
				updateFingerprint(copyUpdateData(g.remote.evidence))
			)
		)
			throw Error(
				'Peer commitment or auxiliary proofs do not match the negotiated holder'
			);
		return {
			outpoint: g.m.outpoint,
			funding: g.m.funding,
			remoteTemplateTxid: g.m.remote.tx.getId(),
			minimumDepth: g.f.final.minimumDepth,
			fundingRoot: g.f.final.root,
			fundingProofs: g.f.final.proofs,
			remotePoint: hex(g.m.remote.point),
			remoteCommitment: member.remote.toHex(),
			remoteProofs: hex(g.remote.evidence.proofs),
			remoteHtlcSignatures: hex(g.remote.evidence.htlcSignatures),
			ledger: g.ledger
		};
	});
	retainSplice(
		store,
		scopeKey(r, scope) + 'peer-retained',
		pack({
			channelId: r.channelId,
			digest: hex(r.digest),
			stateNumber: String(r.stateNumber),
			members
		} satisfies PeerRetained)
	);
}
/** A secured receipt, or for the peer's side only, the commitment kept before signing it. */
export function loadWalletPeerUpdateReceipt(
	store: lightning.LightningStore,
	channelId: string,
	digest: string,
	stateNumber: string,
	outpoint: string
): PeerUpdateReceipt {
	unhex(channelId, 32);
	const key = updateKey({
		channelId,
		stateNumber: BigInt(stateNumber),
		digest: unhex(digest, 32)
	});
	if (
		spliceEvidence(store, key + 'splice/' + outpoint) ||
		spliceEvidence(store, key + 'retained')
	)
		return loadWalletUpdateReceipt(
			store,
			channelId,
			digest,
			stateNumber,
			outpoint
		);
	const r = readSpliceRecord<PeerRetained>(store, key + 'peer-retained');
	const m = r.members.find((member) => member.outpoint === outpoint);
	if (
		!m ||
		r.channelId !== channelId ||
		r.digest !== digest ||
		r.stateNumber !== stateNumber
	)
		throw Error('Missing updated holder recovery evidence');
	return m;
}
export function loadWalletUpdateReceipt(
	store: lightning.LightningStore,
	channelId: string,
	digest: string,
	stateNumber: string,
	outpoint: string
): UpdateReceipt {
	unhex(channelId, 32);
	const key = updateKey({
		channelId,
		stateNumber: BigInt(stateNumber),
		digest: unhex(digest, 32)
	});
	const replacement = spliceEvidence(store, key + 'splice/' + outpoint);
	if (replacement) {
		const m = unpack<UpdateReceipt>(unbytes(replacement));
		if (m.outpoint !== outpoint)
			throw Error('Wrong replacement update funding');
		return m;
	}
	const r = readSpliceRecord<Retained>(store, key + 'retained');
	const m = r.members.find((member) => member.outpoint === outpoint);
	if (
		!m ||
		r.channelId !== channelId ||
		r.digest !== digest ||
		r.stateNumber !== stateNumber
	)
		throw Error('Missing updated holder recovery evidence');
	return m;
}
