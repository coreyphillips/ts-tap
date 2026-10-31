import assert from 'assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { asset, lightning, proof, tapchannelmsg, tappsbt } from 'ts-tap';
import { fixture, hash } from './native-channel-fixture';
import { pair } from './native-asset-pair-fixture';
import { prepareUpstreamCommitmentImport } from '../src/lightning-upstream-recovery';

async function setup(stxo: boolean): Promise<{
	f: Awaited<ReturnType<typeof fixture>>;
	p: ReturnType<typeof pair>;
	transaction: bitcoin.Transaction;
	state: native.channel.IChannelState;
	options: Parameters<typeof prepareUpstreamCommitmentImport>[0];
}> {
	const f = await fixture(stxo);
	const p = pair(f);
	const records = (amount: bigint): Map<bigint, Buffer> =>
		lightning.htlcToCustomRecords({
			balances: [{ assetId: asset.assetId(f.fundingProof.asset), amount }]
		});
	const preimage = hash('upstream repair settle');
	assert(
		p.alice.addHtlc(
			p.id,
			100_000_000n,
			hash(preimage),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			records(900n)
		).ok
	);
	assert(p.bob.fulfillHtlc(p.id, 0n, preimage).ok);
	assert.equal(p.aliceChannel.getFullState().auxiliaryState!.localBalance, 0n);
	assert(
		p.bob.addHtlc(
			p.id,
			100_000_000n,
			hash('upstream held payment'),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			records(75n)
		).ok
	);
	assert.deepEqual(p.errors, []);
	const close = p.aliceChannel
		.forceClose(p.aliceChannel.getSigner()!)
		.find(
			(action) => action.type === native.channel.ChannelActionType.BROADCAST_TX
		);
	if (close?.type !== native.channel.ChannelActionType.BROADCAST_TX)
		throw new Error('Missing close transaction');
	const transaction = bitcoin.Transaction.fromBuffer(close.tx);
	const coreTransaction = proof.decodeTx(close.tx);
	await f.env.wallet.broadcast(coreTransaction);
	const block = await f.env.chain.waitForConfirmation(coreTransaction);
	const state = native.storage.deserializeChannelState(
		p.aliceStore.rows.get(p.id.toString('hex'))!
	);
	const tracked = native.chain.classifyOutputs(
		transaction,
		state,
		native.chain.CommitmentType.OUR_COMMITMENT,
		state.localCommitmentNumber
	);
	assert(
		tracked.some(
			(output) => output.outputType === native.chain.OutputType.TO_LOCAL
		)
	);
	return {
		f,
		p,
		transaction,
		state,
		options: {
			state,
			transaction,
			block,
			fundingProofs: [f.history],
			verifier: f.context,
			chainParamsHrp: 'taprt'
		}
	};
}

describe('Upstream confirmed commitment recovery request', () => {
	for (const stxo of [false, true])
		it(`reconstructs a zero-asset owner with a Bitcoin payout, STXO ${stxo}`, async () => {
			const { options, transaction } = await setup(stxo);
			const prepared = await prepareUpstreamCommitmentImport(options);
			assert.equal(prepared.transactionId, transaction.getId());
			assert(prepared.request.skip_anchor_tx_broadcast);
			const anchor = bitcoin.Psbt.fromBase64(prepared.request.anchor_psbt);
			assert(anchor.data.outputs.every((output) => output.tapInternalKey));
			const delayed = anchor.data.outputs.filter(
				(output) =>
					output.tapTree?.leaves.length === 2 &&
					output.tapTree.leaves.some(
						(leaf) =>
							bitcoin.script
								.decompile(leaf.script)
								?.includes(bitcoin.opcodes.OP_CHECKSEQUENCEVERIFY)
					)
			);
			assert.equal(
				delayed.length,
				1,
				'The Bitcoin-only delayed payout retains its complete CSV tree'
			);
			assert(
				bitcoin.Psbt.fromBase64(prepared.request.anchor_psbt)
					.extractTransaction(true)
					.toBuffer()
					.equals(transaction.toBuffer())
			);
			let total = 0n;
			for (const file of prepared.proofFiles)
				total += (await proof.verifyFile(file, options.verifier)).asset.amount;
			assert.equal(total, 1000n);
			for (const packet of prepared.request.virtual_psbts.map((encoded) =>
				tappsbt.decodePacket(Buffer.from(encoded, 'base64'))
			)) {
				for (const output of packet.outputs) {
					assert(output.proofSuffix!.exclusionProofs.length > 0);
					assert(output.asset);
					assert.equal(
						output.scriptKey.tweakedScriptKey,
						undefined,
						'No synthetic ownership descriptor'
					);
					assert.equal(output.proofDeliveryAddress, undefined);
				}
			}
			assert.deepEqual(
				(await prepareUpstreamCommitmentImport(options)).request,
				prepared.request
			);
		});

	it('rejects altered Bitcoin witnesses, unknown commitments and omitted provenance', async () => {
		const { options, transaction } = await setup(false);
		const invalid = transaction.clone();
		invalid.ins[0].witness[0][0] ^= 1;
		await assert.rejects(
			prepareUpstreamCommitmentImport({ ...options, transaction: invalid }),
			/funding signature/
		);
		const unknown = transaction.clone();
		unknown.locktime ^= 1;
		await assert.rejects(
			prepareUpstreamCommitmentImport({ ...options, transaction: unknown }),
			/Exact commitment/
		);
		await assert.rejects(
			prepareUpstreamCommitmentImport({ ...options, fundingProofs: [] }),
			/Every funding asset/
		);
	});

	it('refuses a missing Bitcoin-only exclusion instead of weakening verification', async () => {
		const { options, state } = await setup(false);
		const copy = native.storage.deserializeChannelState(
			native.storage.serializeChannelState(state)
		);
		const current = copy.auxiliaryState!.localCommitments.get(
			state.localCommitmentNumber
		)!;
		const commitment = tapchannelmsg.decodeCommitment(current.customData);
		const leaf = commitment.remoteAssets[0];
		assert(leaf.proof.exclusionProofs.length > 0);
		leaf.proof.exclusionProofs = [];
		current.customData = tapchannelmsg.encodeCommitment(commitment);
		await assert.rejects(
			prepareUpstreamCommitmentImport({ ...options, state: copy })
		);
	});
});
