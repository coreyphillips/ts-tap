import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import { randomBytes } from 'crypto';
import {
	Wallet,
	Network,
	EAddressType,
	createMemoryStorage,
	ok,
	err,
	TTxDetails
} from 'beignet';
import {
	Transaction,
	Psbt,
	address,
	networks,
	payments,
	crypto as bitcoinCrypto
} from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	encoding,
	proof,
	tappsbt,
	tapsend,
	tapfreighter,
	courier
} from 'ts-tap';
import {
	createBeignetMailbox,
	webSocketMailboxTransport,
	type MailboxSocket,
	BeignetKeys,
	BeignetWallet,
	BeignetChain,
	MemoryKeyIndexStore,
	tapKeyPath,
	unwrap
} from '../src';

const mnemonic =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('Beignet adapter with an actual Wallet', function () {
	this.timeout(30000);
	let wallet: Wallet;
	let keys: BeignetKeys;
	let anchor: BeignetWallet;
	let previous: Map<string, Transaction>;
	beforeEach(async () => {
		wallet = unwrap(
			await Wallet.create({
				mnemonic,
				network: Network.regtest,
				addressType: EAddressType.p2wpkh,
				storage: createMemoryStorage(),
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
		const src = wallet.data.addressIndex.p2wpkh;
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
	});
	afterEach(async () => {
		await wallet.stop();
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
		const funded = await anchor.fundGenesis({ anchorValue: 330n, feeRate: 1 });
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
		const funded = await anchor.fundGenesis({ anchorValue: 330n, feeRate: 1 });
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
	it('funds a foreign anchor, signs its committed merkle root, and protects it from ordinary sends', async () => {
		const key = await keys.deriveNextKey(212);
		const root = Buffer.alloc(32, 22);
		const outputKey = ecc.xOnlyPointAddTweak(
			key.pubKey.subarray(1),
			bitcoinCrypto.taggedHash(
				'TapTweak',
				Buffer.concat([key.pubKey.subarray(1), root])
			)
		)!;
		const script = payments.p2tr({
			pubkey: Buffer.from(outputKey.xOnlyPubkey),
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
		const point = `${tx.getId()}:0`;
		const src = wallet.data.addressIndex.p2wpkh;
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
		const funded = await anchor.fundTransfer(tpl, 1);
		const signed = await anchor.signTransfer(funded.psbt);
		const bitcoinTx = Transaction.fromBuffer(proof.encodeTx(signed));
		const psbt = Psbt.fromBase64(funded.psbt);
		const hash = bitcoinTx.hashForWitnessV1(
			0,
			psbt.data.inputs.map((i) => i.witnessUtxo!.script),
			psbt.data.inputs.map((i) => i.witnessUtxo!.value),
			Transaction.SIGHASH_DEFAULT
		);
		expect(
			ecc.verifySchnorr(
				hash,
				outputKey.xOnlyPubkey,
				bitcoinTx.ins[0].witness[0]
			)
		).to.equal(true);
		expect(signed.txOut[0].pkScript.equals(script)).to.equal(true);
		expect(signed.txIn[0].prevOut.hash.equals(tx.getHash())).to.equal(true);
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
		expect(wallet.isUtxoFrozen({ txid: tx.getId(), vout: 0 })).to.equal(false);
	});
	it('refuses a signing request with a forged previous output amount', async () => {
		const funded = await anchor.fundGenesis({ anchorValue: 330n, feeRate: 1 });
		const psbt = Psbt.fromBase64(funded.psbt);
		psbt.data.inputs[0].witnessUtxo!.value++;
		try {
			await anchor.signGenesis(psbt.toBase64());
			throw new Error('accepted');
		} catch (error) {
			expect((error as Error).message).to.contain('previous output');
		}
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
			expect((error as Error).message).to.contain('closed');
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
	it('checks Electrum merkle paths and header heights', async () => {
		const tx = proof.decodeTx([...previous.values()][0].toBuffer());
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
			expect((error as Error).message).to.contain('merkle');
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
			return ok({ utxos: entries, balance: 100000 });
		};
		const chain = new BeignetChain(wallet);
		expect(await chain.isAnchorUnspent(outPoint, pkScript)).to.equal(true);
		expect(requested[0]).to.equal(scriptHash);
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
