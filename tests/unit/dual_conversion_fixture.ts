import assert from 'node:assert/strict';
import {
	asset,
	keychain,
	lightning,
	proof,
	tapchannel,
	tappsbt,
	tapsend
} from '../../src';
import {
	acknowledge,
	fixture,
	pub,
	secret,
	sign
} from './dual_funding_fixtures';
import { fund, groupedFundingFixture } from './dual_grouped_funding_fixture';
import { newEnv, type Env, type TestKeys } from './tapgarden_fixtures';
import { keyFromRecord, type KeyDescriptor } from '../../src/tapgarden';

type Owner = 'initiator' | 'acceptor';
type Witness = lightning.DualFundingSpend & { signature: Buffer };

/** isAnchorUnspent counts its calls, so a test can tell a refusal made before any chain lookup. */
export interface CountingVerification
	extends lightning.DualFundingVerification {
	calls: number;
}

export interface ConversionFixture {
	env: Env;
	context: proof.VerifierContext;
	request: lightning.ConversionRequest;
	verification: CountingVerification;
	/** Unspent outpoints (`txid:index`) and their scripts, as the chain would answer. */
	coins: Map<string, Buffer>;
	/** The issuances in the fixture's order: FX's one, or GFX's A then B. */
	ids: Buffer[];
	consent(digest: Buffer): lightning.DualFundingConsent;
	witness(spend: lightning.DualFundingSpend): Promise<Buffer>;
}

export const outpointKey = (op: { hash: Buffer; index: number }): string =>
	op.hash.toString('hex') + ':' + op.index;
export const p2tr = (key: Buffer, root: Buffer = Buffer.alloc(0)): Buffer =>
	Buffer.concat([
		Buffer.from([0x51, 32]),
		proof.taprootOutputKey(key, root).subarray(1)
	]);
export const p2wpkh = (byte: number): Buffer =>
	Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, byte)]);

/** A transaction paying `script`, as a wallet coin or a parent funding output. */
export const coinTx = (
	script: Buffer,
	value: bigint,
	tag: number
): proof.MsgTx => ({
	version: 2,
	lockTime: 0,
	txIn: [
		{
			prevOut: { hash: Buffer.alloc(32, tag), index: 0 },
			sequence: 0xffffffff,
			signatureScript: Buffer.alloc(0),
			witness: []
		}
	],
	txOut: [{ value, pkScript: script }]
});

/** A plain parent funding paying BIP 86 of pub(keyByte), spent by outpoint. */
export function plainParent(
	value: bigint,
	keyByte: number
): { tx: proof.MsgTx; parent: lightning.PlainConversionParent } {
	const tx = coinTx(p2tr(pub(keyByte)), value, keyByte);
	return {
		tx,
		parent: {
			serialId: 0n,
			outpoint: { hash: proof.txid(tx), index: 0 },
			sequence: 0xfffffffd,
			internalKey: pub(keyByte),
			valueSats: value
		}
	};
}

/**
 * The other side's wallet coin (P2WPKH, 5,000 sats) and its bitcoin output of
 * 4,000: P2WPKH, or with `bip86` a BIP 86 output of pub(51).
 */
function walletPair(
	side: Owner,
	coins: Map<string, Buffer>,
	bip86 = false
): [lightning.DualFundingInput, lightning.DualFundingOutput] {
	const odd = side === 'acceptor' ? 1n : 0n;
	const tx = coinTx(p2wpkh(52), 5000n, 52);
	coins.set(outpointKey({ hash: proof.txid(tx), index: 0 }), p2wpkh(52));
	return [
		{
			owner: side,
			serialId: 10n + odd,
			prevTx: tx,
			outputIndex: 0,
			sequence: 0xfffffffd
		},
		{
			role: 'bitcoin',
			owner: side,
			serialId: 12n + odd,
			value: 4000n,
			...(bip86
				? { script: p2tr(pub(51)), bip86InternalKey: pub(51) }
				: { script: p2wpkh(53) })
		}
	];
}

export function counting(
	base: lightning.DualFundingVerification,
	coins: Map<string, Buffer>
): CountingVerification {
	const v: CountingVerification = {
		...base,
		calls: 0,
		isAnchorUnspent: async (op, script) => {
			v.calls++;
			return coins.get(outpointKey(op))?.equals(script) === true;
		}
	};
	return v;
}

