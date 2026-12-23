import { asset, keychain, lightning, proof, tapgarden } from '../../src';
import {
	acknowledge,
	fixture,
	pub,
	secret,
	sign
} from './dual_funding_fixtures';
import { fund, groupedFundingFixture } from './dual_grouped_funding_fixture';
import {
	counting,
	outpointKey,
	p2wpkh,
	signAll,
	type CountingVerification
} from './dual_conversion_fixture';
import type { Env } from './tapgarden_fixtures';

type Owner = 'initiator' | 'acceptor';
export type PlainKeys = { initiator?: Buffer; acceptor?: Buffer };
export type WithdrawalOutput = Extract<
	lightning.ChannelCloseOutput,
	{ role: 'withdrawal' }
>;

/** A channel's confirmed joint asset funding, as a host's store would hold it. */
export interface CloseParent {
	env: Env;
	base: lightning.DualFundingVerification;
	anchor: proof.MsgTx;
	outpoint: { hash: Buffer; index: number };
	root: Buffer;
	histories: proof.File[];
	groupKey?: Buffer;
	/** The issuances in the fixture's order. */
	ids: Buffer[];
	/** The joint asset keys' bytes, by the close's roles. */
	initiator: number;
	acceptor: number;
}

/** An output of the close: units by issuance, in the parent's order, under pub(key), or bitcoin. */
export type OutputSpec =
	| { owner: Owner; key: number; units: readonly bigint[] }
	| { owner: Owner; bitcoin: true };

export interface CloseFixture {
	env: Env;
	context: proof.VerifierContext;
	parent: CloseParent;
	request: lightning.ChannelCloseRequest;
	verification: CountingVerification;
	/** Unspent outpoints (`txid:index`) and their scripts, as the chain would answer. */
	coins: Map<string, Buffer>;
	ids: Buffer[];
	plainKeys: PlainKeys;
	consent(digest: Buffer): lightning.DualFundingConsent;
	witness(spend: lightning.DualFundingSpend): Promise<Buffer>;
}

const xonly = (byte: number): Buffer => pub(byte).subarray(1);

/** The joint output of a confirmed opening or splice, as a parent of a close. */
function parentOf(
	from: Pick<CloseParent, 'env' | 'base' | 'groupKey' | 'ids'>,
	receipts: readonly lightning.DualFundingReceipt[],
	index: number,
	root: Buffer,
	[initiator, acceptor]: [number, number]
): CloseParent {
	const joint = receipts.filter((r) => r.outputIndex === index);
	return {
		env: from.env,
		base: from.base,
		groupKey: from.groupKey,
		ids: from.ids,
		anchor: joint[0].proof.anchorTx,
		outpoint: proof.proofOutPoint(joint[0].proof),
		root,
		histories: joint.map((r) => r.provenance),
		initiator,
		acceptor
	};
}

/** GFX's opening with 8,000 sats at its joint output, whose default 850 are too few for a close. */
async function roomyOpening(): ReturnType<typeof groupedFundingFixture> {
	const gfx = await groupedFundingFixture(10_000n);
	return {
		...gfx,
		request: {
			...gfx.request,
			outputs: gfx.request.outputs.map((o) =>
				o.role === 'funding' ? { ...o, value: 8000n } : o
			)
		}
	};
}

/** Two issuances of one group: 410 of A and 250 of B. */
export async function groupedParent(): Promise<CloseParent> {
	const gfx = await roomyOpening();
	const { receipts, fundingRoot } = await fund(gfx);
	return parentOf(
		{
			env: gfx.env,
			base: gfx.verification,
			groupKey: gfx.group,
			ids: [gfx.idA, gfx.idB]
		},
		receipts,
		0,
		fundingRoot,
		[1, 2]
	);
}

