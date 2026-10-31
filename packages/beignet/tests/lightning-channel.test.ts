import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg as cmsg
} from 'ts-tap';
import {
	encodeNativeAssetFunding,
	decodeNativeAssetFunding
} from '../src/lightning-channel';
import { fixture, Fixture, hash } from './native-channel-fixture';

import { pair } from './native-asset-pair-fixture';

bitcoin.initEccLib(ecc);
const { Channel, ChannelActionType } = native.channel;
const verifySpend = (
	tx: bitcoin.Transaction,
	channel: native.channel.Channel
): void => {
	const state = channel.getFullState();
	const funding = native.script.createTaprootFundingScript(
		state.localBasepoints.fundingPubkey,
		state.remoteBasepoints!.fundingPubkey,
		undefined,
		state.fundingTaprootMerkleRoot
	);
	const sighash = native.script.taprootKeySpendSighash(
		tx,
		0,
		[funding.p2trOutput],
		[Number(state.fundingSatoshis)]
	);
	expect(
		ecc.verifySchnorr(sighash, funding.outputKey, tx.ins[0].witness[0])
	).to.equal(true);
};
const assetRecords = (f: Fixture, amount: bigint): Map<bigint, Buffer> =>
	lightning.htlcToCustomRecords({
		balances: [{ assetId: asset.assetId(f.fundingProof.asset), amount }]
	});

const verifyRecoveredProofs = async (
	f: Fixture,
	encoded: Buffer,
	rawTransaction: Buffer
): Promise<cmsg.Commitment> => {
	const transaction = proof.decodeTx(rawTransaction);
	await f.env.wallet.broadcast(transaction);
	const block = await f.env.chain.waitForConfirmation(transaction);
	const commitment = tapchannel.reanchorCommitment(
		cmsg.decodeCommitment(encoded),
		transaction,
		block
	);
	const outputs = [
		...commitment.localAssets,
		...commitment.remoteAssets,
		...[...commitment.outgoingHtlcAssets.values()].flat(),
		...[...commitment.incomingHtlcAssets.values()].flat()
	];
	expect(cmsg.outputSum(outputs)).to.equal(1000n);
	for (const output of outputs) {
		const history = proof.decodeFile(proof.encodeFile(f.history));
		proof.appendProof(history, output.proof);
		const verified = await proof.verifyFile(history, f.context);
		expect(verified.asset.amount).to.equal(output.amount);
		expect(verified.outPoint.hash).to.deep.equal(proof.txid(transaction));
	}
	return commitment;
};

