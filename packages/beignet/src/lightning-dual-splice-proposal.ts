import { asset, lightning, proof, tapgarden, TapError } from 'ts-tap';
import { BeignetLightningErrorCode } from './lightning-errors';
import {
	spliceEvidence,
	retainSplice,
	spliceNamespace,
	spliceKey,
	readSpliceRecord,
	type ActiveSplice
} from './lightning-dual-splice-store';
export {
	spliceEvidence,
	retainSplice,
	spliceKey
} from './lightning-dual-splice-store';
import { selectAssets } from './lightning-dual-proposal';
import {
	bytes,
	derivation,
	hex,
	ownedScript,
	pack,
	point,
	unbytes,
	unhex,
	unpack,
	type Proposal,
	type Side
} from './lightning-dual-funding-data';
import type { AssetLightningWallet } from './lightning-service';
import {
	loadWalletUpdateReceipt,
	type SeedUpdateReceipt
} from './lightning-dual-update';
import { participantBalances, updateKey } from './lightning-dual-update-state';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import {
	eraSpliceHead,
	spliceEra,
	storeRows,
	type AssetEra,
	type ConversionEra,
	type ConversionEraReceipt
} from './lightning-asset-era';

export interface WalletSpliceParentView {
	priorDigest?: Buffer;
	oldOutpoint: asset.OutPoint;
	stateNumber: bigint;
	walletGeneration: 4 | 5;
}
export interface WalletSpliceContext extends WalletSpliceParentView {
	channelId: string;
	peer: string;
	attempt: Buffer;
	/** The splice initiator may be the original channel acceptor. */
	isInitiator?: boolean;
	/** Reads this original device's live, secured Lightning state. */
	currentParent(): WalletSpliceParentView | undefined;
	/** True only for the same admitted, connected parent while the original device refreshes its funding observation. */
	parentObservationPending?(): boolean;
}
export type SelectWalletSplice = (
	ctx: Omit<
		WalletSpliceContext,
		'currentParent' | 'parentObservationPending'
	> & { role: Side }
) => Promise<{
	assets: readonly { assetId: Buffer; delta: bigint }[];
	relativeSatoshis: bigint;
	maximumFeeSats: bigint;
	bitcoinInputs?: readonly {
		prevTx: proof.MsgTx;
		outputIndex: number;
		bip86InternalKey?: Buffer;
	}[];
	bitcoinOutputs?: readonly {
		script: Buffer;
		value: bigint;
		bip86InternalKey?: Buffer;
	}[];
}>;
type AssetOutput = {
	serial: string;
	sats: string;
	role: 'asset-change' | 'withdrawal';
	key: string;
	script: string;
	amounts?: { id: string; amount: string }[];
};
export interface SpliceProposal {
	priorDigest?: string;
	stateNumber?: string;
	version: 1;
	channelId: string;
	attempt: string;
	oldOutpoint: string;
	owner: Side;
	jointKey: string;
	relativeSatoshis: string;
	maximumFeeSats: string;
	deltas: { id: string; delta: string }[];
	inputs: Proposal['inputs'];
	outputs: (
		| AssetOutput
		| {
				role: 'bitcoin';
				serial: string;
				sats: string;
				script: string;
				key?: string;
		  }
	)[];
}
export interface LocalSplice {
	bitcoinPsbt?: string;
	/**
	 * The funding bundle this attempt finalizes (#245), fixed when this plan
	 * is written: 2, its funding output's files alone, this side's own change
	 * and withdrawal files kept beside it. A plan without it, as a build
	 * before wrote it, finalizes version 1.
	 */
	bundleVersion?: 2;
	proposal: SpliceProposal;
	peer: string;
	selected: tapgarden.OwnedAssetRecord[];
	joint: tapgarden.KeyRecord;
	changeScript: tapgarden.KeyRecord;
	changeAnchor: tapgarden.KeyRecord;
	withdrawalScript: tapgarden.KeyRecord;
	withdrawalAnchor: tapgarden.KeyRecord;
}
const originalContexts = new WeakMap<
	WalletSpliceContext,
	WalletSpliceContext
