import assert from 'node:assert/strict';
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
	restoreAssetLightningBackup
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
import type { openingFixture } from './lightning-dual-splice-fixture';
type Opening = Awaited<ReturnType<typeof openingFixture>>;
type Device = Awaited<ReturnType<Opening['device']>>;

const unexpected = (): never => {
	throw Error('Unexpected wallet operation');
};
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
	pairedIndex: 0 | 1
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
	delayed.addOutput(Buffer.of(0x51), child.outs[pairedIndex].value - 450);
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