describe('native Beignet Taproot Asset channel lifecycle', () => {
	for (const stxo of [false, true])
		it(`funds real asset commitments and settles both directions with STXO ${stxo}`, async () => {
			const f = await fixture(stxo);
			const p = pair(f);
			const preimage = hash('native asset payment');
			const sent = p.alice.addHtlc(
				p.id,
				100_000_000n,
				hash(preimage),
				600000,
				Buffer.alloc(1366),
				undefined,
				undefined,
				assetRecords(f, 75n)
			);
			expect(sent.ok, sent.error).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			for (const channel of [p.aliceChannel, p.bobChannel]) {
				const state = channel.getFullState();
				expect([...state.htlcs.values()][0].auxiliaryAmount).to.equal(75n);
				expect(
					state.lastSentAuxiliaryRecords?.has(cmsg.ChannelRecordType.HtlcSigs)
				).to.equal(true);
			}
			expect(p.bob.fulfillHtlc(p.id, 0n, preimage).ok).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			expect(
				p.aliceChannel.getFullState().auxiliaryState!.localBalance
			).to.equal(825n);
			expect(p.bobChannel.getFullState().auxiliaryState!.localBalance).to.equal(
				175n
			);
			const reverse = hash('native return payment');
			const returned = p.bob.addHtlc(
				p.id,
				50_000_000n,
				hash(reverse),
				600001,
				Buffer.alloc(1366),
				undefined,
				undefined,
				assetRecords(f, 25n)
			);
			expect(returned.ok, returned.error).to.equal(true);
			expect(p.alice.fulfillHtlc(p.id, 0n, reverse).ok).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			expect(
				p.aliceChannel.getFullState().auxiliaryState!.localBalance
			).to.equal(850n);
			const saved = p.aliceStore.rows.get(p.id.toString('hex'))!;
			const restored = new Channel(
				native.storage.deserializeChannelState(saved),
				p.aliceChannel.getSigner()!,
				p.aliceProvider
			);
			const broadcast = restored
				.forceClose(restored.getSigner()!)
				.find((action) => action.type === ChannelActionType.BROADCAST_TX);
			if (broadcast?.type !== ChannelActionType.BROADCAST_TX)
				throw new Error('Missing native force-close transaction');
			verifySpend(bitcoin.Transaction.fromBuffer(broadcast.tx), restored);
			const view = restored
				.getFullState()
				.auxiliaryState!.localCommitments.get(
					restored.getFullState().localCommitmentNumber
				)!;
			const recovered = await verifyRecoveredProofs(
				f,
				view.customData,
				broadcast.tx
			);
			expect(cmsg.outputSum(recovered.localAssets)).to.equal(850n);
			expect(cmsg.outputSum(recovered.remoteAssets)).to.equal(150n);
			expect(p.aliceStore.outbox.length).to.be.greaterThan(0);
		});
	for (const stxo of [false, true])
		it(`cooperatively closes to wallet keys with verifiable provenance and STXO ${stxo}`, async () => {
			const f = await fixture(stxo);
			const p = pair(f);
			let closing: Buffer | undefined;
			p.alice.on('broadcast:tx', (transaction) => {
				closing = transaction;
			});
			const result = p.alice.initiateShutdown(
				p.id,
				Buffer.from('0014' + '11'.repeat(20), 'hex')
			);
			expect(result.ok, result.error).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			const raw =
				closing ??
				Buffer.from(
					p.aliceChannel.getFullState().lastCooperativeCloseTxHex!,
					'hex'
				);
			const transaction = bitcoin.Transaction.fromBuffer(raw);
			expect(transaction.outs).to.have.length(4);
			expect(
				transaction.outs.filter((output) => output.value === 1000)
			).to.have.length(2);
			for (const destination of f.destinations) {
				const script = bitcoin.payments.p2tr({
					internalPubkey: destination.btcInternalKey.subarray(1)
				}).output!;
				expect(
					transaction.outs.some(
						(output) => output.script.equals(script) && output.value > 1000
					)
				).to.equal(true);
			}
			verifySpend(transaction, p.aliceChannel);
			const customData = p.aliceChannel
				.getFullState()
				.auxiliaryState!.closeTransactions!.get(transaction.getId())!;
			const recovered = await verifyRecoveredProofs(f, customData, raw);
			expect(cmsg.outputSum(recovered.localAssets)).to.equal(900n);
			expect(cmsg.outputSum(recovered.remoteAssets)).to.equal(100n);
			const localKey = f.destinations[0].scriptKeys.get(
				asset.assetId(f.fundingProof.asset).toString('hex')
			)!;
			expect(recovered.localAssets[0].proof.asset.scriptKey).to.deep.equal(
				localKey
			);
			const stored = p.aliceStore.rows.get(p.id.toString('hex'))!;
			expect(
				native.storage
					.deserializeChannelState(stored)
					.auxiliaryState!.closeTransactions!.get(transaction.getId())
			).to.deep.equal(customData);
		});
	it('restores both HTLC directions with identical IDs and verifies every force-close proof', async () => {
		const f = await fixture(true);
		const p = pair(f);
		const a = p.alice.addHtlc(
			p.id,
			100_000_000n,
			hash('pending-outgoing'),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			assetRecords(f, 75n)
		);
		const b = p.bob.addHtlc(
			p.id,
			50_000_000n,
			hash('pending-incoming'),
			600001,
			Buffer.alloc(1366),
			undefined,
			undefined,
			assetRecords(f, 25n)
		);
		expect(a.ok, a.error).to.equal(true);
		expect(b.ok, b.error).to.equal(true);
		expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
		const restored = new Channel(
			native.storage.deserializeChannelState(
				p.aliceStore.rows.get(p.id.toString('hex'))!
			),
			p.aliceChannel.getSigner()!,
			p.aliceProvider
		);
		const state = restored.getFullState();
		const view = state.auxiliaryState!.localCommitments.get(
			state.localCommitmentNumber
		)!;
		expect(view.htlcOutputIndexes!.size).to.equal(2);
		expect(
			cmsg.decodeHtlcPartialSigs(
				view.peerSignatures!.get(cmsg.ChannelRecordType.HtlcSigs)!
			)
		).to.have.length(2);
		const broadcast = restored
			.forceClose(restored.getSigner()!)
			.find((action) => action.type === ChannelActionType.BROADCAST_TX);
		if (broadcast?.type !== ChannelActionType.BROADCAST_TX)
			throw new Error('Missing native force-close transaction');
		verifySpend(bitcoin.Transaction.fromBuffer(broadcast.tx), restored);
		const recovered = await verifyRecoveredProofs(
			f,
			view.customData,
			broadcast.tx
		);
		expect(cmsg.outputSum(recovered.outgoingHtlcAssets.get(0n)!)).to.equal(75n);
		expect(cmsg.outputSum(recovered.incomingHtlcAssets.get(0n)!)).to.equal(25n);
	});
	it('refuses a corrupt asset HTLC signature before revoking the prior commitment', async () => {
		const f = await fixture(false);
		const p = pair(f, (side, type, payload) => {
			if (side !== 'alice' || type !== 132) return payload;
			const message = native.message.decodeCommitmentSignedMessage(payload);
			const encoded = message.customRecords?.get(
				cmsg.ChannelRecordType.HtlcSigs
			);
			if (!encoded) return payload;
			const signatures = cmsg.decodeHtlcPartialSigs(encoded);
			if (!signatures[0]?.[0]) return payload;
			signatures[0][0].signature[0] ^= 1;
			const records = new Map(message.customRecords);
			records.set(
				cmsg.ChannelRecordType.HtlcSigs,
				cmsg.encodeHtlcPartialSigs(signatures)
			);
			return native.message.encodeCommitmentSignedMessage({
				...message,
				customRecords: records
			});
		});
		const previous = p.bobChannel.getFullState().localCommitmentNumber;
		p.alice.addHtlc(
			p.id,
			100_000_000n,
			hash('bad-asset-signature'),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			assetRecords(f, 75n)
		);
		expect(p.bobChannel.getFullState().localCommitmentNumber).to.equal(
			previous
		);
		expect(
			p.bobChannel
				.getFullState()
				.auxiliaryState!.localCommitments.has(previous + 1n)
		).to.equal(false);
		expect(p.errors.length).to.be.greaterThan(0);
	});
});