>();
const observationErrors = new WeakMap<Error, WalletSpliceContext>();

function sameSpliceParent(
	view: WalletSpliceParentView | undefined,
	expected: WalletSpliceParentView
): boolean {
	return (
		view !== undefined &&
		view.walletGeneration === expected.walletGeneration &&
		view.stateNumber === expected.stateNumber &&
		view.oldOutpoint.index === expected.oldOutpoint.index &&
		view.oldOutpoint.hash.equals(expected.oldOutpoint.hash) &&
		(expected.priorDigest
			? view.priorDigest?.equals(expected.priorDigest) === true
			: view.priorDigest === undefined)
	);
}

/** Match a wallet refusal to the original device and the exact host invocation that lost its observation. */
export function isSpliceParentObservationPending(
	error: unknown,
	context: unknown
): boolean {
	const snapshot =
		error instanceof Error ? observationErrors.get(error) : undefined;
	if (!snapshot) return false;
	const original = originalContexts.get(snapshot) ?? snapshot;
	try {
		return (
			context === original &&
			original.channelId === snapshot.channelId &&
			original.peer === snapshot.peer &&
			original.isInitiator === snapshot.isInitiator &&
			original.attempt.equals(snapshot.attempt) &&
			sameSpliceParent(original, snapshot) &&
			(original.parentObservationPending?.() === true ||
				sameSpliceParent(original.currentParent(), snapshot))
		);
	} catch {
		// A closed device cannot corroborate the observation that failed.
		return false;
	}
}

export function spliceContext(
	source: WalletSpliceContext
): WalletSpliceContext {
	unhex(source.channelId, 32);
	unhex(source.peer, 33);
	if (
		(source.priorDigest !== undefined &&
			(!Buffer.isBuffer(source.priorDigest) ||
				source.priorDigest.length !== 32)) ||
		!Buffer.isBuffer(source.attempt) ||
		source.attempt.length !== 32 ||
		!Buffer.isBuffer(source.oldOutpoint.hash) ||
		source.oldOutpoint.hash.length !== 32 ||
		!Number.isSafeInteger(source.oldOutpoint.index) ||
		source.oldOutpoint.index < 0 ||
		source.oldOutpoint.index > 0xffffffff ||
		(source.isInitiator !== undefined &&
			typeof source.isInitiator !== 'boolean')
	)
		throw Error('Invalid splice context');
	const copy = {
		...source,
		currentParent: source.currentParent.bind(source),
		...(source.parentObservationPending && {
			parentObservationPending: source.parentObservationPending.bind(source)
		}),
		...(source.priorDigest && { priorDigest: Buffer.from(source.priorDigest) }),
		attempt: Buffer.from(source.attempt),
		oldOutpoint: {
			hash: Buffer.from(source.oldOutpoint.hash),
			index: source.oldOutpoint.index
		}
	};
	originalContexts.set(copy, originalContexts.get(source) ?? source);
	return copy;
}
/**
 * The current check of every splice member: the attempt not abandoned,
 * then the era through `spliceEra` (#2151 T5b4b), which reads it once and
 * runs this check's head rule before its holds and its seed mismatch, so
 * an opening's texts keep their order; then the era's plan and the
 * context's state. A conversion era answers as the opening does, with
 * its own splice head, its plan at generation 5, the engine's seed rule
 * (no prior digest at a seed of 0, one at N >= 1), and no context below
 * its seed: the engine refuses one, and a context at state 0 on an era
 * seeded at N >= 1 would sign the seed's exits at state 0.
 */
