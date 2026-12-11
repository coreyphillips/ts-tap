import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { payments, script, Transaction } from 'bitcoinjs-lib';
import {
	asset,
	encoding,
	lightning,
	proof,
	tapchannel,
	tapgarden,
	tapscript
} from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import {
	assetLightningBackup,
	restoreAssetLightningBackup,
	type AssetLightningBackup
} from '../src/lightning-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import type {
	SignedMember,
	UpdateRound
} from '../src/lightning-dual-update-types';
import type {
	IAssetOpeningHtlcPayout,
	ITaprootLeafSpend
} from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';
import type { openingFixture } from './lightning-dual-splice-fixture';
type Opening = Awaited<ReturnType<typeof openingFixture>>;
type Device = Awaited<ReturnType<Opening['device']>>;

const unexpected = (): never => {
	throw Error('Unexpected wallet operation');
};

/**
 * The HTLC recovery world at the point the presigned child has confirmed,
 * before the world's own plain delayed claim of the child's output. The
 * world counts the signatures `delayedContext.signSweep` makes, so a caller
 * signs with `keys` instead. A caller removes every payout row it writes
 * under the child's output before it returns: the world claims it next.
 */
export interface HtlcWorld {
	opening: Opening;
	round: UpdateRound;
	pairedIndex: 0 | 1;
	/** The child's context and the plain delayed claim's. */
	context: IAssetOpeningHtlcPayout;
	delayedContext: IAssetOpeningHtlcPayout;
	child: Transaction;
	store: lightning.LightningStore;
	service: DualFundingWallet;
	wallet: AssetLightningWallet;
	/** The host backup taken before any claim of the child's output. */
	frame: AssetLightningBackup;
	/** The txids the world's chain reports confirmed. */
	confirmed: Set<string>;
	/** The child output's spend: the delayed key, its leaf and control block. */
	keys: { delayed: Buffer; leaf: ITaprootLeafSpend; controlBlock: Buffer };
}
export type HtlcWorldCallback = (world: HtlcWorld) => Promise<void>;
const derivedKey = (base: number, point: Buffer) =>
	Buffer.from(
		ecc.privateAdd(
			secret(base),
			encoding.sha256(Buffer.concat([point, pub(base)]))
		)!
	);