function signer(
	rings: Map<string, { ring: TestKeys; key: KeyDescriptor }>
): (spend: lightning.DualFundingSpend) => Promise<Buffer> {
	return async (spend) => {
		const coin = rings.get(outpointKey(spend.outpoint));
		assert(coin, 'no key ring for ' + outpointKey(spend.outpoint));
		return coin.ring.signVirtualTx({ key: coin.key, sigHash: spend.sigHash });
	};
}

/**
 * GFX's two coins moved into one anchor under one new key of the opener's
 * ring (A's 1,000 units and B's 600), so one seller input holds both
 * issuances of the group.
 */
async function oneCoin(
	gfx: Awaited<ReturnType<typeof groupedFundingFixture>>
): Promise<{
	input: lightning.DualFundingInput;
	ring: TestKeys;
	key: KeyDescriptor;
}> {
	const { env } = gfx;
	const key = await env.keys.deriveNextKey(212);
	const anchor = await env.keys.deriveNextKey(212);
	const derivation = (k: KeyDescriptor): tappsbt.TweakedScriptKey => ({
		rawKey: keychain.toPsbtKeyDescriptor(k),
		tweak: Buffer.alloc(0)
	});
	const packets = gfx.request.inputs.map((i, n) => {
		const tip = proof.fileLastProof(i.assets![0].provenance);
		const [p] = tapsend.distributeCoins(
			[tip],
			[
				{
					type: tapsend.AllocationType.ToLocal,
					amount: tip.asset.amount,
					outputIndex: 0,
					internalKey: anchor.pubKey,
					assetVersion: 1,
					genScriptKey: tapsend.staticScriptKeyGen({
						pubKey: proof.taprootOutputKey(key.pubKey, Buffer.alloc(0)),
						tweakedScriptKey: derivation(key)
					})
				}
			],
			'taprt',
			true,
			tappsbt.VPacketVersion.V1
		);
		tappsbt.setInputAsset(p, 0, tip.asset, derivation(gfx.keys[n]));
		tapsend.prepareOutputAssets(p);
		return p;
	});
	for (const [n, p] of packets.entries())
		await tapsend.signVirtualTransaction(p, gfx.owners[n]);
	const commitments = tapsend.createOutputCommitments(packets, {
		noSTXOProofs: false,
		spenderLeaves: true
	});
	const template = tapsend.prepareAnchoringTemplate(packets);
	template.tx.txOut[0].value = 1500n;
	for (const p of packets)
		tapsend.updateTaprootOutputKeys(template, p, commitments);
	await env.wallet.broadcast(template.tx);
	const block = await env.chain.waitForConfirmation(template.tx);
	const assets = await Promise.all(
		packets.map(async (p, n) => {
			const suffix = tapsend.createProofSuffix({
				finalTx: template.tx,
				template,
				block,
				vPkt: p,
				outputCommitments: commitments,
				outIndex: 0,
				allPackets: packets,
				noSTXOProofs: false
			});
			const provenance = proof.decodeFile(
				proof.encodeFile(gfx.request.inputs[n].assets![0].provenance)
			);
			proof.appendProof(provenance, suffix);
			const ownership = await lightning.signFundingOwnershipProof(suffix, {
				chainParamsHrp: 'taprt',
				signer: env.keys,
				scriptKeyDerivation: derivation(key)
			});
			return { ownership, provenance };
		})
	);
	return {
		input: {
			owner: 'initiator',
			serialId: 0n,
			prevTx: template.tx,
			outputIndex: 0,
			sequence: 0xfffffffd,
			assets
		},
		ring: env.keys,
		key
	};
}

/**
 * To an asset over FX's mint (one issuance: the initiator's 600-unit coin, the
 * acceptor's 400) or GFX's two issuances of one group (A's 1000-unit coin and
 * B's 600, both labelled the seller's). `units` are the rows by splice role, in
 * the fixture's issuance order. The seller's change output is there exactly
 * when some issuance has change.
 */