export function checkCurrent(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext
): Side {
	if (spliceEvidence(store, spliceKey(ctx.attempt) + 'abandoned') !== undefined)
		throw Error('This splice attempt was abandoned');
	const era = spliceEra(store, ctx.channelId, {
		// The era's own splice head: era 0's `active/` row for the opening
		// (and, as before, with no era), a conversion era's own key, never
		// era 0's, which on asset, plain, asset still names era 0's child.
		head: (current) => {
			const head =
				current?.kind === 'conversion'
					? eraSpliceHead(storeRows(store), current)
					: spliceEvidence(store, 'active/' + ctx.channelId)
						? readSpliceRecord<ActiveSplice>(store, 'active/' + ctx.channelId)
						: undefined;
			if (
				head &&
				(head.reconciling ||
					head.outpoint !== point(ctx.oldOutpoint) ||
					BigInt(head.stateNumber) > ctx.stateNumber)
			)
				throw Error(
					'Locally adopted funding differs from the current splice parent'
				);
		}
	});
	const local = era?.local();
	if (
		!era ||
		!local ||
		(local.walletGeneration !== 4 && local.walletGeneration !== 5) ||
		local.peer !== ctx.peer ||
		local.channelId !== ctx.channelId
	)
		throw Error(
			'Splice requires an admitted generation 4 or 5 opening on this device'
		);
	if (
		ctx.walletGeneration !== local.walletGeneration ||
		typeof ctx.stateNumber !== 'bigint' ||
		ctx.stateNumber < 0n ||
		ctx.stateNumber >= 1n << 48n ||
		(ctx.stateNumber === 0n
			? ctx.priorDigest !== undefined
			: !ctx.priorDigest) ||
		ctx.stateNumber < era.seed.stateNumber
	)
		throw Error('Splice parent differs from the current original device state');
	if (ctx.priorDigest) loadSecuredSpliceInventory(store, ctx, era);
	const live = ctx.currentParent();
	if (
		!live &&
		ctx.parentObservationPending?.() === true &&
		localSplice(store, ctx)
	) {
		const error = new TapError(
			BeignetLightningErrorCode.SpliceParentObservation,
			'Waiting for the admitted funding observation'
		);
		observationErrors.set(error, ctx);
		throw error;
	}
	if (!sameSpliceParent(live, ctx))
		throw Error('Splice parent differs from the current original device state');
	return local.owner;
}
/**
 * The secured state a splice at `ctx` binds as its parent (row 20). Above
 * an era's first state, the round's agreement at the context's state and
 * its receipt for the parent, as always. At a conversion era's seed N >= 1
 * (#2151 T5b4b, contract v1.2 section 2) no round agreed N:
 * - with no era head, the parent must be the era's record funding, and
 *   its receipt is the seed view (`seedUpdateReceipt`);
 * - with one (an in-era child adopted at the seed), the child's
 *   replacement receipt, which its live splice kept under the seed digest
 *   it bound, `update/<ch>/<N>/<ctx.priorDigest>/splice/<head>`. The host
 *   never saw that digest, so this lookup is its only binding here.
 * Below a conversion era's seed nothing is secured.
 */