/** A signed current holder transaction with a fee-sponsored HTLC timeout and delayed spend. */
export async function recoverCurrentHtlc(
	opening: Opening,
	device: Device,
	round: UpdateRound,
	member: SignedMember,
	pairedIndex: 0 | 1,
	onRecovered?: HtlcWorldCallback
) {
	const funding = round.members[0],
		holder = funding.local,
		keys = holder.keys;
	const htlc = holder.htlcs[0],
		output = holder.htlcOutputs[0];
	const commitment = Transaction.fromHex(member.local.toHex()),
		index = output.outputIndex;
	const saved = member.localEvidence.htlcs.find(
		(h) => h.offeredBy === htlc.offeredBy && h.id === htlc.id
	)!;
	const second = (
		native.script as unknown as {
			buildTaprootSecondLevelOutput(
				revocation: Buffer,
				delayed: Buffer,
				delay: number,
				network: undefined,
				format: 'final'
			): { delay: ITaprootLeafSpend };
		}
	).buildTaprootSecondLevelOutput(
		keys.revocationPubkey,
		keys.localDelayedPubkey,
		holder.toSelfDelay,
		undefined,
		'final'
	);
	const timeout = output.tree.timeout;
	const first = payments.p2tr({
		internalPubkey: keys.revocationPubkey.subarray(1),
		scriptTree: [
			[{ output: output.tree.success.script }, { output: timeout.script }],
			{ output: saved.output.script }
		],
		redeem: { output: timeout.script, redeemVersion: 0xc0 }
	});
	assert.deepEqual(first.output, commitment.outs[index].script);
	const childAnchor = payments.p2tr({
		internalPubkey: keys.revocationPubkey.subarray(1),
		scriptTree: [
			{ output: second.delay.script },
			{ output: saved.secondLevel.script }
		],
		redeem: { output: second.delay.script, redeemVersion: 0xc0 }
	});
	const template = Transaction.fromHex(output.secondLevelTx.toHex());
	template.ins[0].hash = commitment.getHash();
	template.outs[0].script = childAnchor.output!;
	const signer = derivedKey(65, holder.point),
		cosigner = derivedKey(66, holder.point);
	assert.deepEqual(
		Buffer.from(ecc.pointFromScalar(signer, true)!),
		keys.localHtlcPubkey
	);
	const leafHash = (leaf: ITaprootLeafSpend) =>
		tapscript.tapLeafHash(leaf.leafVersion, leaf.script);
	const digest = template.hashForWitnessV1(
		0,
		[first.output!],
		[commitment.outs[index].value],
		0x83,
		leafHash(timeout)
	);
	const witness = [cosigner, signer].map((key) =>
		Buffer.concat([ecc.signSchnorr(digest, key), Buffer.of(0x83)])
	);
	template.setWitness(0, [...witness, timeout.script, first.witness!.at(-1)!]);
	const child = template.clone();
	const sponsor = new Transaction();
	sponsor.addInput(Buffer.alloc(32, 33), 0);
	const sponsorCoin = payments.p2wpkh({ pubkey: pub(39) });
	sponsor.addOutput(sponsorCoin.output!, 2000);
	child.addInput(sponsor.getHash(), 0);
	child.addOutput(sponsorCoin.output!, 1500);
	if (pairedIndex === 1) {
		child.ins.reverse();
		child.outs.reverse();
	}
	const sponsorIndex = 1 - pairedIndex;
	const sponsorHash = child.hashForWitnessV0(
		sponsorIndex,
		payments.p2pkh({ pubkey: pub(39) }).output!,
		2000,
		1
	);
	child.setWitness(sponsorIndex, [
		script.signature.encode(Buffer.from(ecc.sign(sponsorHash, secret(39))), 1),
		pub(39)
	]);
	const delayed = new Transaction();
	delayed.version = 2;
	delayed.addInput(child.getHash(), pairedIndex, holder.toSelfDelay);
	// A carrier of the profile cannot pay this plain claim's fee: a world of
	// the profile's shape builds it at 0 and stops in its callback.
	delayed.addOutput(
		Buffer.of(0x51),
		Math.max(child.outs[pairedIndex].value - 450, 0)
	);
	const delayedKey = derivedKey(57, holder.point);
	const virtTrees = [
		tapchannel.createScriptTree(keys.revocationPubkey, [
			output.tree.success,
			timeout
		]),
		tapchannel.createScriptTree(keys.revocationPubkey, [second.delay])
	].map((tree) => tapchannel.tweakHtlcTree(tree, htlc.id));
	const units = Number(htlc.allocations[0].units);
	const signVirtual: IAssetOpeningHtlcPayout['signVirtual'] = (request) => {
		assert.equal(request.assetId, htlc.allocations[0].assetId);
		const next = request.stage === 'second-level';
		const leaf = next ? second.delay : timeout;
		const virtual = new Transaction();
		virtual.version = 2;
		virtual.locktime = request.lockTime;
		const sum = Buffer.alloc(8);
		sum.writeBigUInt64BE(BigInt(units));
		virtual.addInput(
			encoding.sha256(Buffer.concat([request.inputRoot, sum])),
			0,
			request.sequence
		);
		virtual.addOutput(
			tapscript.computeTaprootScript(request.outputRoot),
			units
		);
		const source = tapscript.computeTaprootScript(
			virtTrees[Number(next)].taprootKey.subarray(1)
		);
		const hash = virtual.hashForWitnessV1(
			0,
			[source],
			[units],
			next ? 0 : 0x83,
			leafHash(leaf)
		);
		return Buffer.from(ecc.signSchnorr(hash, next ? delayedKey : signer));
	};
	const closeTx = proof.decodeTx(commitment.toBuffer());
	await opening.env.wallet.broadcast(closeTx);
	await opening.env.chain.waitForConfirmation(closeTx);
	opening.env.chain.mine(htlc.cltvExpiry);
	const candidate = {
		channelId: round.channelId,
		isInitiator: true,
		fundingTxHex: funding.funding.fundingTxHex,
		fundingOutputIndex: 0,
		minimumDepth: 3,
		inputs: []
	};
	const context: IAssetOpeningHtlcPayout = {
		candidate,
		walletGeneration: 5,
		virtualPayout: {
			channelId: round.channelId,
			fundingTxid: Transaction.fromHex(candidate.fundingTxHex).getId(),
			fundingOutputIndex: 0,
			stateNumber: String(round.stateNumber),
			revocationPubkey: keys.revocationPubkey
		},
		commitment,
		holder: 'local',
		commitmentOutputIndex: index,
		parent: commitment,
		outputIndex: index,
		kind: 'htlc_second_level_timeout',
		htlc,
		keys,
		toSelfDelay: holder.toSelfDelay,
		childSignatureIndex: 0,
		peerHtlcSignatures: member.localEvidence.htlcSignatures,
		fundingProofs: funding.fundingProofs,
		exitProofs: member.localEvidence.proofs,
		secondLevelTemplate: template,
		transaction: child,
		signVirtual,
		signSweep(tx) {
			assert.equal(tx.getId(), child.getId());
			return child.ins[0].witness;
		}
	};
	const confirmed = new Set<string>([commitment.getId()]);
	const wallet = {
		...device.wallet,
		anchor: { ...device.wallet.anchor },
		chain: Object.assign(opening.env.chain, {
			waitForOutput: unexpected,
			isAnchorUnspent: async (out: asset.OutPoint, pk: Buffer) =>
				[commitment, child].some(
					(tx) =>
						confirmed.has(tx.getId()) &&
						out.hash.equals(tx.getHash()) &&
						pk.equals(tx.outs[out.index]?.script ?? Buffer.alloc(0))
				),
			transactionStatus: async (id: Buffer): Promise<'confirmed' | 'absent'> =>
				confirmed.has(Buffer.from(id).reverse().toString('hex'))
					? 'confirmed'
					: 'absent'
		})
	};
	const frame = assetLightningBackup(device.store);
	for (const restored of [false, true]) {
		const store = restored
			? new lightning.MemoryLightningStore()
			: device.store;
		if (restored) restoreAssetLightningBackup(store, frame);
		const service = new DualFundingWallet(
			wallet,
			store,
			{ contribution: unexpected, selectContribution: unexpected },
			{ fetchProvenance: unexpected }
		);
		try {
			const recover = (c: IAssetOpeningHtlcPayout) => service.recoverHtlc(c);
			if (!restored) {
				if (pairedIndex === 0) {
					const firstSpend = await recover(context);
					assert.equal(firstSpend?.toHex(), child.toHex());
				}
				const minedChild = proof.decodeTx(child.toBuffer());
				await opening.env.wallet.broadcast(minedChild);
				await opening.env.chain.waitForConfirmation(
					minedChild,
					holder.toSelfDelay
				);
				confirmed.add(child.getId());
			}
			let signatures = 0;
			const delayedContext: IAssetOpeningHtlcPayout = {
				...context,
				kind: 'second_level_delayed',
				parent: child,
				outputIndex: pairedIndex,
				transaction: delayed,
				signSweep(tx) {
					signatures++;
					assert.deepEqual(tx.ins[0].hash, child.getHash());
					assert.equal(tx.ins[0].sequence, holder.toSelfDelay);
					const hash = tx.hashForWitnessV1(
						0,
						[child.outs[pairedIndex].script],
						[child.outs[pairedIndex].value],
						0,
						leafHash(second.delay)
					);
					return [
						Buffer.from(ecc.signSchnorr(hash, delayedKey)),
						second.delay.script,
						childAnchor.witness!.at(-1)!
					];
				}
			};
			for (const changes of [
				{ commitmentOutputIndex: index + 1 },
				{ exitProofs: Buffer.of(0) },
				{ virtualPayout: { ...context.virtualPayout, fundingOutputIndex: 8 } }
			]) {
				await assert.rejects(async () =>
					recover({ ...delayedContext, ...changes })
				);
			}
			if (!restored && onRecovered)
				await onRecovered({
					opening,
					round,
					pairedIndex,
					context,
					delayedContext,
					child,
					store,
					service,
					wallet,
					frame,
					confirmed,
					keys: {
						delayed: delayedKey,
						leaf: second.delay,
						controlBlock: childAnchor.witness!.at(-1)!
					}
				});
			const repriced = Transaction.fromBuffer(delayed.toBuffer());
			repriced.outs[0].value--;
			const [result, retry] = await Promise.all([
				recover(delayedContext),
				recover({ ...delayedContext, transaction: repriced })
			]);
			assert(result);
			assert.equal(retry?.toHex(), result.toHex());
			assert.equal(signatures, 1);
			assert.deepEqual(result.ins[0].hash, child.getHash());
			assert.equal(result.ins[0].index, pairedIndex);
			assert.equal(
				(await recover({ ...delayedContext, signSweep: unexpected }))?.toHex(),
				result.toHex()
			);
			const receipt = store.transaction((t) =>
				t.get(
					'dual-opening/payout/' +
						round.channelId +
						'/' +
						child.getId() +
						'/' +
						pairedIndex
				)
			);
			assert(receipt);
			const files = (JSON.parse(receipt).files as string[]).map((s) =>
				proof.decodeFile(Buffer.from(s, 'base64'))
			);
			assert.equal(files.length, 1);
			await opening.env.wallet.broadcast(proof.decodeTx(result.toBuffer()));
			await tapgarden.refreshChainInclusion(wallet.chain, { files }, 1);
			const v = await proof.verifyFile(files[0], opening.verification.context);
			assert.deepEqual(v.outPoint, { hash: result.getHash(), index: 0 });
			assert.equal(v.asset.amount, BigInt(units));
			assert.deepEqual(asset.assetId(v.asset), opening.idA);
		} finally {
			service.close();
		}
	}
}