export async function toAsset(opts: {
	seller: Owner;
	units: readonly (readonly [bigint, bigint])[];
	grouped?: boolean;
	/** With `grouped`: one seller coin holds both issuances. */
	oneCoin?: boolean;
	/** The buyer also pays from a wallet coin and takes bitcoin change. */
	wallet?: boolean;
}): Promise<ConversionFixture> {
	const { seller } = opts;
	const { tx: parentTx, parent } = plainParent(100000n, 20);
	const coins = new Map<string, Buffer>([
		[outpointKey(parent.outpoint), parentTx.txOut[0].pkScript]
	]);
	const rings = new Map<string, { ring: TestKeys; key: KeyDescriptor }>();
	const serials = seller === 'initiator' ? [2n, 6n] : [1n, 3n];
	let env: Env, context: proof.VerifierContext, groupKey: Buffer | undefined;
	let base: lightning.DualFundingVerification;
	let ids: Buffer[];
	let held: lightning.DualFundingInput[];
	if (opts.grouped) {
		const gfx = await groupedFundingFixture();
		({ env, context } = gfx);
		groupKey = gfx.group;
		base = gfx.verification;
		ids = [gfx.idA, gfx.idB];
		if (opts.oneCoin) {
			const { input, ring, key } = await oneCoin(gfx);
			rings.set(outpointKey({ hash: proof.txid(input.prevTx), index: 0 }), {
				ring,
				key
			});
			held = [{ ...input, owner: seller, serialId: serials[0] }];
		} else
			held = gfx.request.inputs.map((i, n) => {
				const op = { hash: proof.txid(i.prevTx), index: i.outputIndex };
				rings.set(outpointKey(op), { ring: gfx.owners[n], key: gfx.keys[n] });
				return { ...i, owner: seller, serialId: serials[n] };
			});
	} else {
		const fx = await fixture();
		env = fx.env;
		context = fx.verification.context;
		base = fx.verification;
		ids = [fx.request.balances[0].assetId];
		const n = seller === 'initiator' ? 0 : 1;
		const coin = fx.request.inputs[n];
		rings.set(
			outpointKey({ hash: proof.txid(coin.prevTx), index: coin.outputIndex }),
			{ ring: fx.owners[n], key: fx.keys[n] }
		);
		held = [{ ...coin, serialId: serials[0] }];
	}
	for (const i of held)
		coins.set(
			outpointKey({ hash: proof.txid(i.prevTx), index: i.outputIndex }),
			i.prevTx.txOut[i.outputIndex].pkScript
		);
	const units = opts.units.map(([initiator, acceptor], n) => ({
		assetId: ids[n],
		initiator,
		acceptor
	}));
	const change = units.some((u) => {
		const coin = held
			.flatMap((i) => i.assets ?? [])
			.filter((a) => asset.assetId(a.ownership.asset).equals(u.assetId))
			.reduce((n, a) => n + a.ownership.asset.amount, 0n);
		return coin > u.initiator + u.acceptor;
	});
	// FX's coins sit on 65,000-sat anchors, GFX's on 1,000 or less.
	const outputs: lightning.DualFundingOutput[] = [
		{
			role: 'funding',
			serialId: 4n,
			internalKey: pub(6),
			value: opts.grouped ? 100000n : 150000n
		}
	];
	if (change)
		outputs.push({
			role: 'asset-change',
			owner: seller,
			serialId: seller === 'initiator' ? 8n : 5n,
			value: opts.grouped ? 500n : 9000n,
			internalKey: pub(7),
			scriptKey: pub(8)
		});
	const request: lightning.ConversionRequest = {
		direction: 'to-asset',
		seller,
		attemptId: secret(71),
		termsDigest: secret(72),
		initiatorKey: pub(1).subarray(1),
		acceptorKey: pub(2).subarray(1),
		...(groupKey ? { groupKey } : {}),
		lockTime: 0,
		parent,
		units,
		inputs: held,
		outputs
	};
	if (opts.wallet) {
		const [input, output] = walletPair(
			seller === 'initiator' ? 'acceptor' : 'initiator',
			coins
		);
		request.inputs = [...held, input];
		request.outputs = [...outputs, output];
	}
	return {
		env,
		context,
		request,
		verification: counting(base, coins),
		coins,
		ids,
		consent: acknowledge,
		witness: signer(rings)
	};
}

