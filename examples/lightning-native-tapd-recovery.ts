/** Verified commitment import through the unmodified peer's transfer RPC. */
import assert from 'assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { proof } from 'ts-tap';
import * as native from 'beignet/lightning';
import {
	decodeNativeAssetFunding,
	prepareUpstreamCommitmentImport
} from '@ts-tap/beignet';
import { bitcoin } from './helpers';
import { startHost, until } from './lightning-native';
import { integratedRpc } from './lightning-native-tapd';

/** Requires authorized access to both hosts and their complete funding history. */
export async function importConfirmedUpstreamCommitment(
	host: Awaited<ReturnType<typeof startHost>>,
	channelId: Buffer
): Promise<void> {
	const monitor = host.node.getChannelMonitorState(channelId)!;
	const transactionId = monitor.commitmentBroadcast!.txid;
	const confirmed = await bitcoin<{ hex: string; confirmations: number }>(
		'getrawtransaction',
		[transactionId, true]
	);
	assert(confirmed.confirmations > 0);
	const transaction = Transaction.fromHex(confirmed.hex);
	assert.equal(transaction.getId(), transactionId);
	const state = host.node.getRawChannel(channelId)!.getFullState();
	assert.equal(state.auxiliaryState!.localBalance, 0n);
	const delayed = monitor.trackedOutputs.filter(
		(output) =>
			output.txid === transactionId &&
			output.outputType === native.chain.OutputType.TO_LOCAL
	);
	assert.equal(delayed.length, 1);
	const delayedOutput = transaction.outs[delayed[0].outputIndex];
	assert(delayedOutput.value > 0);
	assert.equal(BigInt(delayedOutput.value), delayed[0].amount);
	const funding = decodeNativeAssetFunding(state.auxiliaryState!.channelData);
	const fundingProofs = await Promise.all(
		funding.channel.fundedAssets.map(async (output) => {
			const point = proof.proofOutPoint(output.proof);
			const file = await host.adapter.stores.proofs.getProofFile(
				output.assetId.toString('hex'),
				output.proof.asset.scriptKey.toString('hex'),
				`${Buffer.from(point.hash).reverse().toString('hex')}:${point.index}`
			);
			assert(file, 'Complete confirmed funding history must be retained');
			return proof.decodeFile(file);
		})
	);
	const prepared = await prepareUpstreamCommitmentImport({
		state,
		transaction,
		fundingProofs,
		block: await host.adapter.chain.waitForConfirmation(
			proof.decodeTx(transaction.toBuffer())
		),
		verifier: host.adapter.freighter.verifierContext(),
		chainParamsHrp: 'taprt'
	});
	assert.equal(prepared.transactionId, transactionId);
	assert(
		prepared.proofFiles.every((file) =>
			proof
				.decodeProof(file.proofs[file.proofs.length - 1].proofBytes)
				.exclusionProofs.some(
					(exclusion) =>
						exclusion.outputIndex === delayed[0].outputIndex &&
						!!exclusion.tapscriptProof
				)
		),
		'Every asset proof must exclude the confirmed Bitcoin-only delayed payout'
	);
	const isImported = async (): Promise<boolean> => {
		const result = await integratedRpc<{
			transfers?: { anchor_tx: string; anchor_tx_hash: string }[];
		}>('list-transfers', { anchor_txid: transactionId });
		const transfers = result.transfers ?? [];
		assert(transfers.length <= 1, 'Commitment transfer must be canonical');
		for (const transfer of transfers) {
			assert(
				Buffer.from(transfer.anchor_tx, 'base64').equals(
					transaction.toBuffer()
				),
				'Existing transfer must retain the exact confirmed transaction'
			);
			assert.equal(
				Buffer.from(transfer.anchor_tx_hash, 'base64')
					.reverse()
					.toString('hex'),
				transactionId
			);
		}
		return transfers.length === 1;
	};
	if (!(await isImported())) {
		await integratedRpc('publish-and-log', prepared.request);
		await until('verified upstream commitment transfer', isImported);
		console.log(
			'Published fully verified confirmed commitment through the standard transfer RPC:',
			transactionId
		);
	} else {
		console.log('Verified existing exact upstream commitment:', transactionId);
	}
	assert(await isImported(), 'Verified commitment import must be replayable');
}