/** The base payout key of the world's child output and every row under it. */
export const payoutRows = (
	world: HtlcWorld,
	store: lightning.LightningStore = world.store
): { base: string; keys: string[] } => {
	const base =
		'dual-opening/payout/' +
		world.round.channelId +
		'/' +
		world.child.getId() +
		'/' +
		world.pairedIndex;
	return {
		base,
		keys: store.transaction((t) => [
			...(t.get(base) === undefined ? [] : [base]),
			...t.keys(base + '/')
		])
	};
};

/** Removes the payout rows a callback wrote, before the world claims the output. */
export const clearPayoutRows = (world: HtlcWorld): void => {
	const { keys } = payoutRows(world);
	world.store.transaction((t) => keys.forEach((k) => t.remove(k)));
};

/** The world's plain delayed claim, signed with its keys rather than its counted signer. */
export const plainClaim = (
	world: HtlcWorld
): { ctx: IAssetOpeningHtlcPayout; calls: Transaction[] } => {
	const { child, pairedIndex, keys } = world;
	const carrier = child.outs[pairedIndex];
	const calls: Transaction[] = [];
	return {
		calls,
		ctx: {
			...world.delayedContext,
			signSweep(tx: Transaction): Buffer[] {
				calls.push(Transaction.fromBuffer(tx.toBuffer()));
				const hash = tx.hashForWitnessV1(
					0,
					[carrier.script],
					[carrier.value],
					Transaction.SIGHASH_DEFAULT,
					tapscript.tapLeafHash(keys.leaf.leafVersion, keys.leaf.script)
				);
				return [
					Buffer.from(ecc.signSchnorr(hash, keys.delayed)),
					keys.leaf.script,
					keys.controlBlock
				];
			}
		}
	};
};

