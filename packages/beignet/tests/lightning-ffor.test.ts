import { expect } from 'chai';
import * as native from 'beignet/lightning';
import * as bitcoin from 'bitcoinjs-lib';
import {
	asset,
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg
} from 'ts-tap';
import { setup } from './native-payment-fixture';
import { hash } from './native-channel-fixture';
import { NativeAssetOfflineReceive } from '../src/lightning-offline';
import {
	finalizeNativeAssetSweep,
	nativeAssetInputKey
} from '../src/lightning-recovery';

const configure = (node: native.node.LightningNode): void => {
	const flags = native.features.FeatureFlags.empty();
	for (const bit of [
		native.features.Feature.OPTION_FF_RECEIVE,
		native.features.Feature.OPTION_FF_CONCURRENT,
		native.features.Feature.OPTION_FF_ASSET
	])
		flags.setOptional(bit);
	node.getChannelManager().setFforPeerFeatureSource(() => flags);
	node.getChannelManager().setFforSettlePolicy({
		enabled: true,
		acceptAssetTerms: (_id, terms) =>
			terms.priceNumerator === 1000n && terms.priceDenominator === 1n
	});
	node.handleNewBlock(1000);
};
const makeTerms = (
	assetId: Buffer,
	amounts = [25n, 25n]
): native.ffor.IFforAssetTerms => ({
	assetId,
	quoteId: hash('ffor-asset-fixed-quote'),
	priceNumerator: 1000n,
	priceDenominator: 1n,
	carrierMsat: 354000n,
	amounts,
	customRecords: amounts.map((amount) =>
		encoding.encodeTlvStreamSorted(
			[
				...lightning.htlcToCustomRecords({ balances: [{ assetId, amount }] })
			].map(([type, value]) => ({ type, value }))
		)
	)
});
const waitUntil = async (condition: () => boolean): Promise<void> => {
	const end = Date.now() + 5000;
	while (!condition() && Date.now() < end)
		await new Promise((resolve) => setTimeout(resolve, 10));
	expect(condition()).to.equal(true);
};
const confirmedCustodyInputs = async (
	env: Awaited<ReturnType<typeof setup>>,
	commitment: bitcoin.Transaction,
	commitmentData: Buffer
) => {
	const f = env.fundingFixture;
	const confirm = async (
		transaction: bitcoin.Transaction,
		height: number
	): Promise<proof.AnchorBlock> => {
		const tx = proof.decodeTx(transaction.toBuffer());
		f.env.chain.mineEmptyBlocks(
			height - (await f.env.chain.currentHeight()) - 1
		);
		await f.env.wallet.broadcast(tx);
		return f.env.chain.waitForConfirmation(tx);
	};
	const confirmedCommitment = tapchannel.reanchorCommitment(
		tapchannelmsg.decodeCommitment(commitmentData),
		proof.decodeTx(commitment.toBuffer()),
		await confirm(commitment, 1001)
	);
	const histories = new Map<string, proof.File>();
	for (const output of [
		...confirmedCommitment.localAssets,
		...confirmedCommitment.remoteAssets,
		...[...confirmedCommitment.incomingHtlcAssets.values()].flat(),
		...[...confirmedCommitment.outgoingHtlcAssets.values()].flat()
	]) {
		const history = proof.decodeFile(proof.encodeFile(f.history));
		proof.appendProof(history, output.proof);
		await proof.verifyFile(history, f.context);
		histories.set(
			nativeAssetInputKey({
				outPoint: proof.proofOutPoint(output.proof),
				id: asset.assetId(output.proof.asset),
				scriptKey: output.proof.asset.scriptKey
			}),
			history
		);
	}
	return { f, confirm, histories };
};
describe('Native asset offline receive custody', function () {
	this.timeout(60000);
	it('returns an unused asset voucher to the custodian after its confirmed timeout and preserves recovery proof custody through restart', async () => {
		const env = await setup(undefined, configure);
		try {
			const id = env.channelId.toString('hex');
			expect(
				env.bob.startFforEpoch(id, {
					assetTerms: {
						...makeTerms(env.assetId, [25n]),
						carrierMsat: 10_000_000n
					},
					voucherAmountsMsat: [25000n],
					minPaymentMsat: 1n,
					settlementDeadline: 1200,
					voucherExpiry: 2300,
					feeBaseMsat: 0,
					feeProportionalMillionths: 0,
					concurrent: true,
					concurrentVersion: 2
				}).ok
			).to.equal(true);
			env.alice.getChannelManager().handlePeerDisconnected(env.bob.getNodeId());
			env.bob.getChannelManager().handlePeerDisconnected(env.alice.getNodeId());
			const destination = Buffer.from('5120' + '22'.repeat(32), 'hex');
			const forced = env.bob
				.getChannelManager()
				.forceClose(env.channelId, destination, 1, bitcoin.networks.regtest);
			expect(forced.ok, forced.error).to.equal(true);
			const action = forced.actions.find(
				(candidate) =>
					candidate.type === native.channel.ChannelActionType.BROADCAST_TX
			) as { tx: Buffer };
			const commitment = bitcoin.Transaction.fromBuffer(action.tx);
			const holder = env.bob.getRawChannel(env.channelId)!.getFullState();
			const { f, confirm, histories } = await confirmedCustodyInputs(
				env,
				commitment,
				holder.auxiliaryState!.localCommitments.get(
					holder.localCommitmentNumber
				)!.customData
			);
			env.alice
				.getChannelManager()
				.handleFundingSpent(
					env.channelId,
					commitment,
					1001,
					destination,
					1,
					undefined,
					undefined,
					bitcoin.networks.regtest
				);
			const monitor = env.alice.getChannelManager().getMonitor(env.channelId)!;
			const output = monitor
				.getTrackedOutputs()
				.find(
					(candidate) =>
						candidate.outputType === native.chain.OutputType.OFFERED_HTLC
				)!;
			env.alice.handleNewBlock(1200);
			expect(output.maturityHeight).to.be.at.least(2300);
			expect(bitcoin.Transaction.fromHex(output.sweepTxHex!).locktime).to.equal(
				2300
			);
			expect(env.alice.getFforVoucherArchives(id)[0].chainResolutions).to.equal(
				undefined
			);
			env.alice.handleNewBlock(2301);
			expect(output.sweepTxHex, JSON.stringify(env.errors)).to.be.a('string');
			const claim = bitcoin.Transaction.fromHex(output.sweepTxHex!);
			expect(() =>
				bitcoin.payments.p2tr({
					output: output.witnessScript,
					witness: claim.ins[0].witness
				})
			).not.to.throw();
			const block = await confirm(claim, 2302);
			env.alice
				.getChannelManager()
				.handleOutputSpent(commitment.getId(), output.outputIndex, claim, 2302);
			env.alice.handleNewBlock(2302 + native.chain.IRREVOCABLE_DEPTH);
			const archive = env.alice.getFforVoucherArchives(id)[0];
			expect(archive.role).to.equal('S');
			expect(archive.chainResolutions).to.have.length(1);
			expect(archive.chainResolutions![0].preimage).to.equal(undefined);
			const recovered = await finalizeNativeAssetSweep({
				auxiliaryData: Buffer.from(
					archive.chainResolutions![0].auxiliaryData!,
					'hex'
				),
				transaction: claim,
				block,
				inputFiles: histories,
				verifier: f.context
			});
			expect(
				recovered.reduce((sum, item) => sum + item.proof.asset.amount, 0n)
			).to.equal(25n);
			env.restart();
			expect(env.alice.getFforVoucherArchives(id)[0]).to.deep.equal(archive);
		} finally {
			env.close();
		}
	});
	it('rejects changed custody assets, malformed value records and a custodian without an explicit price policy before collateral is signed', async () => {
		const env = await setup(undefined, configure);
		try {
			const base = {
				voucherAmountsMsat: [25000n],
				minPaymentMsat: 1n,
				settlementDeadline: 1200,
				voucherExpiry: 2300,
				feeBaseMsat: 0,
				feeProportionalMillionths: 0,
				concurrent: true,
				concurrentVersion: 2 as const
			};
			const terms = makeTerms(env.assetId, [25n]);
			const wrongAsset = env.bob.startFforEpoch(env.channelId.toString('hex'), {
				...base,
				assetTerms: { ...terms, assetId: Buffer.alloc(32, 55) }
			});
			expect(wrongAsset.ok).to.equal(false);
			const wrongValue = env.bob.startFforEpoch(env.channelId.toString('hex'), {
				...base,
				assetTerms: {
					...terms,
					customRecords: makeTerms(env.assetId, [24n]).customRecords
				}
			});
			expect(wrongValue.ok).to.equal(false);
			env.alice.getChannelManager().setFforSettlePolicy({ enabled: true });
			env.bob.startFforEpoch(env.channelId.toString('hex'), {
				...base,
				assetTerms: terms
			});
			expect(
				env.bob.getFforEpoch(env.channelId.toString('hex'))!.state
			).to.equal(native.ffor.FforState.ABORTED);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(900n);
			expect(
				env.bob.getRawChannel(env.channelId)!.getFullState().htlcs.size
			).to.equal(0);
		} finally {
			env.close();
		}
	});
	for (const ownCommitment of [false, true])
		it(`retains exact asset claim evidence and waits for final custody on ${
			ownCommitment ? 'local' : 'remote'
		} force close`, async () => {
			const env = await setup(undefined, configure);
			try {
				await env.openOrdinary(env.charlie, env.alice, 5);
				const id = env.channelId.toString('hex');
				const terms = {
					...makeTerms(env.assetId, [25n]),
					carrierMsat: 10_000_000n
				};
				expect(
					env.bob.startFforEpoch(id, {
						assetTerms: terms,
						voucherAmountsMsat: [25000n],
						minPaymentMsat: 1n,
						settlementDeadline: 1200,
						voucherExpiry: 2300,
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						concurrent: true,
						concurrentVersion: 2
					}).ok
				).to.equal(true);
				const invoice = env.bob.createFforVoucherInvoice(id, 1);
				env.alice
					.getChannelManager()
					.handlePeerDisconnected(env.bob.getNodeId());
				env.bob
					.getChannelManager()
					.handlePeerDisconnected(env.alice.getNodeId());
				const payment = env.charlie.sendPayment(invoice.bolt11);
				await waitUntil(
					() => payment.status !== native.node.PaymentStatus.PENDING
				);
				expect(payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
				expect(env.bob.fforAddPreimage(id, payment.preimage!).ok).to.equal(
					true
				);
				const destination = Buffer.from('5120' + '22'.repeat(32), 'hex');
				const forced = (ownCommitment ? env.bob : env.alice)
					.getChannelManager()
					.forceClose(env.channelId, destination, 1, bitcoin.networks.regtest);
				expect(forced.ok, forced.error).to.equal(true);
				const action = forced.actions.find(
					(candidate) =>
						candidate.type === native.channel.ChannelActionType.BROADCAST_TX
				) as { tx: Buffer };
				const commitment = bitcoin.Transaction.fromBuffer(action.tx);
				const holder = (ownCommitment ? env.bob : env.alice)
					.getChannelManager()
					.getChannel(env.channelId)!
					.getFullState();
				const commitmentData = holder.auxiliaryState!.localCommitments.get(
					holder.localCommitmentNumber
				)!.customData;
				const { f, confirm, histories } = await confirmedCustodyInputs(
					env,
					commitment,
					commitmentData
				);
				env.bob
					.getChannelManager()
					.handleFundingSpent(
						env.channelId,
						commitment,
						1001,
						destination,
						1,
						undefined,
						undefined,
						bitcoin.networks.regtest
					);
				env.bob.handleNewBlock(1003);
				const monitor = env.bob.getChannelManager().getMonitor(env.channelId)!;
				const output = monitor
					.getTrackedOutputs()
					.find(
						(candidate) =>
							candidate.outputType === native.chain.OutputType.RECEIVED_HTLC
					)!;
				expect(output.sweepTxHex, JSON.stringify(env.errors)).to.be.a('string');
				const claim = bitcoin.Transaction.fromHex(output.sweepTxHex!);
				const claimBlock = await confirm(claim, 1004);
				let finalClaim = claim,
					finalBlock = claimBlock;
				expect(() =>
					bitcoin.payments.p2tr({
						output: output.witnessScript,
						witness: claim.ins[0].witness
					})
				).not.to.throw();
				env.bob
					.getChannelManager()
					.handleOutputSpent(
						commitment.getId(),
						output.outputIndex,
						claim,
						1004
					);
				expect(output.receivedHtlcSpend, JSON.stringify(env.errors)).to.exist;
				expect(
					env.bob.getFforVoucherArchives(id)[0].chainObservations
				).to.have.length(1);
				env.bob.handleNewBlock(1004 + native.chain.IRREVOCABLE_DEPTH);
				if (ownCommitment) {
					expect(env.bob.getPayment(invoice.paymentHash)!.status).to.equal(
						native.node.PaymentStatus.PENDING
					);
					env.bob.handleNewBlock(1200);
					const delayed = monitor
						.getTrackedOutputs()
						.find(
							(candidate) =>
								candidate.txid === claim.getId() && candidate.isSecondLevelHtlc
						)!;
					expect(delayed.sweepTxHex).to.be.a('string');
					const sweep = bitcoin.Transaction.fromHex(delayed.sweepTxHex!);
					finalClaim = sweep;
					finalBlock = await confirm(sweep, 1201);
					env.bob
						.getChannelManager()
						.handleOutputSpent(claim.getId(), delayed.outputIndex, sweep, 1201);
					env.bob.handleNewBlock(1201 + native.chain.IRREVOCABLE_DEPTH);
				}
				const archive = env.bob.getFforVoucherArchives(id)[0];
				expect(archive.chainResolutions).to.have.length(1);
				const evidence = archive.chainResolutions![0];
				const recovered = await finalizeNativeAssetSweep({
					auxiliaryData: Buffer.from(
						ownCommitment
							? evidence.secondLevel!.auxiliaryData!
							: evidence.auxiliaryData!,
						'hex'
					),
					transaction: finalClaim,
					block: finalBlock,
					inputFiles: histories,
					verifier: f.context,
					...(ownCommitment
						? { secondLevelParent: { transaction: claim, block: claimBlock } }
						: {})
				});
				expect(
					recovered.reduce(
						(total, recoveredOutput) =>
							total + recoveredOutput.proof.asset.amount,
						0n
					)
				).to.equal(25n);
				expect(archive.chainResolutions![0].auxiliaryData).to.equal(
					output.auxiliarySweepAttempts![claim.getId()].auxiliaryData!.toString(
						'hex'
					)
				);
				expect(archive.chainResolutions![0].amountMsat).to.equal('10000000');
				expect(env.bob.getPayment(invoice.paymentHash)!.amountMsat).to.equal(
					25000n
				);
				expect(env.bob.getPayment(invoice.paymentHash)!.status).to.equal(
					native.node.PaymentStatus.COMPLETED
				);
				env.restart();
				expect(env.bob.getFforVoucherArchives(id)[0]).to.deep.equal(archive);
			} finally {
				env.close();
			}
		});
	it('precommits integer asset vouchers with independent Bitcoin carriers and restores the signed custody terms', async () => {
		const env = await setup(undefined, configure);
		try {
			for (const node of [env.alice, env.bob]) node.handleNewBlock(1000);
			const amounts = [25n, 25n];
			const assetTerms: native.ffor.IFforAssetTerms = {
				assetId: env.assetId,
				quoteId: hash('ffor-asset-fixed-quote'),
				priceNumerator: 1000n,
				priceDenominator: 1n,
				carrierMsat: 354000n,
				amounts,
				customRecords: amounts.map((amount) =>
					encoding.encodeTlvStreamSorted(
						[
							...lightning.htlcToCustomRecords({
								balances: [{ assetId: env.assetId, amount }]
							})
						].map(([type, value]) => ({ type, value }))
					)
				)
			};
			const result = env.bob.startFforEpoch(env.channelId.toString('hex'), {
				assetTerms,
				voucherAmountsMsat: amounts.map((amount) => amount * 1000n),
				minPaymentMsat: 1n,
				settlementDeadline: 1200,
				voucherExpiry: 2300,
				feeBaseMsat: 0,
				feeProportionalMillionths: 0,
				concurrent: true,
				concurrentVersion: 2
			});
			expect(result.ok, result.error ?? JSON.stringify(env.errors)).to.equal(
				true
			);
			expect(env.errors).to.deep.equal([]);
			expect(
				env.bob.getFforEpoch(env.channelId.toString('hex'))!.state
			).to.equal(native.ffor.FforState.ACTIVE);
			const state = env.bob.getRawChannel(env.channelId)!.getFullState();
			expect(
				[...state.htlcs.values()].map((htlc) => [
					htlc.amountMsat,
					htlc.auxiliaryAmount,
					htlc.fforVoucher
				])
			).to.deep.equal([
				[354000n, 25n, true],
				[354000n, 25n, true]
			]);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(850n);
			const encoded = native.ffor.encodeFforAssetTerms(
				env.bob.getFforEpoch(env.channelId.toString('hex'))!.params.assetTerms!
			);
			const serialized = native.storage.serializeChannelState(
				env.bob
					.getRawChannel(env.channelId)!
					.getFullState() as native.channel.IChannelState
			);
			serialized.ffor!.params.assetTerms = native.ffor
				.encodeFforAssetTerms({
					...assetTerms,
					quoteId: hash('changed-custody-quote')
				})
				.toString('hex');
			expect(() => native.storage.deserializeChannelState(serialized)).to.throw(
				'signed transcript'
			);
			env.restart();
			expect(
				native.ffor.encodeFforAssetTerms(
					env.bob.getFforEpoch(env.channelId.toString('hex'))!.params
						.assetTerms!
				)
			).to.deep.equal(encoded);
			expect(env.errors).to.deep.equal([]);
		} finally {
			env.close();
		}
	});
	it('settles an ordinary payer while the asset receiver is offline, then drains and credits exact assets after a full restart', async () => {
		const env = await setup(undefined, configure);
		try {
			await env.openOrdinary(env.charlie, env.alice, 5);
			const id = env.channelId.toString('hex');
			const started = env.bob.startFforEpoch(id, {
				assetTerms: makeTerms(env.assetId, [25n]),
				voucherAmountsMsat: [25000n],
				minPaymentMsat: 1n,
				settlementDeadline: 1200,
				voucherExpiry: 2300,
				feeBaseMsat: 0,
				feeProportionalMillionths: 0,
				concurrent: true,
				concurrentVersion: 2
			});
			expect(started.ok, started.error).to.equal(true);
			const invoice = env.bob.createFforVoucherInvoice(id, 1);
			env.alice.getChannelManager().handlePeerDisconnected(env.bob.getNodeId());
			env.bob.getChannelManager().handlePeerDisconnected(env.alice.getNodeId());
			const payment = env.charlie.sendPayment(invoice.bolt11);
			await waitUntil(
				() => payment.status !== native.node.PaymentStatus.PENDING
			);
			expect(payment.status, JSON.stringify(env.errors)).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(env.bob.getPayment(invoice.paymentHash)!.status).to.equal(
				native.node.PaymentStatus.PENDING
			);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(100n);
			env.restart();
			const closed = env.bob.closeFforEpoch(id);
			expect(closed.ok, closed.error ?? JSON.stringify(env.errors)).to.equal(
				true
			);
			expect(env.errors).to.deep.equal([]);
			await waitUntil(
				() => env.bob.getFforEpoch(id)!.state === native.ffor.FforState.CLOSED
			);
			expect(env.errors).to.deep.equal([]);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(125n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(875n);
			const received = env.bob.getPayment(invoice.paymentHash)!;
			expect(received.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(received.amountMsat).to.equal(25000n);
			const terms = native.ffor.decodeFforAssetTerms(
				Buffer.from(received.metadata!.fforAssetTerms, 'hex')
			);
			expect(terms.amounts).to.deep.equal([25n]);
			expect(terms.carrierMsat).to.equal(354000n);
			env.restart();
			expect(env.bob.getPayment(invoice.paymentHash)!.metadata).to.deep.equal(
				received.metadata
			);
		} finally {
			env.close();
		}
	});
	it('reserves both peer RFQ budgets before native custody, reconciles final receipts, and releases a refused unsigned book', async () => {
		const env = await setup(undefined, configure);
		const services = [0, 1].map(
			(index) =>
				new NativeAssetOfflineReceive({
					node: index ? env.bob : env.alice,
					payments: env.services[index],
					store: env.books[index],
					settlePolicy: { enabled: true }
				})
		);
		try {
			const request = {
				channelId: env.channelId,
				amounts: [25n],
				settlementDeadline: 1200,
				voucherExpiry: 2300
			};
			const started = await services[1].start(request);
			const peer = Buffer.from(env.alice.getNodeId(), 'hex');
			const row = env.services[1].quotes.get(peer, started.quote.request.id)!;
			expect(row.reservations).to.have.length(1);
			expect(row.reservations[0].state).to.equal('reserved');
			expect(row.reservations[0].assetAmount).to.equal('25');
			expect(row.reservations[0].milliSatoshi).to.equal('25000');
			const invoice = services[1].invoice(env.channelId, 1);
			await env.openOrdinary(env.charlie, env.alice, 5);
			env.alice.getChannelManager().handlePeerDisconnected(env.bob.getNodeId());
			env.bob.getChannelManager().handlePeerDisconnected(env.alice.getNodeId());
			const paid = env.charlie.sendPayment(invoice.bolt11);
			await waitUntil(() => paid.status !== native.node.PaymentStatus.PENDING);
			expect(paid.status).to.equal(native.node.PaymentStatus.COMPLETED);
			services.forEach((service) => service.close());
			env.restart();
			const resumed = [0, 1].map(
				(index) =>
					new NativeAssetOfflineReceive({
						node: index ? env.bob : env.alice,
						payments: env.services[index],
						store: env.books[index],
						settlePolicy: { enabled: true }
					})
			);
			services.splice(0, services.length, ...resumed);
			expect(env.bob.closeFforEpoch(env.channelId.toString('hex')).ok).to.equal(
				true
			);
			await waitUntil(
				() =>
					env.bob.getFforEpoch(env.channelId.toString('hex'))!.state ===
					native.ffor.FforState.CLOSED
			);
			services.forEach((service) => service.reconcile());
			expect(
				env.services[1].quotes.get(peer, started.quote.request.id)!
					.reservations[0].state
			).to.equal('settled');
			expect(
				env.services[0].quotes.get(
					Buffer.from(env.bob.getNodeId(), 'hex'),
					started.quote.request.id
				)!.reservations[0].state
			).to.equal('settled');
			let failed = false;
			try {
				await services[1].start({ ...request, voucherExpiry: 1201 });
			} catch {
				failed = true;
			}
			expect(failed).to.equal(true);
			const newQuotes = env.services[1].quotes
				.list()
				.filter(
					(quote) => quote.id !== started.quote.request.id.toString('hex')
				);
			expect(newQuotes).to.have.length(1);
			expect(newQuotes[0].reservations).to.have.length(0);
		} finally {
			services.forEach((service) => service.close());
			env.close();
		}
	});
});
