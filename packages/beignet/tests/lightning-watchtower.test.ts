import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BeignetLightningStore } from '../src/lightning-store';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	lightning,
	proof,
	keys,
	encoding,
	tapscript,
	tapchannel,
	tapchannelmsg,
	tapfreighter
} from 'ts-tap';
import {
	finalizeNativeAssetSweep,
	nativeAssetInputKey
} from '../src/lightning-recovery';
import {
	NativeAssetChannelProvider,
	encodeNativeAssetFunding
} from '../src/lightning-channel';
import {
	ASSET_TOWER_ACK,
	NativeAssetWatchtowerClient,
	NativeAssetWatchtowerServer
} from '../src/lightning-watchtower';
import { AssetTowerSponsor } from '../src/lightning-tower-sponsor';
import { NativeAssetRecoveryService } from '../src/lightning-recovery-service';
import { fixture, keySet, publicKey, hash } from './native-channel-fixture';

const chainHash = native.watchtower.chainHashForNetwork(
	bitcoin.networks.regtest
);
const clientPeer = publicKey(hash('tower-client')),
	serverPeer = publicKey(hash('tower-server'));
const links = () => {
	const listeners = [
		new Set<(m: lightning.PeerMessage) => void>(),
		new Set<(m: lightning.PeerMessage) => void>()
	];
	let dropAcks = false;
	const transports = [0, 1].map((side) => ({
		send(message: lightning.PeerMessage): void {
			if (dropAcks && message.type === ASSET_TOWER_ACK) return;
			for (const listener of listeners[1 - side])
				listener({ ...message, peer: side === 0 ? clientPeer : serverPeer });
		},
		subscribe(listener: (m: lightning.PeerMessage) => void): () => void {
			listeners[side].add(listener);
			return () => {
				listeners[side].delete(listener);
			};
		}
	}));
	return {
		client: transports[0],
		server: transports[1],
		dropAcks: (value: boolean): void => {
			dropAcks = value;
		}
	};
};
const packageFixture = async (lowValue = false) => {
	const f = await fixture(true),
		ours = keySet(1),
		theirs = keySet(2);
	const points = (k: Buffer[]) => ({
		fundingPubkey: publicKey(k[0]),
		revocationBasepoint: publicKey(k[1]),
		paymentBasepoint: publicKey(k[2]),
		delayedPaymentBasepoint: publicKey(k[3]),
		htlcBasepoint: publicKey(k[4]),
		firstPerCommitmentPoint: publicKey(hash('point'))
	});
	const state = native.channel.createOpenerState({
		temporaryChannelId: hash('tower-channel'),
		fundingSatoshis: 2_000_000n,
		pushMsat: 500_000_000n,
		localConfig: { ...native.channel.DEFAULT_CHANNEL_CONFIG },
		localBasepoints: points(ours),
		localPerCommitmentSeed: hash('tower-local-seed')
	});
	state.channelId = hash('tower-channel-id');
	if (lowValue) {
		state.localConfig.dustLimitSatoshis = 330n;
		state.remoteConfig.dustLimitSatoshis = 330n;
		state.remoteBalanceMsat = 355_000n;
		state.localBalanceMsat = 1_999_645_000n;
	}
	state.fundingTxid = proof.txid(f.signedAnchor);
	state.fundingOutputIndex = 0;
	state.remoteBasepoints = points(theirs);
	state.localCommitmentNumber = 1n;
	state.remoteCommitmentNumber = 1n;
	const secret = native.keys.generateFromSeed(
		hash('tower-remote-seed'),
		native.keys.MAX_INDEX
	);
	state.shaChainStore.addSecret(native.keys.MAX_INDEX, secret);
	const flags = native.features.FeatureFlags.empty();
	flags.setCompulsory(native.features.Feature.OPTION_TAPROOT_OVERLAY);
	state.channelType = flags.toBuffer();
	native.channel.applyAuxiliaryFunding(state, {
		temporaryChannelId: state.temporaryChannelId,
		fundingTaprootMerkleRoot: f.fundingRoot,
		channelData: encodeNativeAssetFunding({
			channel: {
				fundedAssets: [
					{
						assetId: asset.assetId(f.fundingProof.asset),
						amount: 1000n,
						proof: f.fundingProof
					}
				],
				decimalDisplay: 0
			},
			destination: f.destinations[0],
			stxo: true,
			spender: true
		}),
		localBalance: 900n,
		remoteBalance: 100n
	});
	state.auxiliaryProvider = new NativeAssetChannelProvider('taprt');
	const built = native.channel.buildRemoteCommitment(
		state,
		native.keys.perCommitmentPointFromSecret(secret),
		0n
	);
	state.auxiliaryState!.remoteCommitments.set(0n, built.auxiliary!);
	const parent = built.result.tx;
	const buildWithReveal = (revealedSecret?: Buffer) =>
		native.watchtower.buildAuxiliaryJusticePackage({
			state,
			revokedTransaction: parent.toBuffer(),
			destinationScript: bitcoin.payments.p2wpkh({ pubkey: publicKey(ours[2]) })
				.output!,
			feeRates: [1, 2],
			revocationBasepointSecret: ours[1],
			paymentBasepointSecret: ours[2],
			network: bitcoin.networks.regtest,
			revealedSecret
		});
	const build = () => buildWithReveal();
	return { f, state, parent, build, buildWithReveal, secret };
};