export interface SponsoredClaim {
	/** The claim as the engine hands it to `recoverHtlc`. */
	ctx: IAssetOpeningHtlcPayout;
	coin: NonNullable<IAssetOpeningHtlcPayout['feeInputs']>[number];
	change: { script: Buffer; value: number };
	/** Each transaction `signSweep` was handed, and what it returned last. */
	calls: Transaction[];
	witness?: Buffer[];
	/** The wallet's P2WPKH signature on input 1, after the host's payout. */
	sign(payout: Transaction, extraEntropy?: Buffer): Transaction;
}

/**
 * A delayed claim of the child's output that one P2WPKH wallet coin pays:
 * input 0 the child's output, input 1 the coin, output 0 the carrier whole,
 * output 1 the wallet's change. Its signer takes the engine's digest: every
 * prevout's script and value, SIGHASH_DEFAULT and the delayed leaf.
 */
export function sponsoredClaim(
	world: HtlcWorld,
	coinKey: number,
	value: number
): SponsoredClaim {
	const { child, pairedIndex, keys } = world;
	const carrier = child.outs[pairedIndex];
	const coinScript = payments.p2wpkh({ pubkey: pub(coinKey) }).output!;
	const prev = new Transaction();
	prev.version = 2;
	prev.addInput(Buffer.alloc(32, coinKey), 0);
	prev.addOutput(coinScript, value);
	const coin = {
		hash: prev.getHash(),
		index: 0,
		sequence: 0xfffffffd,
		script: coinScript,
		value: BigInt(value)
	};
	const change = {
		script: payments.p2wpkh({ pubkey: pub(41) }).output!,
		value: value - 2000
	};
	const transaction = new Transaction();
	transaction.version = 2;
	transaction.addInput(
		child.getHash(),
		pairedIndex,
		world.delayedContext.transaction.ins[0].sequence
	);
	transaction.addInput(coin.hash, coin.index, coin.sequence);
	transaction.addOutput(Buffer.of(0x51), carrier.value);
	transaction.addOutput(change.script, change.value);
	const claim: SponsoredClaim = {
		coin,
		change,
		calls: [],
		ctx: {
			...world.delayedContext,
			transaction,
			feeInputs: [coin],
			signSweep(tx: Transaction): Buffer[] {
				claim.calls.push(Transaction.fromBuffer(tx.toBuffer()));
				const hash = tx.hashForWitnessV1(
					0,
					[carrier.script, coinScript],
					[carrier.value, value],
					Transaction.SIGHASH_DEFAULT,
					tapscript.tapLeafHash(keys.leaf.leafVersion, keys.leaf.script)
				);
				claim.witness = [
					Buffer.from(ecc.signSchnorr(hash, keys.delayed)),
					keys.leaf.script,
					keys.controlBlock
				];
				return claim.witness.map((b) => Buffer.from(b));
			}
		},
		sign(payout: Transaction, extraEntropy?: Buffer): Transaction {
			const signed = Transaction.fromBuffer(payout.toBuffer());
			const hash = signed.hashForWitnessV0(
				1,
				payments.p2pkh({ pubkey: pub(coinKey) }).output!,
				value,
				Transaction.SIGHASH_ALL
			);
			signed.setWitness(1, [
				script.signature.encode(
					Buffer.from(ecc.sign(hash, secret(coinKey), extraEntropy)),
					Transaction.SIGHASH_ALL
				),
				pub(coinKey)
			]);
			return signed;
		}
	};
	return claim;
}