/** One issuance with no group: FX's opening, 660 units. */
export async function ungroupedParent(): Promise<CloseParent> {
	const fx = await fixture();
	const plan = await lightning.prepareDualFunding(fx.request, fx.verification);
	const consents = acknowledge(plan.layoutDigest);
	const witnesses = await Promise.all(
		lightning.authorizeDualFunding(plan, consents).map(async (s) => {
			const i = s.owner === 'initiator' ? 0 : 1;
			return {
				...s,
				signature: await fx.owners[i].signVirtualTx({
					key: fx.keys[i],
					sigHash: s.sigHash
				})
			};
		})
	);
	const done = lightning.completeDualFunding(plan, consents, witnesses);
	await fx.env.wallet.broadcast(done.transaction);
	return parentOf(
		{
			env: fx.env,
			base: fx.verification,
			ids: [fx.request.balances[0].assetId]
		},
		done.prove(await fx.env.chain.waitForConfirmation(done.transaction)),
		1,
		done.fundingRoot,
		[1, 2]
	);
}

/**
 * GFX's opening, then an adopted splice the opening's acceptor started, so the
 * splice's roles are the close's swapped: the splice's initiator key pub(3) is
 * the close's acceptor's. Every unit is free, which ST's splices are not.
 */
export async function swappedSpliceParent(): Promise<CloseParent> {
	const gfx = await roomyOpening();
	const { receipts, fundingRoot } = await fund(gfx);
	const joint = receipts.filter((r) => r.outputIndex === 0);
	const anchor = joint[0].proof.anchorTx;
	const outpoint = proof.proofOutPoint(joint[0].proof);
	const balances = [
		{ assetId: gfx.idA, initiator: 0n, acceptor: 410n },
		{ assetId: gfx.idB, initiator: 250n, acceptor: 0n }
	];
	const plan = await lightning.prepareDualFunding(
		{
			...gfx.request,
			attemptId: secret(51),
			termsDigest: secret(52),
			initiatorKey: xonly(3),
			acceptorKey: xonly(4),
			balances,
			splice: {
				oldOutpoint: outpoint,
				oldFundingRoot: fundingRoot,
				initiatorKey: xonly(2),
				acceptorKey: xonly(1),
				histories: joint.map((r) => r.provenance),
				balances: balances.map((b) => ({
					...b,
					encumbered: 0n,
					initiatorDelta: 0n,
					acceptorDelta: 0n
				}))
			},
			inputs: [
				{
					owner: 'initiator',
					serialId: 0n,
					prevTx: anchor,
					outputIndex: outpoint.index,
					sequence: 0xfffffffd
				}
			],
			outputs: [
				{ role: 'funding', serialId: 2n, internalKey: pub(15), value: 7000n }
			]
		},
		{
			...gfx.verification,
			isAnchorUnspent: async (op, script) =>
				op.hash.equals(outpoint.hash) &&
				anchor.txOut[op.index].pkScript.equals(script)
		}
	);
	const consents = {
		initiator: sign(plan.layoutDigest, 3),
		acceptor: sign(plan.layoutDigest, 4)
	};
	const done = lightning.completeDualFunding(
		plan,
		consents,
		lightning.authorizeDualFunding(plan, consents).map((s) => ({
			...s,
			signature: sign(s.sigHash, s.owner === 'initiator' ? 2 : 1)
		}))
	);
	await gfx.env.wallet.broadcast(done.transaction);
	return parentOf(
		{
			env: gfx.env,
			base: gfx.verification,
			groupKey: gfx.group,
			ids: [gfx.idA, gfx.idB]
		},
		done.prove(await gfx.env.chain.waitForConfirmation(done.transaction)),
		0,
		done.fundingRoot,
		[4, 3]
	);
}