export function loadSecuredSpliceInventory(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	era: AssetEra | undefined = spliceEra(store, ctx.channelId)
): SeedUpdateReceipt {
	if (!ctx.priorDigest || ctx.stateNumber < 1n)
		throw Error('Missing irrevocable asset update');
	if (era?.kind === 'conversion' && ctx.stateNumber <= era.seed.stateNumber) {
		if (ctx.stateNumber < era.seed.stateNumber)
			throw Error('Unknown secured update');
		const head = eraSpliceHead(storeRows(store), era);
		if (!head) return seedUpdateReceipt(era, ctx);
		const at =
			updateKey({
				channelId: ctx.channelId,
				stateNumber: ctx.stateNumber,
				digest: ctx.priorDigest
			}) +
			'splice/' +
			head.outpoint;
		if (
			head.outpoint !== point(ctx.oldOutpoint) ||
			spliceEvidence(store, at) === undefined
		)
			throw Error('Unknown secured update');
		return loadWalletUpdateReceipt(
			store,
			ctx.channelId,
			hex(ctx.priorDigest),
			String(ctx.stateNumber),
			head.outpoint
		);
	}
	const pointer = spliceEvidence(
		store,
		'update/' + ctx.channelId + '/' + ctx.stateNumber + '/agreement'
	);
	if (pointer !== bytes(ctx.priorDigest)) throw Error('Unknown secured update');
	return loadWalletUpdateReceipt(
		store,
		ctx.channelId,
		hex(ctx.priorDigest),
		String(ctx.stateNumber),
		point(ctx.oldOutpoint)
	);
}
/**
 * A conversion era's seed as a secured parent (#2151 T5b4b, contract v1.2
 * section 2, the seed view): the record writer's member, which the engine
 * binds as a splice's parent at the seed, read from the era's `exits`
 * receipt candidate `b`, each field from its one right source:
 * - the outpoint, the funding reference, the root, both commitments and
 *   both proofs, and each holder's point: `b`'s own;
 * - the funding proofs as every round's receipt keeps them, base64, which
 *   must be `final`'s bundle, and the depth, which must be the binding's;
 * - the balances: the local recovery's, which must be the remote's, since
 *   no HTLC is open at the seed;
 * - the ledger: the seed's units, no HTLC and each side's next id a
 *   placeholder, with no `seed` field: the era's first round sets it;
 * - no template txid: no part keeps one, and the live exits rebuild both
 *   from the splice's own parent views before they read them;
 * - no HTLC signatures, absent and never `''`: the seed member's
 *   commitments are the conversion's transactions, and the engine refuses
 *   any value for such a parent.
 * Anything that does not read as the era's own seed refuses: `b`'s own
 * checks are `seedMember`'s, which a conversion of the era to bitcoin at
 * its seed runs too (#2151 T5b4c).
 */
function seedUpdateReceipt(
	era: ConversionEra,
	ctx: WalletSpliceContext
): SeedUpdateReceipt {
	const { b, fundingProofs } = seedMember(era, point(ctx.oldOutpoint));
	const local = era.local(),
		pair = era.participants();
	if (!local || !pair) throw Error('Missing updated holder recovery evidence');
	const mine = local.owner === 'initiator' ? 0 : 1;
	return {
		outpoint: b.fundingTxid + ':' + b.outputIndex,
		funding: {
			fundingTxHex: b.funding.fundingTxHex,
			fundingOutputIndex: b.funding.fundingOutputIndex,
			localFundingPubkey: b.funding.localFundingPubkey,
			remoteFundingPubkey: b.funding.remoteFundingPubkey,
			localFundingKeyIndex: b.funding.localFundingKeyIndex
		},
		fundingRoot: b.fundingRoot,
		fundingProofs,
		minimumDepth: b.minimumDepth,
		localCommitment: b.localCommitment,
		remoteCommitment: b.remoteCommitment,
		localProofs: b.localProofs,
		remoteProofs: b.remoteProofs,
		localPoint: b.localRecovery.point,
		remotePoint: b.remoteRecovery.point,
		localBalanceMsat: b.localRecovery.localBalanceMsat,
		remoteBalanceMsat: b.localRecovery.remoteBalanceMsat,
		ledger: {
			balances: participantBalances([pair[mine], pair[1 - mine]]),
			htlcs: [],
			next: { local: '0', peer: '0' }
		}
	};
}
/**
 * A conversion era's record member at its seed, `b = era.receipt().candidate`,
 * checked before any reader takes a field of it (#2151 T5b4c, contract v1.2
 * section 3): the seed view of a splice at the seed, and the seed source of
 * a conversion of the era to bitcoin, through this one helper, so the two
 * never check it apart. `b` is the member the engine binds, but the host
 * reads it from its own `exits` receipt, so each field the readers take is
 * tied to the part it must agree with:
 * - its outpoint and the era's funding are `outpoint`, the context's parent
 *   ("Unknown secured update": the context names no seed this era holds);
 * - its funding proofs, decoded from hex, are `final`'s bundle in base64, as
 *   every round's receipt keeps them, its depth is the binding's, and its
 *   two recoveries' balances are each other's, since no HTLC is open at the
 *   seed ("Missing updated holder recovery evidence").
 * The texts and their order are the seed view's, unchanged. Gives `b` and
 * its funding proofs in base64.
 */