/** Publishes and mines `tx` on the world's chain, which then reports it confirmed. */
export async function mine(world: HtlcWorld, tx: Transaction): Promise<void> {
	const mined = proof.decodeTx(tx.toBuffer());
	await world.opening.env.wallet.broadcast(mined);
	await world.opening.env.chain.waitForConfirmation(mined);
	world.confirmed.add(tx.getId());
}

/** A store restored from the world's host backup. */
export const restoredStore = (world: HtlcWorld): lightning.LightningStore => {
	const store = new lightning.MemoryLightningStore();
	restoreAssetLightningBackup(store, world.frame);
	return store;
};

/**
 * A payout wallet over `store` whose freighter records each imported proof
 * file's last proof: the fixture's freighter imports nothing.
 */
export function importingService(
	world: HtlcWorld,
	store: lightning.LightningStore,
	chain: Partial<AssetLightningWallet['chain']> = {}
): { service: DualFundingWallet; imported: proof.Proof[] } {
	const imported: proof.Proof[] = [];
	const freighter = Object.assign(Object.create(world.wallet.freighter), {
		importProof: async (file: Buffer): Promise<object> => {
			imported.push(proof.fileLastProof(proof.decodeFile(file)));
			return {};
		}
	}) as AssetLightningWallet['freighter'];
	const service = new DualFundingWallet(
		{
			...world.wallet,
			freighter,
			chain: Object.assign(Object.create(world.wallet.chain), chain)
		},
		store,
		{ contribution: unexpected, selectContribution: unexpected },
		{ fetchProvenance: unexpected }
	);
	return { service, imported };
}