/** Three issuances of one group: GFX's two, and 90 units of C from the initiator. */
export async function threeIssuanceParent(): Promise<CloseParent> {
	const gfx = await roomyOpening();
	const { env } = gfx;
	await env.minter.queue({
		name: 'third issuance',
		type: asset.AssetType.Normal,
		amount: 90n,
		groupKey: gfx.group
	});
	const batch = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(batch.batchId);
	const coin = (await env.minter.listAssets()).find(
		(c) => c.name === 'third issuance'
	)!;
	const idC = Buffer.from(coin.assetId, 'hex');
	const provenance = proof.decodeFile(
		await env.minter.exportProof(idC, Buffer.from(coin.scriptKey, 'hex'))
	);
	const mint = proof.fileLastProof(provenance);
	const key = tapgarden.keyFromRecord(coin.scriptKeyDescriptor!);
	const ownership = await lightning.signFundingOwnershipProof(mint, {
		chainParamsHrp: 'taprt',
		signer: env.keys,
		scriptKeyDerivation: {
			rawKey: keychain.toPsbtKeyDescriptor(key),
			tweak: Buffer.alloc(0)
		}
	});
	const plan = await lightning.prepareDualFunding(
		{
			...gfx.request,
			balances: [
				...gfx.request.balances,
				{ assetId: idC, initiator: 90n, acceptor: 0n }
			],
			inputs: [
				...gfx.request.inputs,
				{
					owner: 'initiator',
					serialId: 6n,
					prevTx: mint.anchorTx,
					outputIndex: mint.inclusionProof.outputIndex,
					sequence: 0xfffffffd,
					assets: [{ ownership, provenance }]
				}
			]
		},
		{ ...gfx.verification, isAnchorUnspent: async () => true }
	);
	const consents = acknowledge(plan.layoutDigest);
	const signers = [
		{ id: gfx.idA, ring: gfx.owners[0], key: gfx.keys[0] },
		{ id: gfx.idB, ring: gfx.owners[1], key: gfx.keys[1] },
		{ id: idC, ring: env.keys, key }
	];
	const witnesses = await Promise.all(
		lightning.authorizeDualFunding(plan, consents).map(async (s) => {
			const own = signers.find((x) => x.id.equals(s.assetId))!;
			return {
				...s,
				signature: await own.ring.signVirtualTx({
					key: own.key,
					sigHash: s.sigHash
				})
			};
		})
	);
	const done = lightning.completeDualFunding(plan, consents, witnesses);
	await env.wallet.broadcast(done.transaction);
	return parentOf(
		{
			env,
			base: gfx.verification,
			groupKey: gfx.group,
			ids: [gfx.idA, gfx.idB, idC]
		},
		done.prove(await env.chain.waitForConfirmation(done.transaction)),
		0,
		done.fundingRoot,
		[1, 2]
	);
}

/** One withdrawal of 330 sats and one bitcoin output of 3,000 for each side, a bitcoin output first. */
export const K1_SPLIT: readonly (readonly [bigint, bigint])[] = [
	[200n, 210n],
	[100n, 150n]
];
export const K1_OUTPUTS: readonly OutputSpec[] = [
	{ owner: 'acceptor', bitcoin: true },
	{ owner: 'initiator', key: 18, units: [200n, 100n] },
	{ owner: 'initiator', bitcoin: true },
	{ owner: 'acceptor', key: 17, units: [210n, 150n] }
];

/**
 * A close of a parent, by default GFX's: `split` holds each issuance's units
 * by holder (no proof shows it, so the fixture sets it), `outputs` are in
 * transaction order, and `scripts` replaces a side's P2WPKH. The defaults are
 * K1's.
 */