describe('native funding asset identity validation', () => {
	it('refuses unrelated assets, mismatched metadata and unauthenticated group claims on restore', async () => {
		const f = await fixture(false);
		const output = {
			assetId: asset.assetId(f.fundingProof.asset),
			amount: f.fundingProof.asset.amount,
			proof: f.fundingProof
		};
		const encode = (channel: cmsg.OpenChannel): Buffer =>
			encodeNativeAssetFunding({
				channel,
				destination: f.destinations[0],
				stxo: false,
				spender: false
			});
		const other = proof.decodeProof(proof.encodeProof(f.fundingProof));
		other.asset.genesis.tag += '-unrelated';
		const second = {
			assetId: asset.assetId(other.asset),
			amount: other.asset.amount,
			proof: other
		};
		expect(() =>
			decodeNativeAssetFunding(
				encode({ fundedAssets: [output, second], decimalDisplay: 0 })
			)
		).to.throw('authenticated group');
		expect(() =>
			decodeNativeAssetFunding(
				encode({
					fundedAssets: [output],
					decimalDisplay: 0,
					groupKey: f.destinations[0].assetInternalKey
				})
			)
		).to.throw('declared group');
		expect(() =>
			decodeNativeAssetFunding(
				encode({
					fundedAssets: [{ ...output, amount: output.amount + 1n }],
					decimalDisplay: 0
				})
			)
		).to.throw('metadata');
	});
});
