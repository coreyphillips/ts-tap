import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import { randomBytes } from 'crypto';
import {
	Wallet,
	Network,
	EAddressType,
	ECoinSelectPreference,
	createMemoryStorage,
	ok,
	err,
	IGetTransactions,
	TTxDetails
} from 'beignet';
import {
	Transaction,
	Psbt,
	address,
	networks,
	payments,
	script as bitcoinScript,
	crypto as bitcoinCrypto
} from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	asset,
	encoding,
	proof,
	tappsbt,
	tapgarden,
	tapsend,
	tapfreighter,
	courier,
	isTapError,
	WalletErrorCode,
	type TapErrorCode
} from 'ts-tap';
import {
	createBeignetAdapter,
	type BeignetAdapter,
	createBeignetMailbox,
	webSocketMailboxTransport,
	type MailboxSocket,
	BeignetKeys,
	BeignetWallet,
	BeignetChain,
	BeignetErrorCode,
	MemoryKeyIndexStore,
	buildInfo,
	tapKeyPath,
	unwrap
} from '../src';
import {
	fundingPrevoutScripts,
	unsignedFunding
} from '../src/lightning-funding-form';
import { FUNDED } from './lightning-fakes';

const mnemonic =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('Beignet adapter with an actual Wallet', function () {
	this.timeout(30000);
	let wallet: Wallet;
	let keys: BeignetKeys;
	let anchor: BeignetWallet;
	let previous: Map<string, Transaction>;
	let storage: ReturnType<typeof createMemoryStorage>;
	const setupWallet = async (addressType: EAddressType): Promise<void> => {
		storage = createMemoryStorage();
		wallet = unwrap(
			await Wallet.create({
				mnemonic,
				network: Network.regtest,
				addressType,
				storage,
				electrumOptions: { net, tls },
				remainOffline: true
			})
		);
		await wallet.refreshWallet({});
		keys = new BeignetKeys(wallet, new MemoryKeyIndexStore());
		anchor = new BeignetWallet(wallet, keys);
		previous = new Map();
		wallet.fetchTransactionDetails = async (
			id
		): ReturnType<Wallet['fetchTransactionDetails']> =>
			previous.has(id)
				? ok({ hex: previous.get(id)!.toHex() } as TTxDetails)
				: err('unknown tx');
		wallet.electrum.getTransactions = async ({
			txHashes
		}): ReturnType<Wallet['electrum']['getTransactions']> =>
			ok({
				error: false,
				id: 0,
				method: 'getTransactions',
				network: Network.regtest,
				data: txHashes.map(({ tx_hash }) => ({
					data: { tx_hash },
					result: { hex: previous.get(tx_hash)!.toHex() }
				}))
			} as IGetTransactions);
		const src = wallet.data.addressIndex[addressType];
		const tx = new Transaction();
		tx.addInput(Buffer.alloc(32, 8), 0);
		tx.addOutput(address.toOutputScript(src.address, networks.regtest), 100000);
		previous.set(tx.getId(), tx);
		unwrap(
			await wallet.updateData({
				utxos: [
					{ ...src, tx_hash: tx.getId(), tx_pos: 0, value: 100000, height: 1 }
				],
				balance: 100000
			})
		);
	};
	beforeEach(() => setupWallet(EAddressType.p2wpkh));
	afterEach(async () => {
		await wallet.stop();
	});
	it('reserves only wallet-owned Bitcoin prevouts for signing a splice', async () => {
		const coin = wallet.listUtxos()[0],
			tx = previous.get(coin.tx_hash)!;
		const input = {
			hash: tx.getHash(),
			index: coin.tx_pos,
			script: tx.outs[coin.tx_pos].script,
			value: BigInt(coin.value)
		};
		await expectRejected(
			anchor.reserveSpliceBitcoin('splice-test', [
				{ ...input, value: input.value + 1n }
			])
		);
		const staged = await anchor.reserveSpliceBitcoin('splice-test', [input]);
		const psbt = Psbt.fromBase64(staged);
		psbt.addOutput({ script: input.script, value: coin.value - 150 });
		const signed = await anchor.signTransferInputs(psbt.toBase64(), [0]);
		expect(signed.get(0)).have.length(2);
		expect(wallet.listFrozenUtxos()[0].freezeTag).equal(
			'ts-tap-fee:splice-test'
		);
		await anchor.releaseFunding('splice-test');
		expect(wallet.listFrozenUtxos()).have.length(0);
		async function expectRejected(p: Promise<unknown>): Promise<void> {
			let failed = false;
			try {
				await p;
			} catch {
				failed = true;
			}
			expect(failed).equal(true);
		}
	});
	it('uses a separate hardened namespace and advances persistent counters across adapters', async () => {
		const indexes = new MemoryKeyIndexStore();
		const first = new BeignetKeys(wallet, indexes);
		const second = new BeignetKeys(wallet, indexes);
		const a = await first.deriveNextKey(212);
		const b = await second.deriveNextKey(212);
		expect(a.locator.index).to.equal(0);
		expect(tapKeyPath(1, 212, 0, 1)).not.to.equal(tapKeyPath(1, 212, 0, 0));
		expect(b.locator.index).to.equal(1);
		const root = unwrap(await wallet.getBip32Interface());
		expect(
			a.pubKey.equals(root.derivePath(tapKeyPath(1, 212, 0)).publicKey)
		).to.equal(true);
		expect(
			a.pubKey.equals(root.derivePath("m/1017'/1'/212'/0").publicKey)
		).to.equal(false);
		expect(
			a.pubKey.equals(root.derivePath("m/1017'/1'/212'/0/0").publicKey)
		).to.equal(false);
	});
	it('reports no build info unless pack:release stamped the build', () => {
		expect(buildInfo()).to.equal(undefined);
	});
	it('refuses durable stores without their key index store', () => {
		const stores = tapfreighter.memoryFreighterStores();
		try {
			createBeignetAdapter(wallet, { stores });
			throw new Error('accepted');
		} catch (error) {
			expect(isTapError(error, BeignetErrorCode.Key)).to.equal(true);
		}
		const keyIndexes = new MemoryKeyIndexStore();
		const tap = createBeignetAdapter(wallet, { stores, keyIndexes });
		expect(tap.stores).to.equal(stores);
		expect(tap.keyIndexes).to.equal(keyIndexes);
	});
	it('gives the sats of each anchor of live assets by its outpoint, and tapLockedSats adds them up', async () => {
		const stores = tapfreighter.memoryFreighterStores();
		const tap = createBeignetAdapter(wallet, {
			stores,
			keyIndexes: new MemoryKeyIndexStore()
		});
		expect(await tap.tapAnchorValues()).to.deep.equal(new Map());
		expect(await tap.tapLockedSats()).to.equal(0n);
		// Two anchors: a mint output, and one whose output also carries the
		// Bitcoin of a side of a channel closed by force.
		const swept: proof.Proof = {
			...FUNDED,
			anchorTx: {
				...FUNDED.anchorTx,
				txOut: FUNDED.anchorTx.txOut.map((out) => ({
					...out,
					value: out.value + 330_000n
				}))
			}
		};
		const scriptKey = 'aa'.repeat(33);
		const views: tapgarden.UtxoView[] = [];
		const expected = new Map<string, bigint>();
		for (const held of [FUNDED, swept]) {
			const op = proof.proofOutPoint(held);
			const outPoint = `${Buffer.from(op.hash).reverse().toString('hex')}:${op.index}`;
			const assetId = asset.assetId(held.asset).toString('hex');
			await stores.proofs.putProofFile(
				assetId,
				scriptKey,
				proof.encodeFile(proof.newFile(0, [held])),
				outPoint
			);
			views.push({
				outPoint,
				assets: [
					{
						assetId,
						name: 'held',
						type: asset.AssetType.Normal,
						amount: held.asset.amount,
						scriptKey
					}
				]
			} as tapgarden.UtxoView);
			expected.set(outPoint, held.anchorTx.txOut[op.index].value);
		}
		tap.freighter.listUtxos = async (): Promise<tapgarden.UtxoView[]> => views;
		const values = await tap.tapAnchorValues();
		expect(values).to.deep.equal(expected);
		const [mint, closed] = [...values.values()];
		expect(closed - mint).to.equal(330_000n);
		expect(await tap.tapLockedSats()).to.equal(mint + closed);
		// An anchor with no stored proof is said, as tapLockedSats says it.
		views.push({ outPoint: `${'00'.repeat(32)}:0`, assets: views[0].assets });
		for (const read of [tap.tapAnchorValues, tap.tapLockedSats]) {
			const refused = await read().then(
				() => undefined,
				(error: unknown) => error
			);
			expect(isTapError(refused, BeignetErrorCode.Chain)).to.equal(true);
		}
	});
	it('runs the minter and freighter under a host lock', async () => {
		const scopes: string[] = [];
		const lock: tapgarden.FlowLock = (scope, fn) => {
			scopes.push(scope);
			return fn();
		};
		const tap = createBeignetAdapter(wallet, { lock });
		await tap.minter.queue({
			name: 'locked',
			type: asset.AssetType.Normal,
			amount: 1n
		});
		await tap.freighter.reconcile();
		expect(scopes).to.deep.equal(['mint:pending', 'wallet']);
	});
	it('does not overwrite a parcel or batch when rebuilt over the same stores with a fresh counter', async () => {
		const stores = tapfreighter.memoryFreighterStores();
		const rebuild = (): BeignetAdapter =>
			createBeignetAdapter(wallet, {
				stores,
				keyIndexes: new MemoryKeyIndexStore(),
				courier: () => ({
					deliverProof: async (): Promise<void> => undefined,
					receiveProof: async (): Promise<Buffer> => Buffer.alloc(0)
				})
			});
		const recipient = await createBeignetAdapter(
			wallet
		).freighter.createAddress({
			genesis: {
				firstPrevOut: { hash: Buffer.alloc(32, 1), index: 0 },
				tag: 'elsewhere',
				metaHash: Buffer.alloc(32),
				outputIndex: 0,
				type: asset.AssetType.Normal
			},
			amount: 10n,
			version: 1,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const send = { addresses: [recipient], feeRate: 1 };
		const first = rebuild();
		const parcel = await first.freighter.queueSend(send);
		const { batchId } = await first.minter.queue({
			name: 'first',
			type: asset.AssetType.Normal,
			amount: 1n
		});
		// Leave the batch in flight, so the next queue starts a new batch.
		wallet.broadcastTransaction = async (): ReturnType<
			Wallet['broadcastTransaction']
		> => err('offline');
		await first.minter.finalize({ feeRate: 1 }).catch(() => undefined);
		const parcelBefore = await stores.parcels.getParcel(parcel.id);
		const batchBefore = await stores.batches.getBatch(batchId);
		expect(batchBefore!.state).to.not.equal(tapgarden.BatchState.Pending);
		const second = rebuild();
		const rejects = async (
			pending: Promise<unknown>,
			code: TapErrorCode
		): Promise<void> => {
			try {
				await pending;
				throw new Error('accepted');
			} catch (error) {
				expect(isTapError(error, code), String(error)).to.equal(true);
			}
		};
		await rejects(
			second.freighter.queueSend(send),
			tapfreighter.TapfreighterErrorCode.KeyReused
		);
		await rejects(
			second.minter.queue({
				name: 'second',
				type: asset.AssetType.Normal,
				amount: 1n
			}),
			tapgarden.TapgardenErrorCode.KeyReused
		);
		expect(await stores.parcels.listParcels()).to.deep.equal([parcelBefore]);
		expect(await stores.batches.listBatches()).to.deep.equal([batchBefore]);
	});
	it('signs BIP86, script path and merkle-root virtual spends through the wallet', async () => {
		const key = await keys.deriveNextKey(212);
		const hash = Buffer.alloc(32, 4);
		for (const root of [undefined, Buffer.alloc(32, 7)]) {
			const signature = await keys.signVirtualTx({
				key,
				sigHash: hash,
				tapscriptRoot: root
			});
			const tweaked = ecc.xOnlyPointAddTweak(
				key.pubKey.subarray(1),
				encoding.taggedHash(
					'TapTweak',
					key.pubKey.subarray(1),
					root ?? Buffer.alloc(0)
				)
			)!;
			expect(ecc.verifySchnorr(hash, tweaked.xOnlyPubkey, signature)).to.equal(
				true
			);
		}
		const sig = await keys.signVirtualTx({
			key,
			sigHash: hash,
			leafScript: Buffer.from([0x51])
		});
		expect(ecc.verifySchnorr(hash, key.pubKey.subarray(1), sig)).to.equal(true);
	});
	it('funds and signs a mint with wallet inputs', async () => {
		const funded = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'test-mint'
		});
		const key = await keys.deriveNextKey(212);
		const script = payments.p2tr({
			internalPubkey: key.pubKey.subarray(1),
			network: networks.regtest
		}).output!;
		const psbt = await anchor.setAnchorScript(
			funded.psbt,
			funded.anchorOutputIndex,
			script
		);
		const tx = await anchor.signGenesis(psbt);
		expect(tx.txOut[0].pkScript.equals(script)).to.equal(true);
		expect(tx.txIn.every((i) => i.witness.length > 0)).to.equal(true);
	});
	it('funds and signs a mint at a fractional fee rate', async () => {
		for (const feeRate of [1.1, 2.5]) {
			await wallet.stop();
			await setupWallet(EAddressType.p2wpkh);
			const funded = await anchor.fundGenesis({
				anchorValue: 330n,
				feeRate,
				reservationId: `fractional-${feeRate}`
			});
			const tx = await anchor.signGenesis(funded.psbt);
			expect(tx.txOut[0].value).to.equal(330n);
			expect(tx.txIn.every((i) => i.witness.length > 0)).to.equal(true);
		}
	});
	it('funds a mint when the wallet selects no change and no padding is needed', async () => {
		const coin = [...previous.values()][0];
		coin.outs[0].value = 2300;
		previous.clear();
		previous.set(coin.getId(), coin);
		unwrap(
			await wallet.updateData({
				utxos: [
					{ ...wallet.data.utxos[0], tx_hash: coin.getId(), value: 2300 }
				],
				balance: 2300
			})
		);
		const funded = await anchor.fundGenesis({
			anchorValue: 2000n,
			feeRate: 1,
			reservationId: 'test-mint'
		});
		const signed = await anchor.signGenesis(funded.psbt);
		expect(signed.txOut).to.have.length(1);
		expect(signed.txOut[0].value).to.equal(2000n);
	});
	it('funds a mint from a P2TR wallet and preserves the change internal key', async () => {
		await wallet.stop();
		wallet = unwrap(
			await Wallet.create({
				mnemonic,
				network: Network.regtest,
				addressType: EAddressType.p2tr,
				storage: createMemoryStorage(),
				electrumOptions: { net, tls },
				remainOffline: true
			})
		);
		await wallet.refreshWallet({});
		keys = new BeignetKeys(wallet, new MemoryKeyIndexStore());
		anchor = new BeignetWallet(wallet, keys);
		const src = wallet.data.addressIndex.p2tr;
		const funding = new Transaction();
		funding.addInput(Buffer.alloc(32, 8), 0);
		funding.addOutput(
			address.toOutputScript(src.address, networks.regtest),
			100000
		);
		wallet.fetchTransactionDetails = async (): ReturnType<
			Wallet['fetchTransactionDetails']
		> => ok({ hex: funding.toHex() } as TTxDetails);
		unwrap(
			await wallet.updateData({
				utxos: [
					{
						...src,
						tx_hash: funding.getId(),
						tx_pos: 0,
						value: 100000,
						height: 1
					}
				],
				balance: 100000
			})
		);
		const funded = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'test-mint'
		});
		const decoded = Psbt.fromBase64(funded.psbt, { network: networks.regtest });
		expect(decoded.data.inputs[0].tapInternalKey).to.have.length(32);
		expect(funded.p2trOutputs).to.have.length(1);
		const change = funded.p2trOutputs[0];
		expect(
			payments
				.p2tr({
					internalPubkey: change.internalKey.subarray(1),
					network: networks.regtest
				})
				.output!.equals(decoded.txOutputs[change.outputIndex].script)
		).to.equal(true);
		const key = await keys.deriveNextKey(212);
		const script = payments.p2tr({
			internalPubkey: key.pubKey.subarray(1),
			network: networks.regtest
		}).output!;
		const tx = await anchor.signGenesis(
			await anchor.setAnchorScript(
				funded.psbt,
				funded.anchorOutputIndex,
				script
			)
		);
		const signed = Transaction.fromBuffer(proof.encodeTx(tx));
		expect(signed.ins[0].witness).to.have.length(1);
		const hash = signed.hashForWitnessV1(
			0,
			[funding.outs[0].script],
			[funding.outs[0].value],
			Transaction.SIGHASH_DEFAULT
		);
		expect(
			ecc.verifySchnorr(
				hash,
				funding.outs[0].script.subarray(2),
				signed.ins[0].witness[0]
			)
		).to.equal(true);
	});
	/** A 330 sat anchor at a TAP key of this wallet, and a template moving it to the same script. */
	const foreignAnchor = async (): Promise<{
		tx: Transaction;
		outputKey: Buffer;
		script: Buffer;
		tpl: tapsend.AnchorTemplate;
	}> => {
		const key = await keys.deriveNextKey(212);
		const root = Buffer.alloc(32, 22);
		const outputKey = Buffer.from(
			ecc.xOnlyPointAddTweak(
				key.pubKey.subarray(1),
				bitcoinCrypto.taggedHash(
					'TapTweak',
					Buffer.concat([key.pubKey.subarray(1), root])
				)
			)!.xOnlyPubkey
		);
		const script = payments.p2tr({
			pubkey: outputKey,
			network: networks.regtest
		}).output!;
		const tx = new Transaction();
		tx.addInput(Buffer.alloc(32, 9), 0);
		tx.addOutput(script, 330);
		previous.set(tx.getId(), tx);
		const [d, tr] = tappsbt.bip32DerivationFromKeyDesc(
			{ pubKey: key.pubKey, ...key.locator },
			1
		);
		const tpl: tapsend.AnchorTemplate = {
			tx: {
				version: 2,
				lockTime: 0,
				txIn: [
					{
						prevOut: { hash: tx.getHash(), index: 0 },
						sequence: 0xfffffffd,
						signatureScript: Buffer.alloc(0),
						witness: []
					}
				],
				txOut: [{ value: 330n, pkScript: script }]
			},
			inputs: [
				{
					prevOut: { hash: tx.getHash(), index: 0 },
					anchor: {
						value: 330n,
						pkScript: script,
						sigHashType: 0,
						internalKey: key.pubKey,
						merkleRoot: root,
						tapscriptSibling: Buffer.alloc(0),
						bip32Derivation: [d],
						trBip32Derivation: [tr]
					}
				}
			],
			outputs: [
				{
					internalKey: key.pubKey,
					bip32Derivation: [d],
					trBip32Derivation: [tr]
				}
			]
		};
		return { tx, outputKey, script, tpl };
	};
	for (const addressType of [
		EAddressType.p2wpkh,
		EAddressType.p2pkh,
		EAddressType.p2sh,
		EAddressType.p2tr
	]) {
		it(`funds a foreign anchor with ${addressType} fee inputs, signs its root, and protects it from ordinary sends`, async () => {
			if (addressType !== EAddressType.p2wpkh) {
				await wallet.stop();
				await setupWallet(addressType);
			}
			const { tx, outputKey, script, tpl } = await foreignAnchor();
			const point = `${tx.getId()}:0`;
			const src = wallet.data.addressIndex[addressType];
			unwrap(
				await wallet.updateData({
					utxos: [
						...wallet.data.utxos,
						{
							...src,
							address: address.fromOutputScript(script, networks.regtest),
							tx_hash: tx.getId(),
							tx_pos: 0,
							value: 330,
							height: 1
						}
					],
					balance: wallet.data.balance + 330
				})
			);
			await anchor.protectAnchor(point);
			expect(wallet.isUtxoFrozen({ txid: tx.getId(), vout: 0 })).to.equal(true);
			const funded = await anchor.fundTransfer(tpl, 1, 'test-transfer');
			const signed = await anchor.signTransfer(funded.psbt);
			const bitcoinTx = Transaction.fromBuffer(proof.encodeTx(signed));
			const psbt = Psbt.fromBase64(funded.psbt);
			const prevOutputs = psbt.data.inputs.map(
				(input, i) =>
					input.witnessUtxo ??
					Transaction.fromBuffer(input.nonWitnessUtxo!).outs[
						psbt.txInputs[i].index
					]
			);
			const hash = bitcoinTx.hashForWitnessV1(
				0,
				prevOutputs.map((o) => o.script),
				prevOutputs.map((o) => o.value),
				Transaction.SIGHASH_DEFAULT
			);
			expect(
				ecc.verifySchnorr(hash, outputKey, bitcoinTx.ins[0].witness[0])
			).to.equal(true);
			// The reported fee is what the inputs hold beyond the outputs. The
			// estimated size is the signed size, or at most a vbyte per input
			// above it for the longest signatures.
			expect(funded.fee).to.equal(
				BigInt(
					prevOutputs.reduce((sum, o) => sum + o.value, 0) -
						bitcoinTx.outs.reduce((sum, o) => sum + o.value, 0)
				)
			);
			const vsize = proof.txVsize(signed);
			expect(vsize).to.equal(bitcoinTx.virtualSize());
			expect(funded.vsize).to.be.at.least(vsize);
			expect(funded.vsize).to.be.at.most(vsize + bitcoinTx.ins.length);
			// The form the funding of an asset channel must take, on the PSBT
			// this wallet really makes: every input a native witness spend, so
			// the node can be shown the transaction without a witness.
			const refusal = (run: () => unknown): string | undefined => {
				try {
					run();
				} catch (error) {
					return (error as { code?: string }).code;
				}
				return undefined;
			};
			if (
				addressType === EAddressType.p2wpkh ||
				addressType === EAddressType.p2tr
			) {
				expect(
					fundingPrevoutScripts(funded.psbt, funded.template.tx.txIn).map(
						(spent) => spent.toString('hex')
					)
				).to.deep.equal(
					prevOutputs.map((o) => Buffer.from(o.script).toString('hex'))
				);
				const shown = unsignedFunding(signed, funded.psbt);
				expect(shown.prevoutScripts).to.have.length(signed.txIn.length);
				const stripped = proof.decodeTx(shown.transaction);
				expect(
					stripped.txIn.every(
						(input) => !input.witness.length && !input.signatureScript.length
					)
				).to.equal(true);
				// Signing changed nothing the peer's proofs commit to.
				expect(proof.txid(stripped).equals(proof.txid(signed))).to.equal(true);
			} else {
				// A legacy coin, or one wrapped in a script hash, pays the fee:
				// refused before anything is signed, and after.
				expect(
					refusal(() =>
						fundingPrevoutScripts(funded.psbt, funded.template.tx.txIn)
					)
				).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
				expect(refusal(() => unsignedFunding(signed, funded.psbt))).to.equal(
					'ERR_BEIGNET_LN_FUNDING_INPUTS'
				);
			}
			const feeInput = bitcoinTx.ins[1];
			if (addressType === EAddressType.p2tr) {
				const feeHash = bitcoinTx.hashForWitnessV1(
					1,
					prevOutputs.map((o) => o.script),
					prevOutputs.map((o) => o.value),
					Transaction.SIGHASH_DEFAULT
				);
				expect(
					ecc.verifySchnorr(
						feeHash,
						prevOutputs[1].script.subarray(2),
						feeInput.witness[0]
					)
				).to.equal(true);
			} else {
				const legacy = addressType === EAddressType.p2pkh;
				const payment = legacy
					? payments.p2pkh({ input: feeInput.script })
					: undefined;
				const publicKey = payment?.pubkey ?? feeInput.witness[1];
				const signature = bitcoinScript.signature.decode(
					payment?.signature ?? feeInput.witness[0]
				);
				const feeHash = legacy
					? bitcoinTx.hashForSignature(
							1,
							prevOutputs[1].script,
							signature.hashType
						)
					: bitcoinTx.hashForWitnessV0(
							1,
							payments.p2pkh({ pubkey: publicKey }).output!,
							prevOutputs[1].value,
							signature.hashType
						);
				expect(ecc.verify(feeHash, publicKey, signature.signature)).to.equal(
					true
				);
			}
			expect(
				proof.txid(signed).equals(proof.txid(funded.template.tx))
			).to.equal(
				addressType === EAddressType.p2wpkh || addressType === EAddressType.p2tr
			);
			expect(signed.txOut[0].pkScript.equals(script)).to.equal(true);
			expect(signed.txIn[0].prevOut.hash.equals(tx.getHash())).to.equal(true);
			await anchor.releaseFunding('test-transfer');
			const ordinary = unwrap(
				await wallet.buildPsbt({
					address: await wallet.getAddress(),
					amount: 1000,
					satsPerByte: 1
				})
			);
			expect(ordinary.inputs.some((i) => i.tx_hash === tx.getId())).to.equal(
				false
			);
			await anchor.releaseAnchor(point);
			expect(wallet.isUtxoFrozen({ txid: tx.getId(), vout: 0 })).to.equal(
				false
			);
		});
	}
	describe('the funding of a channel, from a wallet that holds coins of both kinds', () => {
		type Refusal = {
			code?: string;
			message?: string;
			details?: {
				eligibleSatoshis: bigint;
				neededSatoshis: bigint;
				otherSatoshis: bigint;
			};
		};
		const refusalOf = async (run: () => Promise<unknown>): Promise<Refusal> => {
			try {
				await run();
			} catch (error) {
				return error as Refusal;
			}
			return {};
		};
		/** A confirmed coin of this wallet, with the transaction that made it. */
		const coin = (script: Buffer, value: number, salt: number): string => {
			const tx = new Transaction();
			tx.addInput(Buffer.alloc(32, salt), 0);
			tx.addOutput(script, value);
			previous.set(tx.getId(), tx);
			return tx.getId();
		};
		/** Native witness coins of the values given, beside a large legacy coin. */
		const withLegacyCoin = async (
			witness: number[]
		): Promise<
			Awaited<ReturnType<typeof foreignAnchor>> & { legacy: string }
		> => {
			const made = await foreignAnchor();
			const src = wallet.data.addressIndex[EAddressType.p2wpkh];
			const p2pkh = payments.p2pkh({
				pubkey: Buffer.from(src.publicKey, 'hex'),
				network: networks.regtest
			});
			const legacy = coin(p2pkh.output!, 5_000_000, 0x40);
			unwrap(
				await wallet.updateData({
					utxos: [
						...witness.map((value, index) => ({
							...src,
							tx_hash: coin(
								address.toOutputScript(src.address, networks.regtest),
								value,
								0x30 + index
							),
							tx_pos: 0,
							value,
							height: 1
						})),
						{
							...src,
							address: p2pkh.address!,
							tx_hash: legacy,
							tx_pos: 0,
							value: 5_000_000,
							height: 1
						},
						{
							...src,
							address: address.fromOutputScript(made.script, networks.regtest),
							tx_hash: made.tx.getId(),
							tx_pos: 0,
							value: 330,
							height: 1
						}
					],
					balance: 5_000_330 + witness.reduce((sum, value) => sum + value, 0)
				})
			);
			await anchor.protectAnchor(`${made.tx.getId()}:0`);
			return { ...made, legacy };
		};
		const spent = (psbt: string): string[] =>
			Psbt.fromBase64(psbt).txInputs.map((input) =>
				Buffer.from(input.hash).reverse().toString('hex')
			);
		const display = (hash: Buffer): string =>
			Buffer.from(hash).reverse().toString('hex');
		/**
		 * P2WPKH coins of this wallet of the values and heights given (1 is
		 * confirmed, 0 is not, as the wallet lists a coin in the mempool),
		 * beside `made`'s anchor; their txids, in the order given.
		 */
		const holding = async (
			made: Awaited<ReturnType<typeof foreignAnchor>>,
			coins: readonly (readonly [value: number, height: number])[]
		): Promise<string[]> => {
			const src = wallet.data.addressIndex[EAddressType.p2wpkh];
			const own = address.toOutputScript(src.address, networks.regtest);
			const ids = coins.map(([value], index) => coin(own, value, 0x50 + index));
			unwrap(
				await wallet.updateData({
					utxos: [
						...coins.map(([value, height], index) => ({
							...src,
							tx_hash: ids[index],
							tx_pos: 0,
							value,
							height
						})),
						{
							...src,
							address: address.fromOutputScript(made.script, networks.regtest),
							tx_hash: made.tx.getId(),
							tx_pos: 0,
							value: 330,
							height: 1
						}
					],
					balance: 330 + coins.reduce((sum, [value]) => sum + value, 0)
				})
			);
			await anchor.protectAnchor(`${made.tx.getId()}:0`);
			return ids;
		};
		/** {@link holding}'s coins, and a template that pays `output` sats to the anchor's script. */
		const withCoins = async (
			coins: readonly (readonly [value: number, height: number])[],
			output = 330n
		): Promise<
			Awaited<ReturnType<typeof foreignAnchor>> & { ids: string[] }
		> => {
			const made = await foreignAnchor();
			made.tpl.tx.txOut[0].value = output;
			return { ...made, ids: await holding(made, coins) };
		};
		/** The wallet's coins a funding spends, the anchor left out, sorted. */
		const coinsOf = (psbt: string, made: { tx: Transaction }): string[] =>
			spent(psbt)
				.filter((id) => id !== made.tx.getId())
				.sort();
		const twelveSmall = Array.from({ length: 12 }, (): [number, number] => [
			20_000, 1
		]);

		it('takes native witness coins only, and leaves a larger legacy coin where it is', async () => {
			const { tpl, legacy } = await withLegacyCoin([100_000]);
			const funded = await anchor.fundTransfer(tpl, 1, 'channel-funding', {
				nativeWitnessOnly: true
			});
			expect(spent(funded.psbt)).to.not.include(legacy);
			// Every input says what it spends, and each is a witness program:
			// the form the node can be shown without a witness.
			expect(
				fundingPrevoutScripts(funded.psbt, funded.template.tx.txIn)
			).to.have.length(spent(funded.psbt).length);
			// Without the limit the same wallet may reach for any coin.
			await anchor.releaseFunding('channel-funding');
		});

		it('refuses when those coins do not suffice, and says what they hold, what is needed, and what is on the other coins', async () => {
			const { tpl } = await withLegacyCoin([400]);
			const refusal = await refusalOf(() =>
				anchor.fundTransfer(tpl, 1, 'channel-funding', {
					nativeWitnessOnly: true
				})
			);
			expect(refusal.code).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
			expect(refusal.details!.eligibleSatoshis).to.equal(400n);
			expect(refusal.details!.otherSatoshis).to.equal(5_000_000n);
			expect(refusal.details!.neededSatoshis > 400n).to.equal(true);
			expect(Object.keys(refusal.details!).sort()).to.deep.equal([
				'eligibleSatoshis',
				'neededSatoshis',
				'otherSatoshis'
			]);
			expect(refusal.message).to.include('400 sats');
			// Nothing was set aside for the funding that was refused: only
			// the anchor it was to spend is held, as it was before.
			expect(wallet.listFrozenUtxos().map((u) => u.value)).to.deep.equal([330]);
			// With no such coin at all, the same.
			const none = await withLegacyCoin([]);
			const empty = await refusalOf(() =>
				anchor.fundTransfer(none.tpl, 1, 'channel-funding-2', {
					nativeWitnessOnly: true
				})
			);
			expect(empty.code).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
			expect(empty.details!.eligibleSatoshis).to.equal(0n);
			expect(empty.details!.otherSatoshis).to.equal(5_000_000n);
		});

		it('spends a funding back from the coins it set aside only, and says in numbers when they do not hold the fee', async () => {
			const { tpl, legacy } = await withLegacyCoin([3000]);
			await anchor.fundTransfer(tpl, 1, 'stuck-both', {
				nativeWitnessOnly: true
			});
			const reserved = (): string[] =>
				wallet
					.listFrozenUtxos()
					.filter((u) => u.freezeTag?.includes('stuck-both'))
					.map((u) => u.tx_hash)
					.sort();
			const held = reserved();
			expect(held).to.have.length(1);
			const { transaction } = await anchor.reclaimFunding('stuck-both', 1);
			const inputs = transaction.txIn.map((input) =>
				display(input.prevOut.hash)
			);
			expect(inputs).to.deep.equal(held);
			expect(inputs).to.not.include(legacy);
			// At a rate those coins cannot pay, nothing else is reached for.
			const refusal = await refusalOf(() =>
				anchor.reclaimFunding('stuck-both', 5)
			);
			expect(refusal.code).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
			expect(refusal.details!.eligibleSatoshis).to.equal(3000n);
			expect(refusal.details!.neededSatoshis > 3000n).to.equal(true);
			expect(refusal.details!.otherSatoshis).to.equal(0n);
			expect(refusal.message).to.include('3000 sats');
			// The coins stay set aside: the funding may yet confirm.
			expect(reserved()).to.deep.equal(held);
			await anchor.releaseFunding('stuck-both');
		});

		// TF1 (G-A): which coins a channel's funding takes. Each runs at 2
		// sat/vB or more, where every engine prices a selection alike.
		describe('the coins it takes', () => {
			const frozen = (): string[] =>
				wallet
					.listFrozenUtxos()
					.map((u) => u.tx_hash)
					.sort();

			it('takes the fewest coins, largest first, under the default preference, so many small coins neither pass the fee cap nor are frozen or spent', async () => {
				expect(wallet.coinSelectPreference).to.equal(
					ECoinSelectPreference.consolidate
				);
				const made = await withCoins([...twelveSmall, [6_000_000, 1]]);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'fewest', {
					nativeWitnessOnly: true,
					maxFee: 1500n
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[12]]);
				expect(funded.fee !== undefined && funded.fee <= 1500n).to.equal(true);
				// Only the anchor and the one coin are held; the twelve are free.
				expect(frozen()).to.deep.equal([made.tx.getId(), made.ids[12]].sort());
			});

			it('takes one confirmed coin where one pays, with no fee cap: an open no longer consolidates the wallet', async () => {
				const made = await withCoins([
					[40_000, 1],
					[30_000, 1]
				]);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'one', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[0]]);
			});

			it('funds a channel largest first under the preference small too', async () => {
				wallet.updateCoinSelectPreference(ECoinSelectPreference.small);
				const made = await withCoins([...twelveSmall, [6_000_000, 1]]);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'small', {
					nativeWitnessOnly: true,
					maxFee: 1500n
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[12]]);
			});

			it('takes confirmed coins that pay before a larger unconfirmed coin', async () => {
				const made = await withCoins(
					[
						[40_000, 1],
						[30_000, 1],
						[6_000_000, 0]
					],
					60_000n
				);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'confirmed', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal(
					[made.ids[0], made.ids[1]].sort()
				);
			});

			it('takes unconfirmed coins, largest first, when the confirmed ones do not pay', async () => {
				const made = await withCoins(
					[
						[5_000, 1],
						[80_000, 0],
						[6_000_000, 0]
					],
					60_000n
				);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'short', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[2]]);
			});

			it('takes unconfirmed coins, largest first, when no coin is confirmed', async () => {
				const made = await withCoins(
					[
						[80_000, 0],
						[70_000, 0]
					],
					60_000n
				);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'none', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[0]]);
			});

			it("takes an unconfirmed coin when the confirmed ones pay only past the caller's fee cap", async () => {
				// The twelve pay the 200,000 with 11 inputs, about 1,785 sat.
				const made = await withCoins(
					[...twelveSmall, [6_000_000, 0]],
					200_000n
				);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'capped', {
					nativeWitnessOnly: true,
					maxFee: 1500n
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[12]]);
				expect(funded.fee !== undefined && funded.fee <= 1500n).to.equal(true);
				expect(frozen()).to.deep.equal([made.tx.getId(), made.ids[12]].sort());
			});

			it("takes an unconfirmed coin when the confirmed ones pay only past the adapter's own fee limit", async () => {
				const limited = new BeignetWallet(wallet, keys, { maxFee: 1500 });
				const made = await withCoins(
					[...twelveSmall, [6_000_000, 0]],
					200_000n
				);
				const funded = await limited.fundTransfer(made.tpl, 2, 'limited', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([made.ids[12]]);
				expect(funded.fee !== undefined && funded.fee <= 1500n).to.equal(true);
			});

			it('takes confirmed and unconfirmed coins together when only both pay', async () => {
				const made = await withCoins(
					[
						[15_000, 1],
						[10_000, 0]
					],
					20_000n
				);
				const funded = await anchor.fundTransfer(made.tpl, 2, 'both', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([...made.ids].sort());
			});

			it('stands by any other refusal of the confirmed coins: one frozen meanwhile is not passed over for an unconfirmed coin', async () => {
				const made = await withCoins([
					[40_000, 1],
					[6_000_000, 0]
				]);
				// Another owner freezes the confirmed coin after the funding read
				// the wallet's coins, while it asks for its change address.
				const changeAddress = wallet.getChangeAddress.bind(wallet);
				let frozenMeanwhile = false;
				wallet.getChangeAddress = (async (
					...args: Parameters<Wallet['getChangeAddress']>
				): ReturnType<Wallet['getChangeAddress']> => {
					if (!frozenMeanwhile) {
						frozenMeanwhile = true;
						unwrap(
							await wallet.freezeUtxoIfUnfrozen({
								txid: made.ids[0],
								vout: 0,
								tag: 'another-owner'
							})
						);
					}
					return changeAddress(...args);
				}) as Wallet['getChangeAddress'];
				const refusal = await refusalOf(() =>
					anchor.fundTransfer(made.tpl, 2, 'meanwhile', {
						nativeWitnessOnly: true
					})
				);
				expect(frozenMeanwhile).to.equal(true);
				expect(refusal.code).to.equal('ERR_BEIGNET_WALLET');
				expect(refusal.message).to.include('is frozen');
				// Nothing is set aside under the funding's tag.
				expect(
					wallet
						.listFrozenUtxos()
						.filter((u) => u.freezeTag?.includes('meanwhile'))
				).to.deep.equal([]);
			});

			/** Two coins, neither of which pays the 29,000-sat output at 20 sat/vB alone, reserved under `tag`. */
			const twoReserved = async (
				tag: string
			): Promise<Awaited<ReturnType<typeof withCoins>>> => {
				const made = await withCoins(
					[
						[31_000, 1],
						[30_000, 1]
					],
					29_000n
				);
				const first = await anchor.fundTransfer(made.tpl, 20, tag, {
					nativeWitnessOnly: true
				});
				expect(coinsOf(first.psbt, made)).to.deep.equal([...made.ids].sort());
				wallet.updateCoinSelectPreference(ECoinSelectPreference.large);
				return made;
			};

			it('spends every reserved coin on a retry that one of them pays, under the preference large', async () => {
				const made = await twoReserved('retry');
				// At 2 sat/vB the 31,000 coin alone pays the 29,000.
				const again = await anchor.fundTransfer(made.tpl, 2, 'retry', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(again.psbt, made)).to.deep.equal([...made.ids].sort());
			});

			it('spends every reserved coin on a reclaim that one of them pays, under the preference large', async () => {
				const made = await twoReserved('reclaim');
				const { transaction } = await anchor.reclaimFunding('reclaim', 2);
				expect(
					transaction.txIn.map((input) => display(input.prevOut.hash)).sort()
				).to.deep.equal([...made.ids].sort());
			});

			it("keeps the wallet's preference for a transfer that is no channel's funding", async () => {
				const made = await withCoins([
					[40_000, 1],
					[30_000, 1]
				]);
				// The default consolidate takes both, though each pays alone.
				const all = await anchor.fundTransfer(made.tpl, 2, 'ordinary');
				expect(coinsOf(all.psbt, made)).to.deep.equal([...made.ids].sort());
				// Under small, the smaller one, where large would take the other:
				// a retry from the two coins it reserved, as before.
				wallet.updateCoinSelectPreference(ECoinSelectPreference.small);
				const retried = await anchor.fundTransfer(made.tpl, 2, 'ordinary');
				expect(coinsOf(retried.psbt, made)).to.deep.equal([made.ids[1]]);
				await anchor.releaseFunding('ordinary');
				const one = await anchor.fundTransfer(made.tpl, 2, 'ordinary-small');
				expect(coinsOf(one.psbt, made)).to.deep.equal([made.ids[1]]);
			});

			it('funds from the one coin that pays, where its change would be 294 to 329 sat: the fee takes the change', async () => {
				const made = await foreignAnchor();
				made.tpl.tx.txOut[0].value = 100_000n;
				// What the selection asks for one P2WPKH input at 10 sat/vB: the
				// output and a change output.
				const src = wallet.data.addressIndex[EAddressType.p2wpkh];
				const probe = unwrap(
					wallet.transaction.autoCoinSelect({
						inputs: [
							{
								...src,
								tx_hash: '00'.repeat(32),
								tx_pos: 0,
								value: 1_000_000,
								height: 1
							}
						],
						outputs: [
							{
								address: address.fromOutputScript(
									made.script,
									networks.regtest
								),
								value: 100_000,
								index: 0
							}
						],
						changeAddress: src.address,
						satsPerByte: 10,
						coinSelectPreference: ECoinSelectPreference.large
					})
				);
				expect(probe.inputs).to.have.length(1);
				// Coin A pays the output, that fee and the 600 sat extra fee less
				// the 330 sat anchor, and leaves 300 sat: a change P2WPKH relays,
				// below the 330 the funding keeps for a change.
				const a = 100_000 + 270 + Math.ceil(probe.fee) + 300;
				const ids = await holding(made, [
					[a, 1],
					[50_000, 1]
				]);
				const funded = await anchor.fundTransfer(made.tpl, 10, 'small-change', {
					nativeWitnessOnly: true
				});
				// Not refused ERR_BEIGNET_LN_FUNDING_INPUTS, and coin B stays free.
				expect(coinsOf(funded.psbt, made)).to.deep.equal([ids[0]]);
				// The template's output alone: the 300 sat went to the fee.
				expect(Psbt.fromBase64(funded.psbt).txOutputs).to.have.length(1);
				expect(funded.fee).to.equal(BigInt(a + 330 - 100_000));
			});

			it("pays the anchors' extra fee from a further coin, where the coin that pays the outputs leaves too little", async () => {
				const made = await foreignAnchor();
				made.tpl.tx.txOut[0].value = 100_000n;
				// What the selection asks for one P2WPKH input at 10 sat/vB: the
				// output and a change output.
				const src = wallet.data.addressIndex[EAddressType.p2wpkh];
				const probe = unwrap(
					wallet.transaction.autoCoinSelect({
						inputs: [
							{
								...src,
								tx_hash: '00'.repeat(32),
								tx_pos: 0,
								value: 1_000_000,
								height: 1
							}
						],
						outputs: [
							{
								address: address.fromOutputScript(
									made.script,
									networks.regtest
								),
								value: 100_000,
								index: 0
							}
						],
						changeAddress: src.address,
						satsPerByte: 10,
						coinSelectPreference: ECoinSelectPreference.large
					})
				);
				expect(probe.inputs).to.have.length(1);
				// Coin A pays the output and that fee with 50 sat over, short of
				// the 600 sat extra fee less the 330 sat anchor.
				const a = 100_000 + Math.ceil(probe.fee) + 50;
				const ids = await holding(made, [
					[a, 1],
					[50_000, 1]
				]);
				// Not refused ERR_BEIGNET_LN_FUNDING_INPUTS: coin B pays the rest.
				const funded = await anchor.fundTransfer(made.tpl, 10, 'extra-fee', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([...ids].sort());
				// The template's output and a change output.
				expect(Psbt.fromBase64(funded.psbt).txOutputs).to.have.length(2);
			});

			/** What the selection asks for one P2WPKH coin, `made`'s 100,000-sat output and a change output, at 10 sat/vB. */
			const oneCoinFee = (made: { script: Buffer }): number => {
				const src = wallet.data.addressIndex[EAddressType.p2wpkh];
				const probe = unwrap(
					wallet.transaction.autoCoinSelect({
						inputs: [
							{
								...src,
								tx_hash: '00'.repeat(32),
								tx_pos: 0,
								value: 1_000_000,
								height: 1
							}
						],
						outputs: [
							{
								address: address.fromOutputScript(
									made.script,
									networks.regtest
								),
								value: 100_000,
								index: 0
							}
						],
						changeAddress: src.address,
						satsPerByte: 10,
						coinSelectPreference: ECoinSelectPreference.large
					})
				);
				expect(probe.inputs).to.have.length(1);
				return Math.ceil(probe.fee);
			};

			it("pads by the anchors' extra fee less their value, and no more: the coin that pays that takes no other", async () => {
				const made = await foreignAnchor();
				made.tpl.tx.txOut[0].value = 100_000n;
				// Coin A pays the output, the fee and the 600 sat extra fee less
				// the 330 sat anchor, with 100 sat over: too little for a change,
				// so the fee takes it.
				const a = 100_000 + oneCoinFee(made) + 270 + 100;
				const ids = await holding(made, [
					[a, 1],
					[50_000, 1]
				]);
				const funded = await anchor.fundTransfer(made.tpl, 10, 'exact', {
					nativeWitnessOnly: true
				});
				expect(coinsOf(funded.psbt, made)).to.deep.equal([ids[0]]);
				expect(Psbt.fromBase64(funded.psbt).txOutputs).to.have.length(1);
			});

			it("pads no transfer that is no channel's funding by the anchors' extra fee: under large it takes the one coin and is refused, as before", async () => {
				const made = await foreignAnchor();
				made.tpl.tx.txOut[0].value = 100_000n;
				// The wallet that pays the extra fee from a further coin, above.
				const a = 100_000 + oneCoinFee(made) + 50;
				await holding(made, [
					[a, 1],
					[50_000, 1]
				]);
				wallet.updateCoinSelectPreference(ECoinSelectPreference.large);
				const refusal = await refusalOf(() =>
					anchor.fundTransfer(made.tpl, 10, 'extra-fee-ordinary')
				);
				expect(refusal.code).to.equal('ERR_BEIGNET_FUNDING');
				expect(refusal.message).to.include(
					'insufficient funds for additional anchor fees'
				);
			});

			it("leaves an ordinary transfer's small change as it was: under large, a change of 294 to 329 sat after the anchors' fee is still refused", async () => {
				const made = await foreignAnchor();
				made.tpl.tx.txOut[0].value = 100_000n;
				// The wallet whose channel funding gives its 300 sat change to
				// the fee, above. An ordinary transfer pads by nothing, so the
				// anchors' extra fee comes out of the change, as before.
				const a = 100_000 + 270 + oneCoinFee(made) + 300;
				await holding(made, [
					[a, 1],
					[50_000, 1]
				]);
				wallet.updateCoinSelectPreference(ECoinSelectPreference.large);
				const refusal = await refusalOf(() =>
					anchor.fundTransfer(made.tpl, 10, 'small-change-ordinary')
				);
				expect(refusal.code).to.equal('ERR_BEIGNET_FUNDING');
				expect(refusal.message).to.include(
					'insufficient wallet change for the anchor fee'
				);
			});

			it("never drops a template's own output below 330 sat from a channel funding: one of 300 sat to a P2WPKH script is refused, as before", async () => {
				const made = await foreignAnchor();
				made.tpl.tx.txOut[0].value = 100_000n;
				made.tpl.tx.txOut.push({
					value: 300n,
					pkScript: payments.p2wpkh({
						hash: Buffer.alloc(20, 7),
						network: networks.regtest
					}).output!
				});
				await holding(made, [[1_000_000, 1]]);
				const refusal = await refusalOf(() =>
					anchor.fundTransfer(made.tpl, 10, 'small-fixed-output', {
						nativeWitnessOnly: true
					})
				);
				expect(refusal.code).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
			});
		});
	});

	it('leaves a host send draft untouched through a mint and a transfer', async () => {
		unwrap(
			await wallet.transaction.setupTransaction({
				satsPerByte: 3,
				outputs: [{ address: await wallet.getAddress(), value: 1234, index: 0 }]
			})
		);
		const draft = JSON.stringify(wallet.transaction.data);
		expect(wallet.transaction.data.outputs).to.have.length(1);
		const mint = { anchorValue: 330n, feeRate: 1, reservationId: 'draft-mint' };
		await anchor.fundGenesis(mint);
		// A retry funds again from the coins the first attempt reserved.
		await anchor.fundGenesis(mint);
		expect(JSON.stringify(wallet.transaction.data)).to.equal(draft);
		await anchor.releaseFunding('draft-mint');
		const { tpl } = await foreignAnchor();
		await anchor.fundTransfer(tpl, 1, 'draft-transfer');
		await anchor.fundTransfer(tpl, 1, 'draft-transfer');
		expect(JSON.stringify(wallet.transaction.data)).to.equal(draft);
	});
	it('spends the coins a funding reserved back to the wallet in a transaction that conflicts with it', async () => {
		const { tpl } = await foreignAnchor();
		const funded = await anchor.fundTransfer(tpl, 1, 'stuck-open');
		const reserved = new Set(
			wallet
				.listFrozenUtxos()
				.filter((u) => u.freezeTag?.includes('stuck-open'))
				.map((u) => `${u.tx_hash}:${u.tx_pos}`)
		);
		expect(reserved.size).to.be.greaterThan(0);
		const display = (hash: Buffer): string =>
			Buffer.from(hash).reverse().toString('hex');
		const { transaction, fee } = await anchor.reclaimFunding('stuck-open', 5);
		// Every input is one of the reserved coins, so it conflicts with the
		// funding transaction, and it is signed.
		expect(transaction.txIn.length).to.be.greaterThan(0);
		for (const input of transaction.txIn) {
			expect(
				reserved.has(`${display(input.prevOut.hash)}:${input.prevOut.index}`)
			).to.equal(true);
			expect(input.witness.length).to.be.greaterThan(0);
		}
		const fundingInputs = new Set(
			Psbt.fromBase64(funded.psbt).txInputs.map(
				(input) => `${display(Buffer.from(input.hash))}:${input.index}`
			)
		);
		expect(
			transaction.txIn.some((input) =>
				fundingInputs.has(
					`${display(input.prevOut.hash)}:${input.prevOut.index}`
				)
			)
		).to.equal(true);
		// It pays this wallet, at about the rate asked for, and nobody else.
		expect(fee > 0n).to.equal(true);
		for (const output of transaction.txOut)
			expect(
				wallet.data.addresses !== undefined &&
					address.fromOutputScript(output.pkScript, networks.regtest).length
			).to.be.greaterThan(0);
		// The coins stay reserved: the funding transaction may yet confirm.
		expect(
			wallet
				.listFrozenUtxos()
				.filter((u) => u.freezeTag?.includes('stuck-open'))
		).to.have.length(reserved.size);
		// Nothing reserved under a name, nothing to spend back.
		let refused = '';
		await anchor.reclaimFunding('no-such-open', 5).catch((error) => {
			refused = error.code;
		});
		expect(refused).to.equal('ERR_BEIGNET_FUNDING');
		await anchor.releaseFunding('stuck-open');
	});
	it('refuses a signing request with a forged previous output amount', async () => {
		const funded = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'test-mint'
		});
		const psbt = Psbt.fromBase64(funded.psbt);
		psbt.data.inputs[0].witnessUtxo!.value++;
		try {
			await anchor.signGenesis(psbt.toBase64());
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('previous output');
		}
	});
	const rejectsFee = async (
		pending: Promise<unknown>,
		message: string
	): Promise<void> => {
		try {
			await pending;
			throw new Error('accepted');
		} catch (error) {
			expect(isTapError(error, BeignetErrorCode.Fee), String(error)).to.equal(
				true
			);
			expect((error as Error).message).to.contain(message);
		}
	};
	/** What every input of a funded PSBT spends, less what its outputs pay. */
	const feeOf = (base64: string): number => {
		const psbt = Psbt.fromBase64(base64);
		return (
			psbt.data.inputs.reduce((sum, i) => sum + i.witnessUtxo!.value, 0) -
			psbt.txOutputs.reduce((sum, o) => sum + o.value, 0)
		);
	};
	it('refuses a fee rate that is not finite and above zero, or above the limit, without touching reservations', async () => {
		const { tpl } = await foreignAnchor();
		const capped = createBeignetAdapter(wallet, { maxFeeRate: 10 }).anchor;
		const held = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'mint:held'
		});
		const cases: [BeignetWallet, number, string][] = [
			...[NaN, Infinity, -Infinity, 0, -1].map(
				(feeRate): [BeignetWallet, number, string] => [
					anchor,
					feeRate,
					'not a positive sat/vB value'
				]
			),
			// tapd's sat/kw floor, and the rate tapd examples pass in sat/kw.
			[anchor, 253, 'above the 250 sat/vB limit'],
			[anchor, 500, 'above the 250 sat/vB limit'],
			[capped, 10.5, 'above the 10 sat/vB limit']
		];
		for (const [funder, feeRate, message] of cases) {
			for (const reservationId of ['mint:held', 'mint:other'])
				await rejectsFee(
					funder.fundGenesis({ anchorValue: 330n, feeRate, reservationId }),
					message
				);
			await rejectsFee(funder.fundTransfer(tpl, feeRate, 'mint:held'), message);
		}
		expect(wallet.listFrozenUtxos().map((u) => u.freezeTag)).to.deep.equal([
			'ts-tap-fee:mint:held'
		]);
		await anchor.signGenesis(held.psbt);
		await anchor.releaseFunding('mint:held');
		await capped.fundGenesis({
			anchorValue: 330n,
			feeRate: 10,
			reservationId: 'mint:capped'
		});
	});
	it('refuses a mint or transfer whose absolute fee is above the limit', async () => {
		const { tpl } = await foreignAnchor();
		const funders = [
			{
				id: 'mint:fee',
				fund: (w: BeignetWallet): Promise<{ psbt: string }> =>
					w.fundGenesis({
						anchorValue: 330n,
						feeRate: 3,
						reservationId: 'mint:fee'
					})
			},
			{
				id: 'send:fee',
				fund: (w: BeignetWallet): Promise<{ psbt: string }> =>
					w.fundTransfer(tpl, 3, 'send:fee')
			}
		];
		for (const { id, fund } of funders) {
			const fee = feeOf((await fund(anchor)).psbt);
			expect(fee).to.be.above(0);
			await anchor.releaseFunding(id);
			const atLimit = await fund(
				new BeignetWallet(wallet, keys, { maxFee: fee })
			);
			expect(feeOf(atLimit.psbt)).to.equal(fee);
			await anchor.releaseFunding(id);
			await rejectsFee(
				fund(new BeignetWallet(wallet, keys, { maxFee: fee - 1 })),
				`fee of ${fee} sat is above the ${fee - 1} sat limit`
			);
			expect(wallet.listFrozenUtxos()).to.have.length(0);
		}
	});
	it('refuses a mint or transfer above the fee ceiling of that one call before it reserves a coin', async () => {
		const { tpl } = await foreignAnchor();
		type Funded = { psbt: string; fee?: bigint; vsize?: number };
		const funders = [
			{
				id: 'mint:ceiling',
				fund: (maxFee?: bigint): Promise<Funded> =>
					anchor.fundGenesis({
						anchorValue: 330n,
						feeRate: 3,
						reservationId: 'mint:ceiling',
						...(maxFee !== undefined ? { maxFee } : {})
					})
			},
			{
				id: 'send:ceiling',
				fund: (maxFee?: bigint): Promise<Funded> =>
					anchor.fundTransfer(
						tpl,
						3,
						'send:ceiling',
						maxFee !== undefined ? { maxFee } : undefined
					)
			}
		];
		for (const { id, fund } of funders) {
			const open = await fund();
			expect(open.fee).to.equal(BigInt(feeOf(open.psbt)));
			expect(open.vsize).to.be.above(100);
			// The rate asked for is what the estimated size pays, within the
			// rounding of the fee and the padding of the estimate.
			expect(Number(open.fee) / open.vsize!).to.be.within(2.5, 3.5);
			await anchor.releaseFunding(id);
			const atCeiling = await fund(open.fee);
			expect(atCeiling.fee).to.equal(open.fee);
			await anchor.releaseFunding(id);
			try {
				await fund(open.fee! - 1n);
				throw new Error('accepted');
			} catch (error) {
				expect(
					isTapError(error, WalletErrorCode.FeeAboveLimit),
					String(error)
				).to.equal(true);
				expect((error as Error).message).to.contain(
					`fee of ${open.fee} sat is above the ${open.fee! - 1n} sat limit`
				);
			}
			expect(wallet.listFrozenUtxos()).to.have.length(0);
		}
	});
	it('previews a mint: funds it to show the fee, signs nothing, and frees the coins on cancel', async () => {
		const tap = createBeignetAdapter(wallet);
		const { batchId } = await tap.minter.queue({
			name: 'preview',
			type: asset.AssetType.Normal,
			amount: 21n
		});
		let broadcasts = 0;
		wallet.broadcastTransaction = async (): ReturnType<
			Wallet['broadcastTransaction']
		> => {
			broadcasts++;
			return err('offline');
		};
		await tap.minter.freeze({ feeRate: 2, maxFee: 10_000n });
		const committed = await tap.minter.advance(
			batchId,
			tapgarden.BatchState.Committed
		);
		const fee = tapgarden.batchFee(committed)!;
		expect(fee.signed).to.equal(false);
		expect(fee.fee).to.equal(BigInt(feeOf(committed.genesis!.psbt)));
		expect(fee.fee > 0n && fee.fee <= 10_000n).to.equal(true);
		expect(fee.vsize).to.be.above(100);
		expect(wallet.listFrozenUtxos().map((u) => u.freezeTag)).to.deep.equal([
			`ts-tap-fee:mint:${batchId}`
		]);
		// resume() told to leave the preview alone does so.
		expect(await tap.minter.resume({ ids: [] })).to.deep.equal([]);
		expect(broadcasts).to.equal(0);
		const cancelled = await tap.minter.cancel(batchId);
		expect(cancelled.state).to.equal(tapgarden.BatchState.SproutCancelled);
		expect(wallet.listFrozenUtxos()).to.have.length(0);
		expect(broadcasts).to.equal(0);

		// A ceiling below the fee stops the mint before any coin stays frozen.
		const second = await tap.minter.queue({
			name: 'capped',
			type: asset.AssetType.Normal,
			amount: 1n
		});
		try {
			await tap.minter.finalize({ feeRate: 2, maxFee: fee.fee - 1n });
			throw new Error('accepted');
		} catch (error) {
			expect(
				isTapError(error, WalletErrorCode.FeeAboveLimit),
				String(error)
			).to.equal(true);
		}
		expect(wallet.listFrozenUtxos()).to.have.length(0);
		expect(broadcasts).to.equal(0);
		expect((await tap.minter.getBatch(second.batchId)).state).to.equal(
			tapgarden.BatchState.Frozen
		);
	});
	it('refuses fee limits that are not positive', () => {
		for (const limits of [
			{ maxFeeRate: 0 },
			{ maxFeeRate: NaN },
			{ maxFee: -1 },
			{ maxFee: NaN }
		]) {
			try {
				createBeignetAdapter(wallet, limits);
				throw new Error('accepted');
			} catch (error) {
				expect(isTapError(error, BeignetErrorCode.Fee), String(error)).to.equal(
					true
				);
			}
		}
	});
	it('reserves fee inputs before another flow or ordinary wallet send can select them', async () => {
		const results = await Promise.allSettled(
			['mint:first', 'send:second'].map((reservationId) =>
				anchor.fundGenesis({ anchorValue: 330n, feeRate: 1, reservationId })
			)
		);
		expect(results.filter((r) => r.status === 'fulfilled')).to.have.length(1);
		expect(results.filter((r) => r.status === 'rejected')).to.have.length(1);
		const held = wallet.listFrozenUtxos();
		expect(held).to.have.length(1);
		const ordinary = await wallet.buildPsbt({
			address: await wallet.getAddress(),
			amount: 1000,
			satsPerByte: 1
		});
		expect(ordinary.isErr()).to.equal(true);
		const owner = held[0].freezeTag!.slice('ts-tap-fee:'.length);
		const replay = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: owner
		});
		const input = Psbt.fromBase64(replay.psbt).txInputs[0];
		expect(Buffer.from(input.hash).reverse().toString('hex')).to.equal(
			held[0].tx_hash
		);
		await anchor.signGenesis(replay.psbt);
		await anchor.releaseFunding('unrelated');
		expect(wallet.listFrozenUtxos()).to.have.length(1);
		await anchor.releaseFunding(owner);
		expect(wallet.listFrozenUtxos()).to.have.length(0);
	});
	it('keeps a fee reservation and its PSBT usable across a full wallet restart', async () => {
		const funded = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'mint:restart'
		});
		const savedStorage = storage;
		await wallet.stop();
		wallet = unwrap(
			await Wallet.create({
				mnemonic,
				network: Network.regtest,
				addressType: EAddressType.p2wpkh,
				storage: savedStorage,
				electrumOptions: { net, tls },
				remainOffline: true
			})
		);
		wallet.fetchTransactionDetails = async (
			id
		): ReturnType<Wallet['fetchTransactionDetails']> =>
			previous.has(id)
				? ok({ hex: previous.get(id)!.toHex() } as TTxDetails)
				: err('unknown tx');
		anchor = new BeignetWallet(
			wallet,
			new BeignetKeys(wallet, new MemoryKeyIndexStore())
		);
		expect(wallet.listFrozenUtxos()[0].freezeTag).to.equal(
			'ts-tap-fee:mint:restart'
		);
		await anchor.signGenesis(funded.psbt);
		await anchor.releaseFunding('mint:restart');
		expect(wallet.listFrozenUtxos()).to.have.length(0);
	});
	it('holds the public send lock until fee freezes settle before a queued ordinary send', async () => {
		let entered!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const freeze = wallet.freezeUtxoIfUnfrozen.bind(wallet);
		wallet.freezeUtxoIfUnfrozen = async (
			args
		): ReturnType<Wallet['freezeUtxoIfUnfrozen']> => {
			const result = await freeze(args);
			entered();
			await barrier;
			return result;
		};
		const funding = anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'mint:queued'
		});
		await started;
		let broadcasts = 0;
		wallet.broadcastTransaction = async (): ReturnType<
			Wallet['broadcastTransaction']
		> => {
			broadcasts++;
			return err('unexpected broadcast');
		};
		const ordinary = wallet.send({
			address: await wallet.getAddress(),
			amount: 1000,
			satsPerByte: 1
		});
		release();
		await funding;
		expect((await ordinary).isErr()).to.equal(true);
		expect(broadcasts).to.equal(0);
	});
	it('cleans up partial fee claims when a freeze write fails', async () => {
		const first = [...previous.values()][0];
		first.outs[0].value = 1500;
		const second = Transaction.fromBuffer(first.toBuffer());
		second.ins[0].index = 1;
		previous.clear();
		previous.set(first.getId(), first);
		previous.set(second.getId(), second);
		const src = wallet.data.utxos[0];
		unwrap(
			await wallet.updateData({
				utxos: [first, second].map((tx) => ({
					...src,
					tx_hash: tx.getId(),
					value: 1500
				})),
				balance: 3000
			})
		);
		const freeze = wallet.freezeUtxoIfUnfrozen.bind(wallet);
		let calls = 0;
		wallet.freezeUtxoIfUnfrozen = async (
			args
		): ReturnType<Wallet['freezeUtxoIfUnfrozen']> =>
			++calls === 2 ? err('freeze write refused') : freeze(args);
		try {
			await anchor.fundGenesis({
				anchorValue: 330n,
				feeRate: 1,
				reservationId: 'mint:partial'
			});
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('freeze write refused');
		}
		expect(calls).to.equal(2);
		expect(wallet.listFrozenUtxos()).to.have.length(0);
	});
	it('retains uncertain broadcast reservations and removes spent coins before releasing a known broadcast', async () => {
		const funded = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'mint:broadcast'
		});
		const tx = await anchor.signGenesis(funded.psbt);
		wallet.broadcastTransaction = async (): ReturnType<
			Wallet['broadcastTransaction']
		> => err('broadcast timeout');
		try {
			await anchor.broadcast(tx);
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('broadcast timeout');
		}
		expect(wallet.listFrozenUtxos()).to.have.length(1);
		expect(wallet.listUtxos()).to.have.length(1);
		wallet.fetchTransactionDetails = async (): ReturnType<
			Wallet['fetchTransactionDetails']
		> => ok({ hex: proof.encodeTx(tx).toString('hex') } as TTxDetails);
		await anchor.broadcast(tx);
		expect(wallet.listUtxos()).to.have.length(0);
		expect(wallet.listFrozenUtxos()).to.have.length(1);
		await anchor.releaseFunding('mint:broadcast');
		expect(wallet.listFrozenUtxos()).to.have.length(0);
	});
	it('refuses to sign after a user takes over a fee freeze and never releases that user freeze', async () => {
		const funded = await anchor.fundGenesis({
			anchorValue: 330n,
			feeRate: 1,
			reservationId: 'mint:takeover'
		});
		const coin = wallet.listUtxos()[0];
		unwrap(await wallet.freezeUtxo({ txid: coin.tx_hash, vout: coin.tx_pos }));
		try {
			await anchor.signGenesis(funded.psbt);
			throw new Error('accepted');
		} catch (error) {
			expect(isTapError(error, WalletErrorCode.FundingLost)).to.equal(true);
			expect((error as Error).message).to.contain('no longer owned');
		}
		await anchor.releaseFunding('mint:takeover');
		expect(wallet.listFrozenUtxos()).to.have.length(1);
		expect(wallet.listFrozenUtxos()[0].freezeTag).to.equal(undefined);
	});
	it('seals and opens V2 fragments with Beignet ECDH and AEAD, and authenticates its mailbox key', async () => {
		const key = await keys.deriveNextKey(212);
		const stores = tapfreighter.memoryFreighterStores();
		const record = {
			pubKey: key.pubKey.toString('hex'),
			family: 212,
			index: key.locator.index
		};
		await stores.receives.putReceive({
			id: 'receive',
			address: '',
			genesis: '',
			scriptKey: record,
			anchorKey: record,
			state: 0
		});
		const mailbox = createBeignetMailbox(keys, stores, {
			randomBytes,
			transport: {
				connect: async () => {
					throw new Error('not used by crypto test');
				}
			}
		});
		const hash = randomBytes(32);
		const signature = await mailbox.signer.signChallenge(key.pubKey, hash);
		expect(ecc.verifySchnorr(hash, key.pubKey.subarray(1), signature)).to.equal(
			true
		);
		const plaintext = Buffer.from('authenticated send fragment');
		const sealed = await courier.sealFragment(
			key.pubKey,
			plaintext,
			mailbox.ecdh,
			mailbox.aead
		);
		expect(
			(
				await courier.openFragment(
					key.pubKey,
					sealed,
					mailbox.ecdh,
					mailbox.aead
				)
			).equals(plaintext)
		).to.equal(true);
		sealed[sealed.length - 1] ^= 1;
		try {
			await courier.openFragment(
				key.pubKey,
				sealed,
				mailbox.ecdh,
				mailbox.aead
			);
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('DECRYPTION');
		}
	});
	it('queues mailbox messages and rejects a closed or stalled WebSocket', async () => {
		const handlers = new Map<string, ((event: { data?: unknown }) => void)[]>();
		const fire = (type: string, event: { data?: unknown } = {}): void => {
			for (const handler of handlers.get(type) ?? []) handler(event);
		};
		const socket: MailboxSocket = {
			send: () => undefined,
			close: () => fire('close'),
			addEventListener: (type, handler) => {
				handlers.set(type, [...(handlers.get(type) ?? []), handler]);
			}
		};
		const connecting = webSocketMailboxTransport(() => socket, 100).connect(
			'ws://localhost',
			{}
		);
		fire('open');
		const stream = await connecting;
		fire('message', { data: '{"result":{"challenge":true}}' });
		expect(await stream.receive()).to.deep.equal({
			result: { challenge: true }
		});
		const pending = stream.receive();
		fire('close');
		try {
			await pending;
			throw new Error('accepted');
		} catch (error) {
			expect((error as { code?: string }).code).to.equal(
				courier.CourierErrorCode.MailboxClosed
			);
		}
		try {
			await stream.send({ auth_sig: {} });
			throw new Error('accepted');
		} catch (error) {
			expect((error as { code?: string }).code).to.equal(
				courier.CourierErrorCode.MailboxClosed
			);
		}
		handlers.clear();
		const garbled = webSocketMailboxTransport(() => socket, 100).connect(
			'ws://localhost',
			{}
		);
		fire('open');
		const second = await garbled;
		fire('message', { data: 'not json' });
		try {
			await second.receive();
			throw new Error('accepted');
		} catch (error) {
			expect((error as { code?: string }).code).to.equal(
				courier.CourierErrorCode.MailboxProtocol
			);
		}
		handlers.clear();
		try {
			await webSocketMailboxTransport(() => socket, 1).connect(
				'ws://localhost',
				{}
			);
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('timed out');
		}
	});
	/** Serves a block at height 1 holding only `tx` through the wallet's Electrum. */
	const serveBlock = (tx: proof.MsgTx): proof.BlockHeader => {
		const header: proof.BlockHeader = {
			version: 1,
			prevBlock: Buffer.alloc(32),
			merkleRoot: proof.txid(tx),
			timestamp: 1,
			bits: 0x207fffff,
			nonce: 0
		};
		wallet.electrum.getAddressHistory = async (): ReturnType<
			Wallet['electrum']['getAddressHistory']
		> =>
			ok([
				{
					tx_hash: Buffer.from(proof.txid(tx)).reverse().toString('hex'),
					height: 1,
					index: 0,
					path: '',
					address: '',
					scriptHash: '',
					publicKey: ''
				}
			]);
		wallet.electrum.getBlockHex = async (): ReturnType<
			Wallet['electrum']['getBlockHex']
		> => ok(proof.encodeBlockHeader(header).toString('hex'));
		wallet.electrum.getTransactionMerkle = async (): ReturnType<
			Wallet['electrum']['getTransactionMerkle']
		> => ({
			merkle: [],
			block_height: 1,
			pos: 0
		});
		wallet.electrum.subscribeToHeader = async (): ReturnType<
			Wallet['electrum']['subscribeToHeader']
		> => ok({ height: 1, hash: '', hex: '' });
		return header;
	};
	/** Answers the first call with `failure` and every later one with `real`. */
	const failOnce = <A extends unknown[], R>(
		real: (...args: A) => Promise<R>,
		failure: R,
		failed: string[],
		name: string
	): ((...args: A) => Promise<R>) => {
		let done = false;
		return async (...args) => {
			if (done) return real(...args);
			done = true;
			failed.push(name);
			return failure;
		};
	};
	const merkleRequestFailed = {
		error: true,
		data: 'connection dropped'
	} as unknown as Awaited<
		ReturnType<Wallet['electrum']['getTransactionMerkle']>
	>;
	it('retries a transient header read and verifies the fresh bytes for the requested height', async () => {
		const tx = proof.decodeTx([...previous.values()][0].toBuffer());
		const header = serveBlock(tx);
		const chain = new BeignetChain(wallet);
		let calls = 0;
		const real = wallet.electrum.getBlockHex;
		wallet.electrum.getBlockHex = async (request) =>
			++calls === 1 ? err('Timed Out.') : real(request);
		await chain.verifyHeader(header, 1);
		expect(calls).to.equal(2);
		try {
			await chain.verifyHeader({ ...header, nonce: header.nonce + 1 }, 1);
			throw Error('accepted');
		} catch (e) {
			expect(isTapError(e, BeignetErrorCode.Chain)).to.equal(true);
		}
		expect(calls).to.equal(3);
		for (const [message, expectedCalls] of [
			['Timed Out.', 3],
			['unavailable', 1]
		] as const) {
			calls = 0;
			wallet.electrum.getBlockHex = async () => {
				calls++;
				return err(message);
			};
			try {
				await chain.verifyHeader(header, 1);
				throw Error('accepted');
			} catch (e) {
				expect(isTapError(e, BeignetErrorCode.Wallet)).to.equal(true);
			}
			expect(calls).to.equal(expectedCalls);
		}
	});
	it('checks Electrum merkle paths and header heights', async () => {
		const tx = proof.decodeTx([...previous.values()][0].toBuffer());
		const header = serveBlock(tx);
		const chain = new BeignetChain(wallet, {
			timeoutMs: 10,
			pollIntervalMs: 1
		});
		expect((await chain.waitForConfirmation(tx)).height).to.equal(1);
		await chain.verifyHeader(header, 1);
		wallet.electrum.getTransactionMerkle = async (): ReturnType<
			Wallet['electrum']['getTransactionMerkle']
		> =>
			({
				error: false,
				data: { merkle: [], block_height: 1, pos: 0 }
			}) as unknown as Awaited<
				ReturnType<typeof wallet.electrum.getTransactionMerkle>
			>;
		expect((await chain.waitForConfirmation(tx)).height).to.equal(1);
		wallet.electrum.getTransactionMerkle = async (): ReturnType<
			Wallet['electrum']['getTransactionMerkle']
		> => ({
			merkle: ['00'.repeat(32)],
			block_height: 1,
			pos: 0
		});
		try {
			await chain.waitForConfirmation(tx);
			throw new Error('accepted');
		} catch (error) {
			expect(isTapError(error, BeignetErrorCode.Timeout)).to.equal(true);
			expect((error as Error).message).to.contain(
				'invalid transaction merkle proof'
			);
			const cause = (error as { cause?: unknown }).cause;
			expect(isTapError(cause, BeignetErrorCode.Chain)).to.equal(true);
			expect((cause as Error).message).to.contain(
				'invalid transaction merkle proof'
			);
		}
	});
	it("caches median-time headers only past the flows' safe depth and checks headers fresh", async () => {
		const replaced = new Map<number, proof.BlockHeader>();
		const served = (height: number): proof.BlockHeader =>
			replaced.get(height) ?? at(height);
		const at = (height: number, nonce = 0): proof.BlockHeader => ({
			version: 1,
			prevBlock: height
				? proof.blockHash(served(height - 1))
				: Buffer.alloc(32),
			merkleRoot: Buffer.alloc(32),
			timestamp: height,
			bits: 0x207fffff,
			nonce
		});
		let fetched = 0;
		wallet.electrum.subscribeToHeader = async (): ReturnType<
			Wallet['electrum']['subscribeToHeader']
		> => ok({ height: 100, hash: '', hex: '' });
		wallet.electrum.getBlockHex = async ({
			height = 0
		}): ReturnType<Wallet['electrum']['getBlockHex']> => {
			fetched++;
			return ok(proof.encodeBlockHeader(served(height)).toString('hex'));
		};
		const { chain } = createBeignetAdapter(wallet, { minConfirmations: 12 });
		await chain.currentHeight();
		// Heights 80 to 90 are 21 to 11 deep, so only 90 is fetched again.
		await chain.meanBlockTimestamp(90);
		const before = fetched;
		await chain.meanBlockTimestamp(90);
		expect(fetched - before).to.equal(1);
		// A cached header replaced deep is still caught, as explicit repair needs.
		const original = at(85);
		replaced.set(85, { ...at(85, 1), timestamp: 0 });
		try {
			await chain.verifyHeader(original, 85);
			throw new Error('accepted');
		} catch (error) {
			expect(isTapError(error, BeignetErrorCode.Chain)).to.equal(true);
		}
		await chain.verifyHeader(served(85), 85);
		// The median time comes from the new chain, not the cached old one.
		expect(await chain.meanBlockTimestamp(90)).to.equal(84);
	});
	it('keeps waiting for a confirmation through failed Electrum calls', async () => {
		const tx = proof.decodeTx([...previous.values()][0].toBuffer());
		serveBlock(tx);
		const failed: string[] = [];
		const { electrum } = wallet;
		electrum.getAddressHistory = failOnce(
			electrum.getAddressHistory,
			err('connection dropped'),
			failed,
			'history'
		);
		electrum.getTransactionMerkle = failOnce(
			electrum.getTransactionMerkle,
			merkleRequestFailed,
			failed,
			'merkle'
		);
		electrum.getBlockHex = failOnce(
			electrum.getBlockHex,
			err('connection dropped'),
			failed,
			'header'
		);
		const chain = new BeignetChain(wallet, {
			timeoutMs: 10000,
			pollIntervalMs: 1
		});
		const block = await chain.waitForConfirmation(tx);
		expect(failed).to.deep.equal(['history', 'merkle', 'header']);
		expect(block.height).to.equal(1);
		expect(block.header.merkleRoot.equals(proof.txid(tx))).to.equal(true);
	});
	it('polls again when the header does not match the merkle branch', async () => {
		const tx = proof.decodeTx([...previous.values()][0].toBuffer());
		const header = serveBlock(tx);
		const replaced = { ...header, merkleRoot: Buffer.alloc(32, 1) };
		const failed: string[] = [];
		wallet.electrum.getBlockHex = failOnce(
			wallet.electrum.getBlockHex,
			ok(proof.encodeBlockHeader(replaced).toString('hex')),
			failed,
			'replaced header'
		);
		const chain = new BeignetChain(wallet, {
			timeoutMs: 10000,
			pollIntervalMs: 1
		});
		const block = await chain.waitForConfirmation(tx);
		expect(failed).to.deep.equal(['replaced header']);
		expect(block.header.merkleRoot.equals(proof.txid(tx))).to.equal(true);
	});
	it('keeps waiting for an output through failed Electrum calls', async () => {
		const coin = [...previous.values()][0];
		const tx = proof.decodeTx(coin.toBuffer());
		serveBlock(tx);
		const failed: string[] = [];
		wallet.electrum.getAddressHistory = failOnce(
			wallet.electrum.getAddressHistory,
			err('connection dropped'),
			failed,
			'history'
		);
		wallet.fetchTransactionDetails = failOnce(
			wallet.fetchTransactionDetails,
			err('connection dropped'),
			failed,
			'transaction'
		);
		wallet.electrum.getTransactionMerkle = failOnce(
			wallet.electrum.getTransactionMerkle,
			merkleRequestFailed,
			failed,
			'merkle'
		);
		const chain = new BeignetChain(wallet, {
			timeoutMs: 10000,
			pollIntervalMs: 1
		});
		const found = await chain.waitForOutput(coin.outs[0].script);
		expect(failed).to.deep.equal(['history', 'transaction', 'merkle']);
		expect(proof.txid(found.tx).equals(proof.txid(tx))).to.equal(true);
		expect(found.outputIndex).to.equal(0);
		expect(found.block.height).to.equal(1);
	});
	it('times out an output wait with the last Electrum error as its cause', async () => {
		const coin = [...previous.values()][0];
		serveBlock(proof.decodeTx(coin.toBuffer()));
		wallet.electrum.getAddressHistory = async (): ReturnType<
			Wallet['electrum']['getAddressHistory']
		> => err('server busy');
		const chain = new BeignetChain(wallet, {
			timeoutMs: 10,
			pollIntervalMs: 1
		});
		try {
			await chain.waitForOutput(coin.outs[0].script);
			throw new Error('accepted');
		} catch (error) {
			expect(isTapError(error, BeignetErrorCode.Timeout)).to.equal(true);
			const cause = (error as { cause?: unknown }).cause;
			expect(isTapError(cause, BeignetErrorCode.Wallet)).to.equal(true);
			expect((cause as Error).message).to.contain('server busy');
		}
	});
	it('rethrows an error that did not come from Electrum without waiting', async () => {
		const tx = proof.decodeTx([...previous.values()][0].toBuffer());
		serveBlock(tx);
		wallet.electrum.getTransactionMerkle = async (): ReturnType<
			Wallet['electrum']['getTransactionMerkle']
		> => {
			throw new TypeError('not an Electrum failure');
		};
		const chain = new BeignetChain(wallet, {
			timeoutMs: 600000,
			pollIntervalMs: 1
		});
		try {
			await chain.waitForConfirmation(tx);
			throw new Error('accepted');
		} catch (error) {
			expect(error).to.be.instanceOf(TypeError);
		}
	});
	it('checks unspent anchors by outpoint and script without treating lookup errors as spent', async () => {
		const tx = [...previous.values()][0];
		const outPoint = { hash: tx.getHash(), index: 0 };
		const pkScript = tx.outs[0].script;
		const scriptHash = Buffer.from(encoding.sha256(pkScript))
			.reverse()
			.toString('hex');
		const requested: string[] = [];
		let entries = [...wallet.data.utxos];
		wallet.electrum.listUnspentAddressScriptHashes = async (
			request
		): ReturnType<Wallet['electrum']['listUnspentAddressScriptHashes']> => {
			expect(request.rejectFailedEntries).to.equal(true);
			expect(Object.keys(request.addresses)).to.have.length(1);
			requested.push(Object.keys(request.addresses)[0]);
			if (requested.length === 1) return err('"Timed Out."');
			return ok({ utxos: entries, balance: 100000 });
		};
		const chain = new BeignetChain(wallet);
		expect(await chain.isAnchorUnspent(outPoint, pkScript)).to.equal(true);
		expect(requested).to.deep.equal([scriptHash, scriptHash]);
		entries = [];
		expect(await chain.isAnchorUnspent(outPoint, pkScript)).to.equal(false);
		entries = [{ ...wallet.data.utxos[0], tx_pos: 1 }];
		expect(await chain.isAnchorUnspent(outPoint, pkScript)).to.equal(false);
		entries = [{ ...wallet.data.utxos[0], tx_hash: '00'.repeat(32) }];
		expect(await chain.isAnchorUnspent(outPoint, pkScript)).to.equal(false);
		entries = [...wallet.data.utxos];
		expect(await chain.isAnchorUnspent(outPoint, Buffer.alloc(34, 0))).to.equal(
			false
		);
		wallet.electrum.listUnspentAddressScriptHashes = async (): ReturnType<
			Wallet['electrum']['listUnspentAddressScriptHashes']
		> => err('offline');
		try {
			await chain.isAnchorUnspent(outPoint, pkScript);
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('offline');
		}
	});
});