/**
 * To an asset from three seller coins of one issuance (a fresh mint of 1,000
 * split 500, 300 and 200 at anchor outputs 0, 1 and 2, serials 2, 6 and 10):
 * one packet with three inputs, so each proof carries two additional input
 * files, in the packet's input order. The initiator sells 800 and 150; 50
 * return as change.
 */
export async function threeCoins(): Promise<ConversionFixture> {
	const env = newEnv({ activationHeight: 1 });
	await env.minter.queue({
		name: 'three coins',
		type: asset.AssetType.Normal,
		amount: 1000n
	});
	const batch = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(batch.batchId);
	const [record] = await env.minter.listAssets();
	const history = proof.decodeFile(
		await env.minter.exportProof(
			Buffer.from(record.assetId, 'hex'),
			Buffer.from(record.scriptKey, 'hex')
		)
	);
	const genesis = proof.fileLastProof(history);
	const keys: KeyDescriptor[] = [];
	const anchors: KeyDescriptor[] = [];
	for (let i = 0; i < 3; i++) keys.push(await env.keys.deriveNextKey(212));
	for (let i = 0; i < 3; i++) anchors.push(await env.keys.deriveNextKey(212));
	const derivation = (k: KeyDescriptor): tappsbt.TweakedScriptKey => ({
		rawKey: keychain.toPsbtKeyDescriptor(k),
		tweak: Buffer.alloc(0)
	});
	const [packet] = tapsend.distributeCoins(
		[genesis],
		[500n, 300n, 200n].map((amount, i) => ({
			type: tapsend.AllocationType.ToLocal,
			amount,
			outputIndex: i,
			internalKey: anchors[i].pubKey,
			assetVersion: 1,
			genScriptKey: tapsend.staticScriptKeyGen({
				pubKey: proof.taprootOutputKey(keys[i].pubKey, Buffer.alloc(0)),
				tweakedScriptKey: derivation(keys[i])
			})
		})),
		'taprt',
		true,
		tappsbt.VPacketVersion.V1
	);
	tappsbt.setInputAsset(packet, 0, genesis.asset, {
		rawKey: keychain.toPsbtKeyDescriptor(
			keyFromRecord(record.scriptKeyDescriptor!)
		),
		tweak: Buffer.alloc(0)
	});
	tapsend.prepareOutputAssets(packet);
	await tapsend.signVirtualTransaction(packet, env.keys);
	const commitments = tapsend.createOutputCommitments([packet], {
		noSTXOProofs: false,
		spenderLeaves: true
	});
	const template = tapsend.prepareAnchoringTemplate([packet]);
	for (const out of template.tx.txOut) out.value = 65000n;
	tapsend.updateTaprootOutputKeys(template, packet, commitments);
	await env.wallet.broadcast(template.tx);
	const block = await env.chain.waitForConfirmation(template.tx);
	const context: proof.VerifierContext = {
		activationHeight: 1,
		chainLookup: env.chain,
		headerVerifier: env.chain.verifyHeader.bind(env.chain),
		groupVerifier: async () => {
			throw Error('Expected an ungrouped mint');
		}
	};
	const { tx: parentTx, parent } = plainParent(100000n, 20);
	const coins = new Map<string, Buffer>([
		[outpointKey(parent.outpoint), parentTx.txOut[0].pkScript]
	]);
	const rings = new Map<string, { ring: TestKeys; key: KeyDescriptor }>();
	const inputs: lightning.DualFundingInput[] = [];
	for (let i = 0; i < 3; i++) {
		const suffix = tapsend.createProofSuffix({
			finalTx: template.tx,
			template,
			block,
			vPkt: packet,
			outputCommitments: commitments,
			outIndex: i,
			noSTXOProofs: false
		});
		const provenance = proof.decodeFile(proof.encodeFile(history));
		proof.appendProof(provenance, suffix);
		const ownership = await lightning.signFundingOwnershipProof(suffix, {
			chainParamsHrp: 'taprt',
			signer: env.keys,
			scriptKeyDerivation: derivation(keys[i])
		});
		const op = { hash: proof.txid(template.tx), index: i };
		coins.set(outpointKey(op), template.tx.txOut[i].pkScript);
		rings.set(outpointKey(op), { ring: env.keys, key: keys[i] });
		inputs.push({
			owner: 'initiator',
			serialId: BigInt(2 + 4 * i),
			prevTx: template.tx,
			outputIndex: i,
			sequence: 0xfffffffd,
			assets: [{ ownership, provenance }]
		});
	}
	const id = asset.assetId(genesis.asset);
	return {
		env,
		context,
		request: {
			direction: 'to-asset',
			seller: 'initiator',
			attemptId: secret(71),
			termsDigest: secret(72),
			initiatorKey: pub(1).subarray(1),
			acceptorKey: pub(2).subarray(1),
			lockTime: 0,
			parent,
			units: [{ assetId: id, initiator: 800n, acceptor: 150n }],
			inputs,
			outputs: [
				{ role: 'funding', serialId: 4n, internalKey: pub(6), value: 150000n },
				{
					role: 'asset-change',
					owner: 'initiator',
					serialId: 8n,
					value: 9000n,
					internalKey: pub(7),
					scriptKey: pub(8)
				}
			]
		},
		verification: counting(
			{
				context,
				fetchProvenance: async () => {
					throw Error('History must be supplied by the contributing wallet');
				},
				isAnchorUnspent: async () => false
			},
			coins
		),
		coins,
		ids: [id],
		consent: acknowledge,
		witness: signer(rings)
	};
}