export async function close(
	opts: {
		parent?: CloseParent;
		split?: readonly (readonly [bigint, bigint])[];
		outputs?: readonly OutputSpec[];
		scripts?: { initiator?: Buffer; acceptor?: Buffer };
		plainKeys?: PlainKeys;
	} = {}
): Promise<CloseFixture> {
	const parent = opts.parent ?? (await groupedParent());
	const { ids, outpoint } = parent;
	const scripts = {
		initiator: p2wpkh(53),
		acceptor: p2wpkh(54),
		...opts.scripts
	};
	const coins = new Map<string, Buffer>([
		[outpointKey(outpoint), parent.anchor.txOut[outpoint.index].pkScript]
	]);
	return {
		env: parent.env,
		context: parent.base.context,
		parent,
		request: {
			attemptId: secret(81),
			termsDigest: secret(82),
			initiatorKey: xonly(50),
			acceptorKey: xonly(51),
			...(parent.groupKey ? { groupKey: parent.groupKey } : {}),
			parent: {
				outpoint,
				root: parent.root,
				initiatorKey: xonly(parent.initiator),
				acceptorKey: xonly(parent.acceptor),
				histories: parent.histories,
				units: (opts.split ?? K1_SPLIT).map(([initiator, acceptor], n) => ({
					assetId: ids[n],
					initiator,
					acceptor
				}))
			},
			outputs: (opts.outputs ?? K1_OUTPUTS).map(
				(o, n): lightning.ChannelCloseOutput =>
					'bitcoin' in o
						? {
								role: 'bitcoin',
								owner: o.owner,
								value: 3000n,
								script: scripts[o.owner]
							}
						: {
								role: 'withdrawal',
								owner: o.owner,
								value: 330n,
								internalKey: pub(30 + n),
								scriptKey: pub(o.key),
								amounts: o.units.flatMap((amount, i) =>
									amount ? [{ assetId: ids[i], amount }] : []
								)
							}
			)
		},
		verification: counting(parent.base, coins),
		coins,
		ids,
		plainKeys: opts.plainKeys ?? {},
		consent: (digest) => ({
			initiator: sign(digest, 50),
			acceptor: sign(digest, 51)
		}),
		witness: async (spend) =>
			sign(
				spend.sigHash,
				spend.owner === 'initiator' ? parent.initiator : parent.acceptor
			)
	};
}

export interface Closed {
	plan: lightning.DualFundingPlan;
	spends: lightning.DualFundingSpend[];
	witnesses: (lightning.DualFundingSpend & { signature: Buffer })[];
	completed: lightning.CompletedChannelClose;
}

/** One peer's prepare, authorize and complete. */
export async function runClose(
	fx: CloseFixture,
	request: lightning.ChannelCloseRequest = fx.request
): Promise<Closed> {
	const plan = await lightning.prepareChannelClose(request, fx.verification);
	const consent = fx.consent(plan.layoutDigest);
	const spends = lightning.authorizeDualFunding(plan, consent);
	const witnesses = await signAll(fx, spends);
	const completed = lightning.completeChannelClose(
		plan,
		consent,
		witnesses,
		fx.plainKeys
	);
	return { plan, spends, witnesses, completed };
}

const copy = (b: Buffer): Buffer => Buffer.from(b);

/**
 * The other peer's request: the same close from bytes, its rows, histories and
 * amounts reversed and its outputs in the same order.
 */
export function mirrorClose(
	r: lightning.ChannelCloseRequest
): lightning.ChannelCloseRequest {
	const { parent } = r;
	return {
		attemptId: copy(r.attemptId),
		termsDigest: copy(r.termsDigest),
		initiatorKey: copy(r.initiatorKey),
		acceptorKey: copy(r.acceptorKey),
		...(r.groupKey ? { groupKey: copy(r.groupKey) } : {}),
		parent: {
			outpoint: {
				hash: copy(parent.outpoint.hash),
				index: parent.outpoint.index
			},
			root: copy(parent.root),
			initiatorKey: copy(parent.initiatorKey),
			acceptorKey: copy(parent.acceptorKey),
			histories: [...parent.histories]
				.reverse()
				.map((f) => proof.decodeFile(proof.encodeFile(f))),
			units: [...parent.units]
				.reverse()
				.map((u) => ({ ...u, assetId: copy(u.assetId) }))
		},
		outputs: r.outputs.map((o) =>
			o.role === 'bitcoin'
				? { ...o, script: copy(o.script) }
				: {
						...o,
						internalKey: copy(o.internalKey),
						scriptKey: copy(o.scriptKey),
						amounts: [...o.amounts]
							.reverse()
							.map((a) => ({ ...a, assetId: copy(a.assetId) }))
					}
		)
	};
}

/** Both peers' closes: the fixture's request, then its mirror. */
export async function closePeers(fx: CloseFixture): Promise<Closed[]> {
	return [await runClose(fx), await runClose(fx, mirrorClose(fx.request))];
}
