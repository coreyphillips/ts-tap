import { expect } from 'chai';
import * as native from 'beignet/lightning';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { encoding, tapchannelmsg } from 'ts-tap';
import { hash } from './native-channel-fixture';
import { setup } from './native-payment-fixture';

const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));

describe('Native asset sweep persistence barrier', function () {
	this.timeout(30_000);

	it('retains an exact wallet-funded HTLC claim across failed SQLite writes, retry and restart before publishing it', async () => {
		const secret = hash('sweep-persistence-fee-key');
		const publicKey = Buffer.from(ecc.pointFromScalar(secret, true)!);
		const changeScript = bitcoin.payments.p2wpkh({ pubkey: publicKey }).output!;
		const previous = new bitcoin.Transaction();
		previous.addInput(hash('sweep-persistence-fee-input'), 0);
		previous.addOutput(changeScript, 20_000);
		const walletInput: native.channel.ISpliceWalletInput = {
			prevTx: previous.toBuffer(),
			prevOutputIndex: 0,
			value: 20_000n,
			sequence: 0xfffffffd,
			confirmed: true,
			signWitness: (tx, index, value) => {
				const script = bitcoin.payments.p2pkh({ pubkey: publicKey }).output!;
				const signature = ecc.sign(
					tx.hashForWitnessV0(
						index,
						script,
						Number(value),
						bitcoin.Transaction.SIGHASH_ALL
					),
					secret
				);
				return [
					bitcoin.script.signature.encode(
						Buffer.from(signature),
						bitcoin.Transaction.SIGHASH_ALL
					),
					publicKey
				];
			}
		};
		let published = 0;
		const publicationErrors: string[] = [];
		let released = false;
		const renewals: string[] = [];
		const feeProvider = {
			supportsFixedOutputFees: () => true,
			selectFeeBumpInputs: async () => ({
				inputs: [walletInput],
				maxFeeSatoshis: 20_000n,
				changeScript
			}),
			pledgeTransactionInputs: async (transaction: string) => {
				renewals.push(transaction);
			},
			releaseInputPledges: async () => {
				released = true;
			}
		} as unknown as native.node.IFundingProvider;
		let armed = false;
		let funded: { transaction: string; auxiliaryData: Buffer } | undefined;
		const env: Awaited<ReturnType<typeof setup>> = await setup(
			100_000_000n,
			(node, index) => {
				if (index !== 1) return;

				node.on('broadcast:tx', (raw: Buffer) => {
					if (!armed) return;
					const transaction = bitcoin.Transaction.fromBuffer(raw);
					if (
						!transaction.ins.some((input) =>
							input.hash.equals(previous.getHash())
						)
					)
						return;
					const saved = env.stores[1].loadChainMonitor(
						env.channelId.toString('hex')
					);
					const attempt = saved?.trackedOutputs
						.flatMap((output) =>
							Object.entries(output.auxiliarySweepAttempts ?? {})
						)
						.find(([id]) => id === transaction.getId())?.[1];
					if (attempt?.transaction !== raw.toString('hex'))
						publicationErrors.push(
							'transaction was not committed before publication'
						);
					if (!funded || !attempt?.auxiliaryData?.equals(funded.auxiliaryData))
						publicationErrors.push(
							'proof payload was not committed before publication'
						);
					published++;
				});
			},
			(index) => (index === 1 ? { fundingProvider: feeProvider } : {})
		);
		try {
			for (const node of [env.alice, env.bob]) node.handleNewBlock(1000);
			const preimage = hash('sweep-persistence-preimage');
			const paymentHash = encoding.sha256(preimage);
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 25n,
				hold: true,
				paymentHash
			});
			await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(env.bob.listHoldInvoices()[0].state).to.equal('ACCEPTED');
			for (const [node, other] of [
				[env.alice, env.bob],
				[env.bob, env.alice]
			])
				node.getChannelManager().handlePeerDisconnected(other.getNodeId());
			const destination = Buffer.from('5120' + '22'.repeat(32), 'hex');
			const forced = env.alice
				.getChannelManager()
				.forceClose(env.channelId, destination, 1, bitcoin.networks.regtest);
			expect(forced.ok, forced.error).to.equal(true);
			const action = forced.actions.find(
				(candidate) =>
					candidate.type === native.channel.ChannelActionType.BROADCAST_TX
			) as { tx: Buffer };
			const commitment = bitcoin.Transaction.fromBuffer(action.tx);
			for (const node of [env.alice, env.bob])
				node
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
			const store = env.stores[1];
			const save = store.saveChainMonitor.bind(store);
			let refuse = true;
			let failedWrites = 0;
			store.saveChainMonitor = (id, state): void => {
				const attempt = state.trackedOutputs
					.flatMap((output) =>
						Object.values(output.auxiliarySweepAttempts ?? {})
					)
					.find((candidate) =>
						bitcoin.Transaction.fromHex(candidate.transaction).ins.some(
							(input) => input.hash.equals(previous.getHash())
						)
					);
				if (attempt?.auxiliaryData) {
					funded ??= {
						transaction: attempt.transaction,
						auxiliaryData: Buffer.from(attempt.auxiliaryData)
					};
					if (refuse) {
						failedWrites++;
						throw new Error('injected asset sweep recovery write failure');
					}
				}
				save(id, state);
			};
			armed = true;
			expect(env.bob.settleHeldHtlc(paymentHash, preimage)).to.equal(false);
			env.bob.handleNewBlock(1002);
			for (let turn = 0; turn < 100 && failedWrites === 0; turn++) await tick();
			expect(
				failedWrites,
				JSON.stringify({
					errors: env.errors.map(
						(error) => (error as { message?: string }).message ?? String(error)
					),
					outputs: env.bob
						.getChannelManager()
						.getMonitor(env.channelId)!
						.getTrackedOutputs()
						.map((output) => ({
							type: output.outputType,
							amount: String(output.amount),
							feeFunding: output.auxiliaryFeeFunding,
							status: output.status,
							sweep: output.sweepTxHex?.slice(0, 40)
						}))
				})
			).to.be.greaterThan(0);
			expect(funded).to.not.equal(undefined);
			expect(published).to.equal(0);
			expect(publicationErrors).to.deep.equal([]);
			expect(
				released,
				'signed fee inputs remain reserved after persistence failure'
			).to.equal(false);
			const tx = bitcoin.Transaction.fromHex(funded!.transaction);
			expect(tx.ins).to.have.length(2);
			const resolution = tapchannelmsg.decodeContractResolution(
				funded!.auxiliaryData
			);
			expect(
				resolution.firstLevelSweepPackets
					.flatMap((packet) => packet.outputs)
					.reduce((total, output) => total + output.amount, 0n)
			).to.equal(25n);
			const decodedFeeSignature = bitcoin.script.signature.decode(
				tx.ins[1].witness[0]
			);
			const feeScript = bitcoin.payments.p2pkh({ pubkey: publicKey }).output!;
			expect(
				ecc.verify(
					tx.hashForWitnessV0(
						1,
						feeScript,
						20_000,
						bitcoin.Transaction.SIGHASH_ALL
					),
					publicKey,
					decodedFeeSignature.signature
				)
			).to.equal(true);
			expect(
				store
					.loadChainMonitor(env.channelId.toString('hex'))!
					.trackedOutputs.some(
						(output) => output.auxiliarySweepAttempts?.[tx.getId()]
					)
			).to.equal(false);
			refuse = false;
			env.bob.handleNewBlock(1008);
			for (let turn = 0; turn < 100 && published === 0; turn++) await tick();
			expect(published).to.be.greaterThan(0);
			expect(publicationErrors).to.deep.equal([]);
			const retained = store
				.loadChainMonitor(env.channelId.toString('hex'))!
				.trackedOutputs.flatMap((output) =>
					Object.entries(output.auxiliarySweepAttempts ?? {})
				)
				.find(([id]) => id === tx.getId())![1];
			expect(retained.transaction).to.equal(funded!.transaction);
			expect(retained.auxiliaryData!.equals(funded!.auxiliaryData)).to.equal(
				true
			);
			store.saveChainMonitor = save;
			renewals.length = 0;
			env.restart();
			await tick();
			expect(renewals).to.include(funded!.transaction);
			const restored = env.bob
				.getChannelManager()
				.getMonitor(env.channelId)!
				.getTrackedOutputs()
				.flatMap((output) =>
					Object.entries(output.auxiliarySweepAttempts ?? {})
				)
				.find(([id]) => id === tx.getId())![1];
			expect(restored.transaction).to.equal(funded!.transaction);
			expect(restored.auxiliaryData!.equals(funded!.auxiliaryData)).to.equal(
				true
			);
		} finally {
			env.close();
		}
	});
});