/** A withdrawal by its issuances' amounts (GFX's A and B) and its script key's byte. */
export interface WithdrawalSpec {
	A?: bigint;
	B?: bigint;
	key: number;
}

/**
 * To bitcoin over GFX's confirmed grouped opening (410 of A and 250 of B at
 * its joint output, keys pub(1) and pub(2)). The split by holder is not
 * provable, so the fixture sets it: by default A is the initiator's and B the
 * acceptor's. Every withdrawal is the buyer's, in serial order.
 */
export async function toBitcoin(opts: {
	buyer: Owner;
	split?: readonly (readonly [bigint, bigint])[];
	withdrawals?: readonly WithdrawalSpec[];
	/** The seller also pays from a wallet coin and takes a BIP 86 output. */
	wallet?: boolean;
}): Promise<ConversionFixture & { anchor: proof.MsgTx }> {
	const { buyer } = opts;
	const gfx = await groupedFundingFixture();
	const { receipts, fundingRoot } = await fund(gfx);
	const joint = receipts.filter((r) => r.outputIndex === 0);
	const anchor = joint[0].proof.anchorTx;
	const outpoint = proof.proofOutPoint(joint[0].proof);
	const ids = [gfx.idA, gfx.idB];
	const split = opts.split ?? [
		[410n, 0n],
		[0n, 250n]
	];
	const specs = opts.withdrawals ?? [{ A: 410n, B: 250n, key: 17 }];
	const outputs: lightning.DualFundingOutput[] = [
		{ role: 'funding', serialId: 2n, internalKey: pub(15), value: 180n },
		...specs.map((w, n): lightning.DualFundingOutput => ({
			role: 'withdrawal',
			owner: buyer,
			serialId: BigInt(2 * n + (buyer === 'initiator' ? 4 : 3)),
			value: 330n,
			internalKey: pub(30 + n),
			scriptKey: pub(w.key),
			amounts: [
				...(w.A ? [{ assetId: gfx.idA, amount: w.A }] : []),
				...(w.B ? [{ assetId: gfx.idB, amount: w.B }] : [])
			]
		}))
	];
	const coins = new Map<string, Buffer>([
		[outpointKey(outpoint), anchor.txOut[outpoint.index].pkScript]
	]);
	const request: lightning.ConversionRequest = {
		direction: 'to-bitcoin',
		buyer,
		attemptId: secret(61),
		termsDigest: secret(62),
		initiatorKey: pub(3).subarray(1),
		acceptorKey: pub(4).subarray(1),
		groupKey: gfx.group,
		lockTime: 0,
		parent: {
			serialId: 0n,
			outpoint,
			sequence: 0xfffffffd,
			root: fundingRoot,
			initiatorKey: gfx.request.initiatorKey,
			acceptorKey: gfx.request.acceptorKey,
			histories: joint.map((r) => r.provenance),
			units: split.map(([initiator, acceptor], n) => ({
				assetId: ids[n],
				initiator,
				acceptor
			}))
		},
		inputs: [],
		outputs
	};
	if (opts.wallet) {
		const [input, output] = walletPair(
			buyer === 'initiator' ? 'acceptor' : 'initiator',
			coins,
			true
		);
		request.inputs = [input];
		request.outputs = [...outputs, output];
	}
	return {
		env: gfx.env,
		context: gfx.context,
		request,
		verification: counting(gfx.verification, coins),
		coins,
		ids,
		anchor,
		consent: (digest) => ({
			initiator: sign(digest, 3),
			acceptor: sign(digest, 4)
		}),
		// The parent's joint shares: pub(1) is the initiator's key, pub(2) the acceptor's.
		witness: async (spend) =>
			sign(spend.sigHash, spend.owner === 'initiator' ? 1 : 2)
	};
}