export function seedMember(
	era: ConversionEra,
	outpoint: string
): { b: ConversionEraReceipt['candidate']; fundingProofs: string } {
	const b = era.receipt()?.candidate;
	const funding = era.funding();
	if (
		!b ||
		!funding ||
		b.fundingTxid + ':' + b.outputIndex !== outpoint ||
		funding.outpoint !== outpoint
	)
		throw Error('Unknown secured update');
	const part = era.finalProofs();
	const fundingProofs = bytes(unhex(b.fundingProofs));
	if (
		!part ||
		fundingProofs !== part.proofs ||
		b.minimumDepth !== era.depth() ||
		b.localRecovery.localBalanceMsat !== b.remoteRecovery.localBalanceMsat ||
		b.localRecovery.remoteBalanceMsat !== b.remoteRecovery.remoteBalanceMsat
	)
		throw Error('Missing updated holder recovery evidence');
	return { b, fundingProofs };
}
export function localSplice(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext
): LocalSplice | undefined {
	const saved = spliceEvidence(store, spliceKey(ctx.attempt) + 'local');
	if (!saved) return undefined;
	const local = unpack<LocalSplice>(unbytes(saved));
	const p = local.proposal;
	if (
		p.channelId !== ctx.channelId ||
		local.peer !== ctx.peer ||
		p.attempt !== hex(ctx.attempt) ||
		p.priorDigest !== (ctx.priorDigest && hex(ctx.priorDigest)) ||
		p.stateNumber !== (ctx.priorDigest && String(ctx.stateNumber)) ||
		p.oldOutpoint !== point(ctx.oldOutpoint) ||
		(ctx.isInitiator !== undefined &&
			(p.owner === 'initiator') !== ctx.isInitiator)
	)
		throw Error('Splice attempt changed parent or owner');
	return local;
}
export const spliceOwner = (
	ctx: WalletSpliceContext,
	originalOwner: Side
): Side =>
	ctx.isInitiator === undefined
		? originalOwner
		: ctx.isInitiator
			? 'initiator'
			: 'acceptor';