describe('Native asset external watchtower', () => {
	it('demonstrates why sponsor signatures must commit to the complete output set', async () => {
		const { f, build, parent, secret } = await packageFixture(true);
		const value = build();
		const sweep = value.sweeps.find((entry) => !!entry.feeSponsorship)!;
		const template = bitcoin.Transaction.fromHex(sweep.transaction);
		expect(template.ins[0].witness[0][64]).to.equal(0x81);
		const previous = parent.outs[template.ins[0].index];
		const witness = template.ins[0].witness;
		expect(witness).to.have.length(3);
		const leaf = tapscript.tapLeafHash(witness[1], witness[2][0] & 0xfe);
		const ours = keySet(1)[1];
		const revocation = native.keys.deriveRevocationPrivkey(
			ours,
			secret,
			publicKey(ours),
			publicKey(secret)
		);
		expect(
			bitcoin.script
				.decompile(witness[1])!
				.some(
					(item) =>
						Buffer.isBuffer(item) &&
						item.equals(publicKey(revocation).subarray(1))
				)
		).to.equal(true);
		const unsafeDigest = template.hashForWitnessV1(
			0,
			[previous.script],
			[previous.value],
			0x83,
			leaf
		);
		const unsafeSignature = Buffer.from(
			keys.ecc.signSchnorr(unsafeDigest, revocation)
		);
		expect(
			keys.ecc.verifySchnorr(
				unsafeDigest,
				publicKey(revocation).subarray(1),
				unsafeSignature
			)
		).to.equal(true);
		const feeSecret = hash('malicious-tower-fee'),
			feePublic = publicKey(feeSecret);
		const feePrevious = new bitcoin.Transaction();
		feePrevious.addInput(hash('malicious-tower-fee-parent'), 0);
		feePrevious.addOutput(
			bitcoin.payments.p2wpkh({ pubkey: feePublic }).output!,
			1000
		);
		const changed = template.clone();
		changed.ins[0].witness[0] = Buffer.concat([
			unsafeSignature,
			Buffer.from([0x83])
		]);
		changed.addInput(feePrevious.getHash(), 0, 0xfffffffd);
		changed.addOutput(
			Buffer.from(
				'5120' +
					publicKey(hash('unknown-tower-output')).subarray(1).toString('hex'),
				'hex'
			),
			330
		);
		const changedDigest = changed.hashForWitnessV1(
			0,
			[previous.script, feePrevious.outs[0].script],
			[previous.value, 1000],
			0x83,
			leaf
		);
		expect(changedDigest.equals(unsafeDigest)).to.equal(true);
		const feeDigest = changed.hashForWitnessV0(
			1,
			bitcoin.payments.p2pkh({ pubkey: feePublic }).output!,
			1000,
			bitcoin.Transaction.SIGHASH_ALL
		);
		changed.setWitness(1, [
			bitcoin.script.signature.encode(
				Buffer.from(keys.ecc.sign(feeDigest, feeSecret)),
				bitcoin.Transaction.SIGHASH_ALL
			),
			feePublic
		]);
		expect(
			keys.ecc.verify(
				feeDigest,
				feePublic,
				bitcoin.script.signature.decode(changed.ins[1].witness[0]).signature
			)
		).to.equal(true);
		const confirm = async (
			tx: bitcoin.Transaction
		): Promise<proof.AnchorBlock> => {
			const transaction = proof.decodeTx(tx.toBuffer());
			await f.env.wallet.broadcast(transaction);
			return f.env.chain.waitForConfirmation(transaction);
		};
		const commitment = tapchannel.reanchorCommitment(
			tapchannelmsg.decodeCommitment(Buffer.from(value.commitmentData, 'hex')),
			proof.decodeTx(parent.toBuffer()),
			await confirm(parent)
		);
		const histories = new Map<string, proof.File>();
		for (const output of [
			...commitment.localAssets,
			...commitment.remoteAssets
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
		let failure: unknown;
		try {
			await finalizeNativeAssetSweep({
				auxiliaryData: Buffer.from(sweep.auxiliaryData!, 'hex'),
				transaction: changed,
				block: await confirm(changed),
				inputFiles: histories,
				verifier: f.context
			});
		} catch (error) {
			failure = error;
		}
		expect(String(failure)).to.include(
			'ERR_TAPSEND_MISSING_INTERNAL_KEY: output 1'
		);
		const safeDigest = template.hashForWitnessV1(
			0,
			[previous.script],
			[previous.value],
			0x81,
			leaf
		);
		expect(
			changed
				.hashForWitnessV1(
					0,
					[previous.script, feePrevious.outs[0].script],
					[previous.value, 1000],
					0x81,
					leaf
				)
				.equals(safeDigest)
		).to.equal(false);
	});
	it('requires sponsor-aware acknowledgements and retains a funded low-value remedy through storage failure and tower restart', async () => {
		const { f, build, parent, state } = await packageFixture(true);
		const value = build(),
			wire = links();
		const sponsored = value.sweeps.find((sweep) => !!sweep.feeSponsorship)!;
		expect(sponsored).to.not.equal(undefined);
		const template = bitcoin.Transaction.fromHex(sponsored.transaction);
		expect(template.outs[0].value).to.equal(355);
		const serverStore = new lightning.MemoryLightningStore(),
			clientStore = new lightning.MemoryLightningStore();
		const failures: unknown[] = [],
			fundedBroadcasts: bitcoin.Transaction[] = [],
			renewals: string[] = [];
		const spent = new Set<number>();
		let selections = 0,
			unavailable = true,
			failWrites = false;
		let signerOffline = true,
			signingCalls = 0,
			released = 0;
		const feeSecret = hash('tower-sponsored-fee'),
			feePublic = publicKey(feeSecret);
		const feeScript = bitcoin.payments.p2wpkh({ pubkey: feePublic }).output!;
		const previous = new bitcoin.Transaction();
		previous.addInput(hash('tower-fee-input'), 0);
		previous.addOutput(feeScript, 1000);
		const input: native.channel.ISpliceWalletInput = {
			prevTx: previous.toBuffer(),
			prevOutputIndex: 0,
			value: 1000n,
			sequence: 0xfffffffd,
			confirmed: true,
			signWitness: (tx, index) => {
				signingCalls++;
				if (signerOffline) throw new Error('interrupted tower fee signer');
				const message = tx.hashForWitnessV0(
					index,
					bitcoin.payments.p2pkh({ pubkey: feePublic }).output!,
					1000,
					bitcoin.Transaction.SIGHASH_ALL
				);
				return [
					bitcoin.script.signature.encode(
						Buffer.from(keys.ecc.sign(message, feeSecret)),
						bitcoin.Transaction.SIGHASH_ALL
					),
					feePublic
				];
			}
		};
		const fundingProvider = {
			selectFeeBumpInputs: async () => {
				selections++;
				return { changeScript: feeScript, inputs: [input] };
			},
			restoreFeeBumpInputs: async (
				inputs: readonly {
					prevTx: Buffer;
					prevOutputIndex: number;
					sequence: number;
				}[]
			) => {
				expect(inputs).to.have.length(1);
				expect(inputs[0].prevTx.equals(input.prevTx)).to.equal(true);
				return [input];
			},
			pledgeTransactionInputs: async (raw: string) => {
				renewals.push(raw);
			},
			releaseInputPledges: async () => {
				released++;
			}
		};
		const transaction = serverStore.transaction.bind(serverStore);
		serverStore.transaction = (body) =>
			transaction((tx) =>
				body({
					...tx,
					put: (key, raw) => {
						if (
							failWrites &&
							key.includes('/sponsorship/') &&
							JSON.parse(raw).transaction
						)
							throw new Error('injected sponsored remedy write failure');
						tx.put(key, raw);
					}
				})
			);
		const options = {
			transport: wire.server,
			store: serverStore,
			chainHash,
			acceptClient: (peer: Buffer) => peer.equals(clientPeer),
			startHeight: 1,
			onError: (error: unknown) => {
				failures.push(error);
			},
			chain: {
				height: async () => 2,
				blockHash: async () => parent.getId(),
				blockTransactions: async (height: number) =>
					height === 1 ? [parent.toBuffer()] : [],
				isUnspent: async (_txid: string, index: number) => !spent.has(index),
				broadcast: async (raw: Buffer) => {
					const tx = bitcoin.Transaction.fromBuffer(raw);
					if (tx.ins.length > 1) {
						const saved = serverStore.transaction((store) =>
							store
								.keys('asset-tower-server/')
								.filter((key) => key.includes('/sponsorship/'))
								.map((key) => JSON.parse(store.get(key)!))
						);
						expect(
							saved.some(
								(record) =>
									record.transaction === tx.toHex() &&
									record.auxiliaryData === sponsored.auxiliaryData
							)
						).to.equal(true);
						if (unavailable) throw new Error('mempool temporarily unavailable');
						fundedBroadcasts.push(tx);
					}
					for (const spentInput of tx.ins)
						if (spentInput.hash.equals(parent.getHash()))
							spent.add(spentInput.index);
				}
			}
		};
		let server = new NativeAssetWatchtowerServer(options);
		const client = new NativeAssetWatchtowerClient({
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store: clientStore,
			chainHash,
			towers: [serverPeer]
		});
		try {
			client.backup(state.channelId!, parent.toBuffer());
			await client.flush();
			expect(client.getHealth()[0].acknowledged).to.equal(0);
			expect(
				failures.some((error) =>
					String(error).includes('sponsorship is unavailable')
				)
			).to.equal(true);
			const record = clientStore.transaction((store) =>
				JSON.parse(store.get(store.keys('asset-tower-client/')[0])!)
			);
			for (const oldVersion of [1, 2]) {
				wire.server.send({
					peer: clientPeer,
					type: ASSET_TOWER_ACK,
					payload: Buffer.concat([
						Buffer.from([oldVersion]),
						chainHash,
						Buffer.from(record.id, 'hex'),
						Buffer.from([0])
					])
				});
				expect(client.getHealth()[0].acknowledged).to.equal(0);
			}
			clientStore.transaction((store) => {
				const key = store.keys('asset-tower-client/')[0];
				const legacy = { ...record };
				delete legacy.sponsorshipMode;
				store.put(key, JSON.stringify(legacy));
			});
			expect(() => client.getHealth()).to.throw('Corrupt durable');
			clientStore.transaction((store) =>
				store.put(store.keys('asset-tower-client/')[0], JSON.stringify(record))
			);
			server.close();
			const sponsoredOptions = {
				...options,
				feeSponsorship: {
					fundingProvider,
					feeRatePerVbyte: 2,
					maxFeeSatoshis: 1000n,
					maxTotalFeeSatoshis: 2000n
				}
			};
			server = new NativeAssetWatchtowerServer(sponsoredOptions);
			await client.flush();
			expect(client.getHealth()[0].acknowledged).to.equal(1);
			client.close();
			await server.observe(parent.toBuffer(), 2);
			expect(
				failures.some((error) =>
					String(error).includes('interrupted tower fee signer')
				)
			).to.equal(true);
			expect(released).to.equal(0);
			server.close();
			expect(() => new NativeAssetWatchtowerServer(options)).to.throw(
				'require fee sponsorship'
			);
			server = new NativeAssetWatchtowerServer(sponsoredOptions);
			signerOffline = false;
			failWrites = true;
			await server.observe(parent.toBuffer(), 2);
			expect(fundedBroadcasts).to.have.length(0);
			expect(selections).to.equal(1);
			expect(
				failures.some((error) =>
					String(error).includes('sponsored remedy write failure')
				)
			).to.equal(true);
			failWrites = false;
			await server.poll();
			expect(selections).to.equal(1);
			expect(fundedBroadcasts).to.have.length(0);
			server.close();
			server = new NativeAssetWatchtowerServer(sponsoredOptions);
			unavailable = false;
			await server.poll();
			expect(selections).to.equal(1);
			expect(fundedBroadcasts).to.have.length(1);
			expect(signingCalls).to.equal(2);
			const funded = fundedBroadcasts[0];
			expect(funded.outs).to.deep.equal(template.outs);
			expect(funded.ins[0]).to.deep.equal(template.ins[0]);
			expect(renewals).to.include(funded.toHex());
			const confirm = async (
				tx: bitcoin.Transaction
			): Promise<proof.AnchorBlock> => {
				const core = proof.decodeTx(tx.toBuffer());
				await f.env.wallet.broadcast(core);
				return f.env.chain.waitForConfirmation(core);
			};
			const commitment = tapchannel.reanchorCommitment(
				tapchannelmsg.decodeCommitment(
					Buffer.from(value.commitmentData, 'hex')
				),
				proof.decodeTx(parent.toBuffer()),
				await confirm(parent)
			);
			const histories = new Map<string, proof.File>();
			for (const output of [
				...commitment.localAssets,
				...commitment.remoteAssets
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
			const recovered = await finalizeNativeAssetSweep({
				auxiliaryData: Buffer.from(sponsored.auxiliaryData!, 'hex'),
				transaction: funded,
				block: await confirm(funded),
				inputFiles: histories,
				verifier: f.context
			});
			expect(
				recovered.reduce(
					(sum, output) => sum + proof.fileLastProof(output.file).asset.amount,
					0n
				)
			).to.equal(100n);
			const recoveryStore = new lightning.MemoryLightningStore();
			const feeTransactions = new Map([
				[previous.getId(), proof.decodeTx(previous.toBuffer())]
			]);
			let monitor:
				| { trackedOutputs: native.chain.ITrackedOutput[] }
				| undefined;
			const recovery = new NativeAssetRecoveryService({
				store: recoveryStore,
				stores: tapfreighter.memoryFreighterStores(),
				verifier: f.context,
				node: {
					getRawChannel: () => ({ getFullState: () => state }),
					getChannelMonitorState: () => monitor
				},
				chain: {
					getTransaction: async (id: string) => feeTransactions.get(id)!
				}
			} as unknown as ConstructorParameters<
				typeof NativeAssetRecoveryService
			>[0]);
			await recovery.registerFunding(state.channelId!, [
				proof.encodeFile(f.history)
			]);
			recovery.registerJusticePackage(value);
			const matcher = recovery as unknown as {
				sponsoredPayload(
					id: string,
					transaction: proof.MsgTx
				): Promise<Buffer | undefined>;
			};
			const select = (tx: bitcoin.Transaction) =>
				matcher.sponsoredPayload(
					state.channelId!.toString('hex'),
					proof.decodeTx(tx.toBuffer())
				);
			expect((await select(funded))!.toString('hex')).to.equal(
				sponsored.auxiliaryData
			);
			const reordered = funded.clone();
			reordered.ins.reverse();
			const reorderedFeeDigest = reordered.hashForWitnessV0(
				0,
				bitcoin.payments.p2pkh({ pubkey: feePublic }).output!,
				1000,
				bitcoin.Transaction.SIGHASH_ALL
			);
			reordered.setWitness(0, [
				bitcoin.script.signature.encode(
					Buffer.from(keys.ecc.sign(reorderedFeeDigest, feeSecret)),
					bitcoin.Transaction.SIGHASH_ALL
				),
				feePublic
			]);
			expect((await select(reordered))!.toString('hex')).to.equal(
				sponsored.auxiliaryData
			);
			const assetWitness = template.ins[0].witness;
			const assetLeaf =
				assetWitness.length > 1
					? tapscript.tapLeafHash(
							assetWitness[assetWitness.length - 2],
							assetWitness[assetWitness.length - 1][0] & 0xfe
					  )
					: undefined;
			expect(
				reordered
					.hashForWitnessV1(
						1,
						[feeScript, parent.outs[template.ins[0].index].script],
						[1000, parent.outs[template.ins[0].index].value],
						0x81,
						assetLeaf
					)
					.equals(
						template.hashForWitnessV1(
							0,
							[parent.outs[template.ins[0].index].script],
							[parent.outs[template.ins[0].index].value],
							0x81,
							assetLeaf
						)
					)
			).to.equal(true);
			for (const mutation of [
				(tx: bitcoin.Transaction) => {
					tx.version++;
				},
				(tx: bitcoin.Transaction) => {
					tx.locktime++;
				},
				(tx: bitcoin.Transaction) => {
					tx.ins[0].sequence--;
				},
				(tx: bitcoin.Transaction) => {
					tx.ins[0].witness[0][0] ^= 1;
				},
				(tx: bitcoin.Transaction) => {
					tx.outs[0].value--;
				},
				(tx: bitcoin.Transaction) => {
					tx.addOutput(Buffer.from('5120' + '22'.repeat(32), 'hex'), 330);
				}
			]) {
				const changed = bitcoin.Transaction.fromHex(funded.toHex());
				mutation(changed);
				expect(await select(changed)).to.equal(undefined);
			}
			const taprootFee = bitcoin.Transaction.fromHex(previous.toHex());
			taprootFee.outs[0].script = bitcoin.payments.p2tr({
				internalPubkey: feePublic.subarray(1)
			}).output!;
			feeTransactions.set(
				taprootFee.getId(),
				proof.decodeTx(taprootFee.toBuffer())
			);
			const sponsoredByTaproot = bitcoin.Transaction.fromHex(funded.toHex());
			sponsoredByTaproot.ins[1].hash = taprootFee.getHash();
			const feeDigest = sponsoredByTaproot.hashForWitnessV1(
				1,
				[parent.outs[template.ins[0].index].script, taprootFee.outs[0].script],
				[parent.outs[template.ins[0].index].value, taprootFee.outs[0].value],
				0
			);
			const feeSignature = Buffer.from(
				keys.ecc.signSchnorr(
					feeDigest,
					native.script.tweakTaprootKeyPathPrivkey(feeSecret, Buffer.alloc(0))
				)
			);
			sponsoredByTaproot.setWitness(1, [feeSignature]);
			expect(
				keys.ecc.verifySchnorr(
					feeDigest,
					taprootFee.outs[0].script.subarray(2),
					feeSignature
				)
			).equal(true);
			expect((await select(sponsoredByTaproot))!.toString('hex')).equal(
				sponsored.auxiliaryData
			);
			const wrongFee = bitcoin.Transaction.fromHex(sponsoredByTaproot.toHex());
			wrongFee.ins[1].index = 999;
			let feeError: unknown;
			try {
				await select(wrongFee);
			} catch (error) {
				feeError = error;
			}
			expect(String(feeError)).include('authenticated transaction');
			const observer = recovery as unknown as {
				observe(
					id: Buffer,
					snapshot: native.channel.IChannelState
				): Promise<boolean>;
			};
			const ordinary = value.sweeps.find(
				(sweep) =>
					!sweep.feeSponsorship &&
					!!sweep.auxiliaryData &&
					bitcoin.Transaction.fromHex(sweep.transaction).ins.length === 1
			)!;
			for (const [winner, payload] of [
				[funded, sponsored.auxiliaryData!],
				[
					bitcoin.Transaction.fromHex(ordinary.transaction),
					ordinary.auxiliaryData!
				]
			] as const) {
				const local = bitcoin.Transaction.fromHex(winner.toHex());
				local.locktime++;
				feeTransactions.set(winner.getId(), proof.decodeTx(winner.toBuffer()));
				monitor = {
					trackedOutputs: [
						{
							txid: parent.getId(),
							outputIndex: winner.ins[0].index,
							amount: BigInt(parent.outs[winner.ins[0].index].value),
							outputType: native.chain.OutputType.TO_LOCAL,
							status: native.chain.OutputStatus.SPEND_CONFIRMED,
							confirmationHeight: 1,
							csvDelay: 0,
							sweepTxHex: local.toHex(),
							auxiliaryData: Buffer.from('unrelated local payload'),
							auxiliarySweepAttempts: {
								[local.getId()]: {
									transaction: local.toHex(),
									auxiliaryData: Buffer.from('unrelated local payload')
								}
							},
							resolutionTxid: winner.getId()
						} as native.chain.ITrackedOutput
					]
				};
				await observer.observe(state.channelId!, state);
				const saved = recoveryStore.transaction((store) =>
					JSON.parse(
						store.get(
							`native-recovery/v1/job/${state.channelId!.toString(
								'hex'
							)}/${winner.getId()}`
						)!
					)
				);
				expect(saved.customData).to.equal(payload);
				expect(saved.towerCandidate).to.equal(true);
			}
			const sourceKey = `native-recovery/v1/job/${state.channelId!.toString(
				'hex'
			)}/${template.getId()}`;
			recoveryStore.transaction((store) => {
				const job = JSON.parse(store.get(sourceKey)!);
				delete job.feeTemplate;
				store.put(sourceKey, JSON.stringify(job));
			});
			expect(
				await select(funded),
				'ordinary replacements still require their own archived payload'
			).to.equal(undefined);
			const oversizedPrevious = previous.clone();
			oversizedPrevious.outs[0].value = 20_000;
			let oversizedSigned = false,
				oversizedReleased = 0;
			const oversized = new AssetTowerSponsor(
				{
					fundingProvider: {
						...fundingProvider,
						selectFeeBumpInputs: async () => ({
							changeScript: feeScript,
							inputs: [
								{
									...input,
									prevTx: oversizedPrevious.toBuffer(),
									value: 20_000n,
									signWitness: () => {
										oversizedSigned = true;
										throw new Error('must not sign oversized fee coin');
									}
								}
							]
						}),
						releaseInputPledges: async () => {
							oversizedReleased++;
						}
					},
					feeRatePerVbyte: 2,
					maxFeeSatoshis: 1000n,
					maxTotalFeeSatoshis: 1000n
				},
				new lightning.MemoryLightningStore(),
				'oversized/',
				() => false
			);
			let oversizedFailure: unknown;
			try {
				await oversized.prepare(parent, sponsored, async () => true);
			} catch (error) {
				oversizedFailure = error;
			}
			expect(String(oversizedFailure)).to.include('no-change fee budget');
			expect(oversizedSigned).to.equal(false);
			expect(oversizedReleased).to.equal(1);
			const boundedStore = new lightning.MemoryLightningStore();
			const capped = new AssetTowerSponsor(
				{
					fundingProvider,
					feeRatePerVbyte: 2,
					maxFeeSatoshis: 1n,
					maxTotalFeeSatoshis: 1n
				},
				boundedStore,
				'fee/',
				() => false
			);
			let capError: unknown;
			try {
				await capped.prepare(parent, sponsored, async () => true);
			} catch (error) {
				capError = error;
			}
			expect(String(capError)).to.include('fee budget');
			expect(signingCalls).to.equal(2);
			expect(released).to.equal(1);
			expect(
				boundedStore.transaction((store) => store.keys('fee/'))
			).to.have.length(0);
			let stopped = false;
			let selected!: () => void;
			const selecting = new Promise<void>((resolve) => {
				selected = resolve;
			});
			let finishSelection!: (value: {
				inputs: native.channel.ISpliceWalletInput[];
				changeScript: Buffer;
			}) => void;
			const stoppedProvider = {
				...fundingProvider,
				selectFeeBumpInputs: () =>
					new Promise<{
						inputs: native.channel.ISpliceWalletInput[];
						changeScript: Buffer;
					}>((resolve) => {
						finishSelection = resolve;
						selected();
					})
			};
			const stopping = new AssetTowerSponsor(
				{
					fundingProvider: stoppedProvider,
					feeRatePerVbyte: 2,
					maxFeeSatoshis: 1000n,
					maxTotalFeeSatoshis: 1000n
				},
				boundedStore,
				'fee/',
				() => stopped
			);
			const pending = stopping.prepare(parent, sponsored, async () => true);
			await selecting;
			stopped = true;
			finishSelection({ inputs: [input], changeScript: feeScript });
			expect(await pending).to.equal(undefined);
			expect(signingCalls).to.equal(2);
			expect(released).to.equal(2);
			expect(
				boundedStore.transaction((store) => store.keys('fee/'))
			).to.have.length(0);
			server.close();
			const automaticStore = new lightning.MemoryLightningStore();
			const actions: string[] = [],
				automaticErrors: unknown[] = [],
				automaticBroadcasts: Buffer[] = [];
			let preparing = true;
			const automaticOptions = {
				...sponsoredOptions,
				store: automaticStore,
				onError: (error: unknown) => automaticErrors.push(error),
				feeSponsorship: {
					...sponsoredOptions.feeSponsorship,
					fundingProvider: {
						...fundingProvider,
						supportsFixedOutputFees: () => true,
						retireFixedOutputFeeAction: async (): Promise<void> => undefined,
						selectFeeBumpInputs: async (
							_target: bigint,
							_rate: number,
							opts?: native.node.IFeeBumpSelectionOpts & {
								fixedOutputs?: boolean;
								feeActionId?: string;
								maxFeeSatoshis?: bigint;
							}
						) => {
							expect(opts?.fixedOutputs).to.equal(true);
							expect(opts?.maxFeeSatoshis).to.equal(1000n);
							actions.push(opts!.feeActionId!);
							if (preparing)
								throw Object.assign(new Error('preparing fee coin'), {
									code: 'FEE_PREPARATION_PENDING',
									transactionId: previous.getId()
								});
							return {
								inputs: [input],
								changeScript: feeScript,
								maxFeeSatoshis: 1000n
							};
						}
					}
				},
				chain: {
					...options.chain,
					isUnspent: async () => true,
					broadcast: async (raw: Buffer) => {
						if (bitcoin.Transaction.fromBuffer(raw).ins.length > 1)
							automaticBroadcasts.push(raw);
					}
				}
			};
			server = new NativeAssetWatchtowerServer(automaticOptions);
			const automaticClient = new NativeAssetWatchtowerClient({
				node: { buildAuxiliaryJusticePackage: build },
				transport: wire.client,
				store: new lightning.MemoryLightningStore(),
				chainHash,
				towers: [serverPeer]
			});
			try {
				automaticClient.backup(state.channelId!, parent.toBuffer());
				await automaticClient.flush();
				await server.poll();
				expect(automaticBroadcasts).to.have.length(0);
				expect(automaticErrors).to.deep.equal([]);
				server.close();
				server = new NativeAssetWatchtowerServer(automaticOptions);
				preparing = false;
				await server.poll();
				expect(automaticBroadcasts).to.have.length(1);
				expect(automaticErrors).to.deep.equal([]);
				expect(actions).to.have.length(2);
				expect(actions[0]).to.equal(actions[1]);
				expect(actions[0]).to.match(/^asset-tower:[0-9a-f]{64}$/);
				expect(automaticClient.getHealth()[0].acknowledged).to.equal(1);
			} finally {
				automaticClient.close();
			}
		} finally {
			client.close();
			server.close();
		}
	});

	for (const fundingConflict of [false, true])
		it(`retires automatic fee actions only after canonical ${
			fundingConflict ? 'conflicting funding' : 'remedy source'
		} finality and retries cleanup through SQLite restart`, async () => {
			const { build, parent, state } = await packageFixture(true);
			const value = build(),
				sponsored = value.sweeps.find((sweep) => !!sweep.feeSponsorship)!;
			const winner = bitcoin.Transaction.fromHex(
				fundingConflict ? parent.toHex() : sponsored.transaction
			);
			if (fundingConflict) winner.outs[0].value--;
			const directory = fs.mkdtempSync(
				path.join(os.tmpdir(), 'tower-fee-finality-')
			);
			const file = path.join(directory, 'tower.sqlite');
			let storage = new native.storage.SqliteStorage(file);
			storage.open();
			let backend = new BeignetLightningStore(storage);
			let refuseRetirementWrite = false,
				refuseCleanup = true,
				hideWinner = false;
			const store: lightning.LightningStore = {
				transaction: (operation) =>
					backend.transaction((tx) =>
						operation({
							...tx,
							put: (key, raw) => {
								if (
									refuseRetirementWrite &&
									key.includes('/sponsorship/action/') &&
									JSON.parse(raw).retired
								)
									throw new Error('retirement write refused');
								tx.put(key, raw);
							}
						})
					)
			};
			const actions = () =>
				store.transaction((tx) =>
					tx
						.keys('asset-tower-server/')
						.filter((key) => key.includes('/sponsorship/action/'))
						.map((key) => JSON.parse(tx.get(key)!))
				);
			const charges = () =>
				store.transaction((tx) =>
					tx
						.keys('asset-tower-server/')
						.map((key) => tx.get(key)!)
						.filter((raw) => raw.startsWith('{'))
						.map((raw) => JSON.parse(raw))
						.filter((record) => record.version === 2 && record.reservedFee)
						.map((record) => record.reservedFee)
				);
			const selected: string[] = [],
				retired: string[] = [],
				failures: unknown[] = [];
			let tip = 2,
				branch = 0,
				winnerHeight: number | undefined,
				unspent = true;
			const wire = links();
			const options = {
				transport: wire.server,
				store,
				chainHash,
				startHeight: 1,
				acceptClient: (peer: Buffer) => peer.equals(clientPeer),
				onError: (error: unknown) => failures.push(error),
				feeSponsorship: {
					feeRatePerVbyte: 1,
					maxFeeSatoshis: 1000n,
					maxTotalFeeSatoshis: 1000n,
					fundingProvider: {
						supportsFixedOutputFees: () => true,
						selectFeeBumpInputs: async (
							_target: bigint,
							_rate: number,
							opts?: native.node.IFeeBumpSelectionOpts
						): Promise<never> => {
							selected.push(opts!.feeActionId!);
							expect(actions()[0].feeActionId).to.equal(opts!.feeActionId);
							throw Object.assign(new Error('preparation pending'), {
								code: 'FEE_PREPARATION_PENDING',
								transactionId: hash('fee-preparation').toString('hex')
							});
						},
						restoreFeeBumpInputs: async (): Promise<
							native.channel.ISpliceWalletInput[]
						> => {
							throw new Error('unused preparation must not sign');
						},
						pledgeTransactionInputs: async (): Promise<void> => undefined,
						retireFixedOutputFeeAction: async (id: string): Promise<void> => {
							expect(actions()[0].retired).to.equal(true);
							expect(actions()[0].complete).not.to.equal(true);
							retired.push(id);
							if (refuseCleanup) throw new Error('cleanup interrupted');
						}
					}
				},
				chain: {
					height: async () => tip,
					blockHash: async (height: number) =>
						hash(`retirement:${branch}:${height}`).toString('hex'),
					blockTransactions: async (height: number) =>
						height === 1 && !fundingConflict
							? [parent.toBuffer()]
							: height === winnerHeight && !hideWinner
							? [winner.toBuffer()]
							: [],
					isUnspent: async () => unspent,
					broadcast: async (): Promise<void> => undefined
				}
			};
			let server = new NativeAssetWatchtowerServer(options);
			const client = new NativeAssetWatchtowerClient({
				node: {
					buildAuxiliaryJusticePackage: () => ({
						...value,
						sweeps: [sponsored]
					})
				},
				transport: wire.client,
				store: new lightning.MemoryLightningStore(),
				chainHash,
				towers: [serverPeer]
			});
			try {
				client.backup(state.channelId!, parent.toBuffer());
				await client.flush();
				if (fundingConflict) await server.observe(parent.toBuffer());
				await server.poll();
				expect(selected).to.have.length(1);
				expect(failures).to.deep.equal([]);
				unspent = false;
				await server.observe(winner.toBuffer(), 1000);
				await server.poll();
				expect(retired).to.have.length(0);
				winnerHeight = 3;
				tip = 3;
				await server.poll();
				tip = 102;
				await server.poll();
				expect(retired).to.have.length(0);
				branch++;
				winnerHeight = undefined;
				tip = 103;
				await server.poll();
				server.close();
				storage.close();
				storage = new native.storage.SqliteStorage(file);
				storage.open();
				backend = new BeignetLightningStore(storage);
				server = new NativeAssetWatchtowerServer(options);
				await server.poll();
				expect(retired).to.have.length(0);
				winnerHeight = 4;
				branch++;
				await server.poll();
				expect(retired).to.have.length(0);
				tip = 104;
				const [savedKey, savedAction] = store.transaction((tx) => {
					const key = tx
						.keys('asset-tower-server/')
						.find((candidate) => candidate.includes('/sponsorship/action/'))!;
					return [key, tx.get(key)!];
				});
				for (const alteredKey of [false, true]) {
					const movedKey = savedKey + '0';
					store.transaction((tx) => {
						if (alteredKey) {
							tx.remove(savedKey);
							tx.put(movedKey, savedAction);
						} else
							tx.put(
								savedKey,
								JSON.stringify({
									...JSON.parse(savedAction),
									feeActionId:
										'asset-tower:' + hash('unrelated-action').toString('hex')
								})
							);
					});
					let mismatch: unknown;
					try {
						await server.poll();
					} catch (error) {
						mismatch = error;
					}
					expect(String(mismatch)).to.include(
						'Tower fee action identity changed'
					);
					expect(retired).to.have.length(0);
					store.transaction((tx) => {
						tx.remove(movedKey);
						tx.put(savedKey, savedAction);
					});
				}
				refuseRetirementWrite = true;
				let failed: unknown;
				try {
					await server.poll();
				} catch (error) {
					failed = error;
				}
				expect(String(failed)).to.include('retirement write refused');
				expect(retired).to.have.length(0);
				refuseRetirementWrite = false;
				try {
					await server.poll();
				} catch (error) {
					failed = error;
				}
				expect(String(failed)).to.include('cleanup interrupted');
				expect(retired).to.deep.equal([selected[0]]);
				expect(actions()[0].complete).not.to.equal(true);
				server.close();
				storage.close();
				storage = new native.storage.SqliteStorage(file);
				storage.open();
				backend = new BeignetLightningStore(storage);
				server = new NativeAssetWatchtowerServer(options);
				refuseCleanup = false;
				hideWinner = true;
				await server.poll();
				expect(retired).to.have.length(1);
				hideWinner = false;
				await server.poll();
				expect(retired).to.deep.equal([selected[0], selected[0]]);
				expect(actions()[0].complete).to.equal(true);
				expect(charges()).to.deep.equal(['1000']);
				await server.poll();
				expect(retired).to.have.length(2);
				expect(selected).to.have.length(1);
			} finally {
				client.close();
				server.close();
				storage.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});

	it('refuses a builder that changes the authenticated channel or breached parent before storing a backup', async () => {
		const { build, parent, state } = await packageFixture(),
			wire = links();
		const store = new lightning.MemoryLightningStore();
		const client = new NativeAssetWatchtowerClient({
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store,
			chainHash,
			towers: [serverPeer]
		});
		try {
			const value = build();
			expect(() =>
				client.backup(state.channelId!, parent.toBuffer(), () => ({
					...value,
					channelId: '11'.repeat(32)
				}))
			).to.throw('breach identity');
			const changed = parent.clone();
			changed.locktime++;
			expect(() =>
				client.backup(state.channelId!, parent.toBuffer(), () => ({
					...value,
					revokedTransaction: changed.toHex()
				}))
			).to.throw('breach identity');
			expect(
				store.transaction((tx) => tx.keys('asset-tower-client/'))
			).to.have.length(0);
		} finally {
			client.close();
		}
	});
	it('builds signed asset remedies and authenticates the breach-bound ciphertext', async () => {
		const { build, parent } = await packageFixture();
		const value = build(),
			blob = native.watchtower.encryptAuxiliaryJusticePackage(value);
		expect(
			native.watchtower.decryptAuxiliaryJusticePackage(blob, parent)
		).to.deep.equal(value);
		expect(value.sweeps.some((s) => !!s.auxiliaryData)).to.equal(true);
		for (const sweep of value.sweeps) {
			const tx = bitcoin.Transaction.fromHex(sweep.transaction);
			expect(tx.ins.every((i) => i.witness.length > 0)).to.equal(true);
			const scripts = tx.ins.map((i) => parent.outs[i.index].script),
				values = tx.ins.map((i) => parent.outs[i.index].value);
			for (let i = 0; i < tx.ins.length; i++) {
				const witness = tx.ins[i].witness,
					signature = witness[0];
				const hashType = signature.length === 65 ? signature[64] : 0;
				let pub = scripts[i].subarray(2),
					leaf: Buffer | undefined;
				if (witness.length > 1) {
					const script = witness[witness.length - 2],
						control = witness[witness.length - 1];
					leaf = tapscript.tapLeafHash(script, control[0] & 0xfe);
					let root = leaf;
					for (let j = 33; j < control.length; j += 32)
						root = tapscript.tapBranchHash(root, control.subarray(j, j + 32));
					const output = keys.tweakPubKey(
						control.subarray(1, 33),
						encoding.taggedHash('TapTweak', control.subarray(1, 33), root)
					);
					expect(output.subarray(1).equals(scripts[i].subarray(2))).to.equal(
						true
					);
					expect(output[0] & 1).to.equal(control[0] & 1);
					pub = bitcoin.script
						.decompile(script)!
						.filter((v): v is Buffer => Buffer.isBuffer(v) && v.length === 32)
						.slice(-1)[0]!;
				}
				const digest = tx.hashForWitnessV1(i, scripts, values, hashType, leaf);
				expect(
					keys.ecc.verifySchnorr(digest, pub, signature.subarray(0, 64))
				).to.equal(true);
			}
		}
		const tampered = Buffer.from(blob);
		tampered[tampered.length - 1] ^= 1;
		expect(() =>
			native.watchtower.decryptAuxiliaryJusticePackage(tampered, parent)
		).to.throw();
		const unrelated = parent.clone();
		unrelated.locktime++;
		expect(() =>
			native.watchtower.decryptAuxiliaryJusticePackage(blob, unrelated)
		).to.throw();
	});
	it('backs up an authenticated reveal before applying revocation without mutating live state', async () => {
		const { buildWithReveal, state, secret } = await packageFixture();
		state.shaChainStore = new native.keys.ShaChainStore();
		state.remoteCurrentPerCommitmentPoint =
			native.keys.perCommitmentPointFromSecret(secret);
		state.revokedHtlcSnapshots = new Map([
			[
				'0',
				[
					{
						id: 99n,
						paymentHash: hash('later-htlc'),
						amountMsat: 1000000n,
						cltvExpiry: 500,
						direction: native.channel.HtlcDirection.OFFERED
					}
				]
			]
		]);
		expect(buildWithReveal(secret).commitmentNumber).to.equal('0');
		expect(state.shaChainStore.getKnownCount()).to.equal(0n);
		expect(() => buildWithReveal(Buffer.alloc(32, 9))).to.throw(
			'signed commitment point'
		);
		expect(state.shaChainStore.getKnownCount()).to.equal(0n);
		state.auxiliaryState!.remoteCommitments.get(0n)!.htlcOutputIndexes =
			undefined;
		expect(() => buildWithReveal(secret)).to.throw(
			'persisted asset HTLC output map'
		);
	});
	it('rejects unauthorized peers and refuses an acknowledgement for corrupt durable ciphertext', async () => {
		const { build, parent, state } = await packageFixture(),
			wire = links();
		const serverStore = new lightning.MemoryLightningStore(),
			clientStore = new lightning.MemoryLightningStore(),
			failures: unknown[] = [];
		let accepted = false,
			asyncPolicy = true;
		const server = new NativeAssetWatchtowerServer({
			transport: wire.server,
			store: serverStore,
			chainHash,
			acceptClient: ((peer: Buffer) =>
				asyncPolicy
					? Promise.resolve(false)
					: accepted && peer.equals(clientPeer)) as unknown as (
				peer: Buffer
			) => boolean,
			startHeight: 1,
			onError: (error) => failures.push(error),
			chain: {
				height: async () => 1,
				blockTransactions: async () => [],
				isUnspent: async () => true,
				broadcast: async () => undefined
			}
		});
		const client = new NativeAssetWatchtowerClient({
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store: clientStore,
			chainHash,
			towers: [serverPeer]
		});
		try {
			client.backup(state.channelId!, parent.toBuffer());
			await client.flush();
			expect(
				serverStore.transaction((tx) => tx.keys('asset-tower-server/'))
			).to.have.length(0);
			asyncPolicy = false;
			await client.flush();
			expect(
				serverStore.transaction((tx) => tx.keys('asset-tower-server/'))
			).to.have.length(0);
			accepted = true;
			wire.dropAcks(true);
			await client.flush();
			const backup = serverStore.transaction((tx) => {
				const key = tx.keys('asset-tower-server/')[0];
				return { key, value: tx.get(key)! };
			});
			serverStore.transaction((tx) => {
				const value = JSON.parse(backup.value);
				value.blob = (value.blob[0] === '0' ? '1' : '0') + value.blob.slice(1);
				tx.put(backup.key, JSON.stringify(value));
			});
			wire.dropAcks(false);
			await client.flush();
			expect(client.getHealth()[0].acknowledged).to.equal(0);
			expect(
				failures.some((e) => String(e).includes('Corrupt durable'))
			).to.equal(true);
			serverStore.transaction((tx) => tx.put(backup.key, backup.value));
			await client.flush();
			expect(client.getHealth()[0].acknowledged).to.equal(1);
		} finally {
			client.close();
			server.close();
		}
	});
	it('replays a lost acknowledgement across client and tower restart and broadcasts while the client is offline', async () => {
		const { build, parent, state } = await packageFixture(),
			wire = links();
		const clientStore = new lightning.MemoryLightningStore(),
			serverStore = new lightning.MemoryLightningStore();
		const spent = new Set<number>(),
			broadcast: bitcoin.Transaction[] = [];
		const options = {
			transport: wire.server,
			store: serverStore,
			chainHash,
			acceptClient: (peer: Buffer) => peer.equals(clientPeer),
			startHeight: 1,
			chain: {
				height: async () => 2,
				blockTransactions: async (height: number) =>
					height === 1 ? [parent.toBuffer()] : [],
				isUnspent: async (_txid: string, index: number) => !spent.has(index),
				broadcast: async (raw: Buffer) => {
					const tx = bitcoin.Transaction.fromBuffer(raw);
					broadcast.push(tx);
					tx.ins.forEach((i) => spent.add(i.index));
				}
			}
		};
		let tower = new NativeAssetWatchtowerServer(options);
		const clientOptions = {
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store: clientStore,
			chainHash,
			towers: [serverPeer]
		};
		let client = new NativeAssetWatchtowerClient(clientOptions);
		wire.dropAcks(true);
		client.backup(state.channelId!, parent.toBuffer());
		await client.flush();
		expect(client.getHealth()[0].pending).to.equal(1);
		client.close();
		tower.close();
		wire.dropAcks(false);
		tower = new NativeAssetWatchtowerServer(options);
		client = new NativeAssetWatchtowerClient(clientOptions);
		await client.flush();
		expect(client.getHealth()[0].acknowledged).to.equal(1);
		client.close();
		await tower.poll();
		expect(broadcast.length).to.be.greaterThan(0);
		const first = broadcast.length;
		await tower.poll();
		expect(broadcast.length).to.equal(first);
		tower.close();
	});
	it('never acknowledges a backup that its durable store rejected', async () => {
		const { build, parent, state } = await packageFixture(),
			wire = links(),
			store = new lightning.MemoryLightningStore();
		const failures: unknown[] = [];
		const tower = new NativeAssetWatchtowerServer({
			transport: wire.server,
			store: {
				transaction: (operation) =>
					store.transaction((tx) =>
						operation({
							...tx,
							put: () => {
								throw new Error('disk failure');
							}
						})
					)
			},
			chainHash,
			acceptClient: () => true,
			startHeight: 1,
			onError: (error) => failures.push(error),
			chain: {
				height: async () => 1,
				blockTransactions: async () => [],
				isUnspent: async () => true,
				broadcast: async () => undefined
			}
		});
		const client = new NativeAssetWatchtowerClient({
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store: new lightning.MemoryLightningStore(),
			chainHash,
			towers: [serverPeer]
		});
		client.backup(state.channelId!, parent.toBuffer());
		await client.flush();
		expect(client.getHealth()[0].acknowledged).to.equal(0);
		expect(failures.length).to.be.greaterThan(0);
		client.close();
		tower.close();
	});
	it('uses durable hint indexes, catches late backups, and rescans the full range after a deep reorg', async () => {
		const { build, parent, state } = await packageFixture(),
			wire = links();
		let branch = 0,
			parentHeight = 5,
			spent = false;
		const reads: number[] = [],
			broadcasts: Buffer[] = [];
		const server = new NativeAssetWatchtowerServer({
			transport: wire.server,
			store: new lightning.MemoryLightningStore(),
			chainHash,
			acceptClient: (peer) => peer.equals(clientPeer),
			startHeight: 1,
			chain: {
				height: async () => 200,
				blockHash: async (height) =>
					hash(`branch:${branch}:${height}`).toString('hex'),
				blockTransactions: async (height) => {
					reads.push(height);
					return height === parentHeight ? [parent.toBuffer()] : [];
				},
				isUnspent: async () => !spent,
				broadcast: async (raw) => {
					broadcasts.push(raw);
					spent = true;
				}
			}
		});
		const client = new NativeAssetWatchtowerClient({
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store: new lightning.MemoryLightningStore(),
			chainHash,
			towers: [serverPeer]
		});
		try {
			await server.poll();
			expect(reads.length).to.equal(200);
			expect(broadcasts.length).to.equal(0);
			await server.poll();
			expect(reads.length).to.equal(200);
			client.backup(state.channelId!, parent.toBuffer());
			await client.flush();
			await server.poll();
			expect(broadcasts.length).to.equal(1);
			expect(reads[200]).to.equal(1);
			const scanned = reads.length;
			await server.poll();
			expect(reads.length).to.equal(scanned);
			branch++;
			parentHeight = 2;
			spent = false;
			reads.length = 0;
			await server.poll();
			expect(reads[0]).to.equal(1);
			expect(broadcasts.length).to.equal(2);
		} finally {
			client.close();
			server.close();
		}
	});
	it('does not broadcast after shutdown while an unspent lookup is pending', async () => {
		const { build, parent, state } = await packageFixture(),
			wire = links();
		let release!: () => void, started!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const lookup = new Promise<void>((resolve) => {
			started = resolve;
		});
		const broadcasts: Buffer[] = [];
		const tower = new NativeAssetWatchtowerServer({
			transport: wire.server,
			store: new lightning.MemoryLightningStore(),
			chainHash,
			acceptClient: (peer) => peer.equals(clientPeer),
			startHeight: 1,
			chain: {
				height: async () => 1,
				blockTransactions: async () => [],
				isUnspent: async () => {
					started();
					await barrier;
					return true;
				},
				broadcast: async (raw) => {
					broadcasts.push(raw);
				}
			}
		});
		const client = new NativeAssetWatchtowerClient({
			node: { buildAuxiliaryJusticePackage: build },
			transport: wire.client,
			store: new lightning.MemoryLightningStore(),
			chainHash,
			towers: [serverPeer]
		});
		try {
			client.backup(state.channelId!, parent.toBuffer());
			await client.flush();
			expect(client.getHealth()[0].acknowledged).to.equal(1);
			const pending = tower.observe(parent.toBuffer());
			await lookup;
			tower.close();
			release();
			expect(await pending).to.deep.equal([]);
			expect(broadcasts).to.deep.equal([]);
		} finally {
			release();
			client.close();
			tower.close();
		}
	});
});