/** Every witness the plan's spends ask for, from the fixture's keys. */
export const signAll = (
	fx: Pick<ConversionFixture, 'witness'>,
	spends: readonly lightning.DualFundingSpend[]
): Promise<Witness[]> =>
	Promise.all(
		spends.map(async (s) => ({ ...s, signature: await fx.witness(s) }))
	);

/** One peer's prepare, authorize and complete. */
export async function convert(
	fx: ConversionFixture,
	request: lightning.ConversionRequest = fx.request
): Promise<{
	plan: lightning.DualFundingPlan;
	spends: lightning.DualFundingSpend[];
	witnesses: Witness[];
	completed: lightning.CompletedConversion;
}> {
	const plan = await lightning.prepareConversionFunding(
		request,
		fx.verification
	);
	const consent = fx.consent(plan.layoutDigest);
	const spends = lightning.authorizeDualFunding(plan, consent);
	const witnesses = await signAll(fx, spends);
	const completed = lightning.completeConversionFunding(
		plan,
		consent,
		witnesses
	);
	return { plan, spends, witnesses, completed };
}

const copy = (b: Buffer): Buffer => Buffer.from(b);
const copyTx = (tx: proof.MsgTx): proof.MsgTx =>
	proof.decodeTx(proof.encodeTx(tx, false));
const copyFile = (f: proof.File): proof.File =>
	proof.decodeFile(proof.encodeFile(f));
const copyUnits = (
	rows: readonly lightning.ConversionUnits[]
): lightning.ConversionUnits[] =>
	[...rows].reverse().map((u) => ({
		assetId: copy(u.assetId),
		initiator: u.initiator,
		acceptor: u.acceptor
	}));

/**
 * The other peer's request: the same trade from bytes (every proof, file and
 * transaction encoded and decoded) with every list the snapshot sorts reversed.
 */
export function mirror(
	r: lightning.ConversionRequest
): lightning.ConversionRequest {
	const inputs = r.inputs
		.map((i) => ({
			...i,
			prevTx: copyTx(i.prevTx),
			bip86InternalKey: i.bip86InternalKey && copy(i.bip86InternalKey),
			assets:
				i.assets &&
				[...i.assets].reverse().map((a) => ({
					ownership: proof.decodeProof(proof.encodeProof(a.ownership)),
					provenance: copyFile(a.provenance)
				}))
		}))
		.reverse();
	const outputs = r.outputs
		.map((o): lightning.DualFundingOutput => {
			switch (o.role) {
				case 'funding':
					return { ...o, internalKey: copy(o.internalKey) };
				case 'bitcoin':
					return {
						...o,
						script: copy(o.script),
						bip86InternalKey: o.bip86InternalKey && copy(o.bip86InternalKey)
					};
				case 'asset-change':
					return {
						...o,
						internalKey: copy(o.internalKey),
						scriptKey: copy(o.scriptKey)
					};
				case 'withdrawal':
					return {
						...o,
						internalKey: copy(o.internalKey),
						scriptKey: copy(o.scriptKey),
						amounts: [...o.amounts]
							.reverse()
							.map((a) => ({ assetId: copy(a.assetId), amount: a.amount }))
					};
			}
		})
		.reverse();
	const shared = {
		serialId: r.parent.serialId,
		outpoint: {
			hash: copy(r.parent.outpoint.hash),
			index: r.parent.outpoint.index
		},
		sequence: r.parent.sequence
	};
	const base = {
		attemptId: copy(r.attemptId),
		termsDigest: copy(r.termsDigest),
		initiatorKey: copy(r.initiatorKey),
		acceptorKey: copy(r.acceptorKey),
		...(r.groupKey ? { groupKey: copy(r.groupKey) } : {}),
		lockTime: r.lockTime,
		inputs,
		outputs
	};
	if (r.direction === 'to-asset')
		return {
			...base,
			direction: 'to-asset',
			seller: r.seller,
			parent: {
				...shared,
				internalKey: copy(r.parent.internalKey),
				valueSats: r.parent.valueSats
			},
			units: copyUnits(r.units)
		};
	return {
		...base,
		direction: 'to-bitcoin',
		buyer: r.buyer,
		parent: {
			...shared,
			root: copy(r.parent.root),
			initiatorKey: copy(r.parent.initiatorKey),
			acceptorKey: copy(r.parent.acceptorKey),
			histories: [...r.parent.histories].reverse().map(copyFile),
			units: copyUnits(r.parent.units)
		}
	};
}