/** Retire an attempt that has not released any signature from the old joint input. */
export async function abandonWalletSplice(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceContext
): Promise<void> {
	const ctx = spliceContext(source),
		prefix = spliceKey(ctx.attempt);
	await wallet.lock('wallet', async () => {
		const local = localSplice(store, ctx);
		if (!local) return;
		const parent =
			spliceNamespace +
			'splice-parent/' +
			ctx.channelId +
			'/' +
			point(ctx.oldOutpoint);
		store.transaction((tx) => {
			if (
				tx.get(spliceNamespace + prefix + 'auth') !== undefined ||
				tx.get(spliceNamespace + prefix + 'final') !== undefined
			)
				throw Error(
					'Cannot retire a splice after releasing old funding authorizations'
				);
			tx.put(
				spliceNamespace + prefix + 'abandoned',
				JSON.stringify(bytes(ctx.attempt))
			);
			if (tx.get(parent) === JSON.stringify(bytes(ctx.attempt)))
				tx.remove(parent);
		});
		await wallet.anchor?.releaseFunding?.(prefix);
		if (local.selected.length)
			await wallet.stores.assets.releaseAssets?.(prefix);
	});
}
export async function proposeWalletSplice(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	select: SelectWalletSplice | undefined,
	source: WalletSpliceContext
): Promise<Buffer> {
	const ctx = spliceContext(source);
	if (!select || wallet.network !== 'regtest')
		throw Error('No private regtest splice policy');
	checkCurrent(store, ctx);
	return wallet.lock('wallet', async () => {
		const owner = spliceOwner(ctx, checkCurrent(store, ctx));
		const previous = localSplice(store, ctx);
		if (previous) {
			if (previous.proposal.owner !== owner)
				throw Error('Splice initiator changed');
			return pack(previous.proposal);
		}
		const origin = await loadWalletSpliceParent(wallet, store, ctx);
		const policyCtx = spliceContext(ctx);
		const terms = await select({
			channelId: ctx.channelId,
			peer: ctx.peer,
			attempt: policyCtx.attempt,
			oldOutpoint: policyCtx.oldOutpoint,
			stateNumber: ctx.stateNumber,
			...(ctx.priorDigest && { priorDigest: Buffer.from(ctx.priorDigest) }),
			walletGeneration: ctx.walletGeneration,
			isInitiator: ctx.isInitiator,
			role: owner
		});
		const max = 0xffffffffffffffffn;
		if (
			!Array.isArray(terms.assets) ||
			terms.assets.length > 6 ||
			typeof terms.maximumFeeSats !== 'bigint' ||
			terms.maximumFeeSats < 0n ||
			terms.maximumFeeSats > 2100000000000000n ||
			typeof terms.relativeSatoshis !== 'bigint' ||
			terms.relativeSatoshis < -2100000000000000n ||
			terms.relativeSatoshis > 2100000000000000n ||
			(terms.bitcoinInputs?.length ?? 0) > 251 ||
			(terms.bitcoinOutputs?.length ?? 0) > 251
		)
			throw Error('Invalid local splice policy terms');
		const deltas = terms.assets
			.map((a) => {
				if (
					!Buffer.isBuffer(a.assetId) ||
					a.assetId.length !== 32 ||
					typeof a.delta !== 'bigint' ||
					a.delta < -max ||
					a.delta > max
				)
					throw Error('Invalid local splice movement');
				return { id: hex(a.assetId), delta: String(a.delta) };
			})
			.sort((a, b) => a.id.localeCompare(b.id));
		if (new Set(deltas.map((a) => a.id)).size !== deltas.length)
			throw Error('Duplicate local splice issuance');
		const offset = owner === 'initiator' ? 0 : 1;
		const inputs: SpliceProposal['inputs'] = (terms.bitcoinInputs ?? []).map(
			(i, n) => ({
				prevTx: bytes(proof.encodeTx(i.prevTx, false)),
				vout: i.outputIndex,
				serial: String(3000 + n * 2 + offset),
				bip86: i.bip86InternalKey && hex(i.bip86InternalKey),
				assets: []
			})
		);
		const outputs: SpliceProposal['outputs'] = (terms.bitcoinOutputs ?? []).map(
			(o, n) => ({
				role: 'bitcoin',
				script: hex(o.script),
				sats: String(o.value),
				serial: String(2000 + n * 2 + offset),
				key: o.bip86InternalKey && hex(o.bip86InternalKey)
			})
		);
		const relativeSatoshis = String(terms.relativeSatoshis);
		const maximumFeeSats = String(terms.maximumFeeSats);
		const wanted = deltas
			.filter((a) => BigInt(a.delta) > 0n)
			.map((a) => ({ assetId: unhex(a.id, 32), amount: BigInt(a.delta) }));
		const reservation = spliceKey(ctx.attempt);
		const records = await wallet.stores.assets.listAssets();
		const selected = wanted.length
			? selectAssets(records, wanted, origin.groupKey, reservation)
			: [];
		const assetAnchors = new Set(
			records
				.filter((r) => !r.spent && !r.spentExternally)
				.map((r) => r.anchorOutPoint)
		);
		for (const input of inputs) {
			const op = {
				hash: proof.txid(proof.decodeTx(unbytes(input.prevTx))),
				index: input.vout
			};
			if (assetAnchors.has(point(op)))
				throw Error('Locally approved Bitcoin input contains assets');
		}
		const next = async (): Promise<tapgarden.KeyRecord> =>
			tapgarden.keyRecord(await wallet.keys.deriveNextKey(212));
		const joint = await next(),
			changeScript = await next(),
			changeAnchor = await next(),
			withdrawalScript = await next(),
			withdrawalAnchor = await next();
		const assetInputs = new Map<string, SpliceProposal['inputs'][number]>();
		for (const r of selected) {
			const raw = await wallet.stores.proofs.getProofFile(
				r.assetId,
				r.scriptKey,
				r.anchorOutPoint
			);
			if (!raw) throw Error('Missing owned splice input history');
			const tip = proof.fileLastProof(proof.decodeFile(raw));
			if (
				point(proof.proofOutPoint(tip)) !== r.anchorOutPoint ||
				hex(tip.asset.scriptKey) !== r.scriptKey ||
				hex(asset.assetId(tip.asset)) !== r.assetId ||
				hex(asset.encodeAsset(tip.asset)) !== r.asset ||
				!(await wallet.keys.isLocalKey(
					tapgarden.keyFromRecord(r.scriptKeyDescriptor!)
				))
			)
				throw Error('Owned splice input differs from its history or key');
			const auth = await lightning.signFundingOwnershipProof(tip, {
				chainParamsHrp: 'taprt',
				signer: wallet.keys,
				scriptKeyDerivation: derivation(r)
			});
			const i = assetInputs.get(r.anchorOutPoint) ?? {
				prevTx: bytes(proof.encodeTx(tip.anchorTx, false)),
				vout: tip.inclusionProof.outputIndex,
				serial: String(1000 + 2 * assetInputs.size + offset),
				assets: []
			};
			i.assets.push({
				proof: bytes(proof.encodeProof(auth)),
				history: bytes(raw)
			});
			assetInputs.set(r.anchorOutPoint, i);
		}
		inputs.push(...assetInputs.values());
		if (
			wanted.some(
				(a) =>
					selected
						.filter((r) => r.assetId === hex(a.assetId))
						.reduce((n, r) => n + BigInt(r.amount), 0n) > a.amount
			)
		)
			outputs.push({
				role: 'asset-change',
				serial: String(4 + offset),
				sats: '1000',
				key: hex(tapgarden.keyFromRecord(changeAnchor).pubKey),
				script: hex(ownedScript(changeScript))
			});
		const amounts = deltas
			.filter((a) => BigInt(a.delta) < 0n)
			.map((a) => ({ id: a.id, amount: String(-BigInt(a.delta)) }));
		if (amounts.length)
			outputs.push({
				role: 'withdrawal',
				serial: String(6 + offset),
				sats: '1000',
				key: hex(tapgarden.keyFromRecord(withdrawalAnchor).pubKey),
				script: hex(ownedScript(withdrawalScript)),
				amounts
			});
		const proposal: SpliceProposal = {
			version: 1,
			channelId: ctx.channelId,
			attempt: hex(ctx.attempt),
			...(ctx.priorDigest && {
				priorDigest: hex(ctx.priorDigest),
				stateNumber: String(ctx.stateNumber)
			}),
			oldOutpoint: point(ctx.oldOutpoint),
			owner,
			jointKey: hex(ownedScript(joint).subarray(1)),
			relativeSatoshis,
			maximumFeeSats,
			deltas,
			inputs,
			outputs
		};
		checkCurrent(store, ctx);
		if (
			selected.length &&
			!(await wallet.stores.assets.reserveAssets?.(
				reservation,
				selected,
				Date.now()
			))
		)
			throw Error('Owned splice asset reservation changed');
		try {
			checkCurrent(store, ctx);
			const plain = inputs
				.filter((i) => !i.assets.length)
				.map((i) => {
					const tx = proof.decodeTx(unbytes(i.prevTx)),
						output = tx.txOut[i.vout];
					if (!output) throw Error('Unknown local Bitcoin prevout');
					return {
						hash: proof.txid(tx),
						index: i.vout,
						script: output.pkScript,
						value: output.value
					};
				});
			const bitcoinPsbt = plain.length
				? await wallet.anchor?.reserveSpliceBitcoin?.(reservation, plain)
				: undefined;
			const local = pack({
				bundleVersion: 2,
				proposal,
				peer: ctx.peer,
				selected,
				joint,
				changeScript,
				changeAnchor,
				withdrawalScript,
				withdrawalAnchor,
				bitcoinPsbt
			} satisfies LocalSplice);
			checkCurrent(store, ctx);
			retainSplice(store, reservation + 'local', local);
		} catch (error) {
			await wallet.anchor?.releaseFunding?.(reservation);
			if (selected.length)
				await wallet.stores.assets.releaseAssets?.(reservation);
			throw error;
		}
		return pack(proposal);
	});
}
