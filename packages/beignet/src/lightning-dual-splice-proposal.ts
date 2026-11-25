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
	stored,
	unbytes,
	unhex,
	unpack,
	type LocalPlan,
	type Proposal,
	type Side
} from './lightning-dual-funding-data';
import type { AssetLightningWallet } from './lightning-service';
import { loadWalletUpdateReceipt } from './lightning-dual-update';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';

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
export function checkCurrent(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext
): Side {
	if (spliceEvidence(store, spliceKey(ctx.attempt) + 'abandoned') !== undefined)
		throw Error('This splice attempt was abandoned');
	const head = spliceEvidence(store, 'active/' + ctx.channelId)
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
	const pointer = stored<string>(store, 'channel/' + ctx.channelId);
	const local =
		pointer && stored<LocalPlan>(store, 'local/' + hex(unbytes(pointer)));
	if (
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
		(ctx.stateNumber === 0n ? ctx.priorDigest !== undefined : !ctx.priorDigest)
	)
		throw Error('Splice parent differs from the current original device state');
	if (ctx.priorDigest) loadSecuredSpliceInventory(store, ctx);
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
export function loadSecuredSpliceInventory(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext
) {
	if (!ctx.priorDigest || ctx.stateNumber < 1n)
		throw Error('Missing irrevocable asset update');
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