/** Both peers' prepare, authorize and complete: the fixture's request and its mirror. */
export async function peers(
	fx: ConversionFixture,
	request: lightning.ConversionRequest = fx.request
): Promise<{
	plans: lightning.DualFundingPlan[];
	spends: lightning.DualFundingSpend[][];
	completed: lightning.CompletedConversion[];
}> {
	const plans: lightning.DualFundingPlan[] = [];
	for (const r of [request, mirror(request)])
		plans.push(await lightning.prepareConversionFunding(r, fx.verification));
	const consents = plans.map((p) => fx.consent(p.layoutDigest));
	const spends = plans.map((p, i) =>
		lightning.authorizeDualFunding(p, consents[i])
	);
	const witnesses = await signAll(fx, spends[0]);
	const completed = plans.map((p, i) =>
		lightning.completeConversionFunding(p, consents[i], witnesses)
	);
	return { plans, spends, completed };
}

/**
 * Sweeps a withdrawal's one issuance to pub(42) with the key pub(keyByte) and
 * checks the new file. Only for an output that holds one issuance: the sweep
 * spends one proof, so on a two-issuance anchor it would drop the other's units.
 */
export async function spendWithdrawal(
	env: Env,
	receipt: lightning.DualFundingReceipt,
	context: proof.VerifierContext,
	amount: bigint,
	keyByte = 17
) {
	const sweep = tapchannel.prepareAssetSweep({
		proofs: [receipt.proof],
		chainParamsHrp: 'taprt',
		internalKey: pub(41),
		genScriptKey: () => ({ pubKey: pub(42) }),
		outputIndex: 0,
		bitcoinValue: 330n,
		lockTime: 0n,
		relativeLockTime: 0n,
		stxo: true,
		spender: true
	});
	const [packet] = sweep.packets;
	const signing = tapchannel.virtualSigningRequest(
		packet,
		0,
		receipt.proof.asset.scriptKey
	);
	tapchannel.setPacketWitnesses(packet, [[sign(signing.sigHash, keyByte)]]);
	const committed = tapchannel.commitAssetSweep(sweep);
	const { tx } = tapsend.prepareAnchoringTemplate(sweep.packets);
	tx.txOut[0] = { value: 330n, pkScript: committed.pkScript };
	assert.deepEqual(tx.txIn[0].prevOut, proof.proofOutPoint(receipt.proof));
	await env.wallet.broadcast(tx);
	const [suffix] = tapchannel.finalizeAssetSweep(
		committed,
		tx,
		await env.chain.waitForConfirmation(tx)
	);
	const file = proof.decodeFile(proof.encodeFile(receipt.provenance));
	proof.appendProof(file, suffix);
	const snapshot = await proof.verifyFile(file, context);
	assert(snapshot.outPoint.hash.equals(proof.txid(tx)));
	assert(snapshot.asset.scriptKey.subarray(1).equals(pub(42).subarray(1)));
	assert(asset.assetId(snapshot.asset).equals(receipt.assetId));
	assert.equal(snapshot.asset.amount, amount);
}