/** The engine's sponsored claim builder and its HTLC sweep signer (#2187 Step 6b). */
export interface EngineClaimBuilder {
	fundAssetHtlcClaim(
		template: Transaction,
		inputs: {
			prevTx: Buffer;
			prevOutputIndex: number;
			value: bigint;
			sequence: number;
		}[],
		changeScript: Buffer,
		rate: number
	): Transaction | null;
	assetHtlcSweepSigner(
		template: Transaction,
		coin: { script: Buffer; value: number },
		secret: Buffer,
		leaf?: ITaprootLeafSpend,
		fee?: {
			inputs: {
				hash: Buffer;
				index: number;
				sequence: number;
				script: Buffer;
				value: number;
			}[];
			change: { script: Buffer; value: number };
		}
	): { sign(tx: Transaction): Buffer[]; accepts(tx: Transaction): boolean };
}
/** The engine's store of a payout and its receipt, one slot a generation. */
export interface EnginePayoutStore {
	assetOpeningPayout(
		id: string,
		parent: string,
		raw: Buffer,
		index: number,
		receipt?: Buffer,
		generation?: number
	): Buffer;
	assetOpeningPayoutReceipt(
		id: string,
		parent: string,
		index: number,
		generation?: number
	): { transaction: Buffer; receipt: Buffer } | null;
}
type ReceiptProvider = Pick<
	DualFundingWallet,
	'outputRecoveryReceipt' | 'restoreOutputReceipt'
>;
/** How the engine retains a payout with its receipt and imports a confirmed one. */
export interface EnginePayoutReceipts {
	retainAssetPayout(
		store: EnginePayoutStore,
		provider: ReceiptProvider,
		id: string,
		parent: string,
		index: number,
		tx: Transaction,
		generation?: number
	): Transaction;
	confirmAssetPayout(
		store: EnginePayoutStore,
		provider: ReceiptProvider,
		id: string,
		parent: string,
		index: number,
		generations?: () => number
	): (spend: Transaction) => Promise<boolean>;
}

/**
 * The engine's own claim builder, signer and receipt store calls, where the
 * engine under test builds sponsored HTLC claims. A test-only reach into its
 * internals: no public entry builds one. Undefined on any other engine.
 */
export function engineClaims():
	| {
			bitcoin: EngineClaimBuilder;
			receipts: EnginePayoutReceipts;
			completeAssetSplicePaymentsHost(host: unknown): boolean;
	  }
	| undefined {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const bitcoin = load(
			path.join(lib, 'chain/asset-htlc-bitcoin.js')
		) as Partial<EngineClaimBuilder>;
		const receipts = load(
			path.join(lib, 'chain/asset-payout-receipt.js')
		) as Partial<EnginePayoutReceipts>;
		const transport = load(
			path.join(lib, 'channel/asset-splice-update-transport.js')
		) as { completeAssetSplicePaymentsHost?(host: unknown): boolean };
		if (
			typeof bitcoin.fundAssetHtlcClaim !== 'function' ||
			typeof bitcoin.assetHtlcSweepSigner !== 'function' ||
			typeof receipts.retainAssetPayout !== 'function' ||
			typeof receipts.confirmAssetPayout !== 'function' ||
			typeof transport.completeAssetSplicePaymentsHost !== 'function'
		)
			return undefined;
		return {
			bitcoin: bitcoin as EngineClaimBuilder,
			receipts: receipts as EnginePayoutReceipts,
			completeAssetSplicePaymentsHost: transport.completeAssetSplicePaymentsHost
		};
	} catch {
		return undefined;
	}
}
