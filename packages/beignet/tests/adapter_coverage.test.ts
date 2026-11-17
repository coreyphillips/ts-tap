import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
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
	address as tapAddress,
	asset,
	encoding,
	proof,
	tappsbt,
	tapsend,
	courier,
	isTapError
} from 'ts-tap';
import {
	createBeignetAdapter,
	webSocketMailboxTransport,
	type MailboxSocket,
	BeignetKeys,
	BeignetWallet,
	BeignetChain,
	BeignetErrorCode,
	MemoryKeyIndexStore,
	resolveTapNetwork,
	unwrap
} from '../src';

const mnemonic =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const ORDER =
	0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const scalar = (n: bigint): Buffer =>
	Buffer.from(n.toString(16).padStart(64, '0'), 'hex');

const openWallet = async (network: Network): Promise<Wallet> =>
	unwrap(
		await Wallet.create({
			mnemonic,
			network,
			addressType: EAddressType.p2wpkh,
			storage: createMemoryStorage(),
			electrumOptions: { net, tls },
			remainOffline: true
		})
	);

const thrown = (fn: () => unknown): unknown => {
	try {
		fn();
	} catch (error) {
		return error;
	}
	throw new Error('accepted');
};

const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
	try {
		await pending;
	} catch (error) {
		return error;
	}
	throw new Error('accepted');
};

type HistoryEntry = { tx_hash: string; height: number };
const scriptHashOf = (pkScript: Buffer): string =>
	Buffer.from(encoding.sha256(pkScript)).reverse().toString('hex');

describe('createBeignetAdapter network mapping', function () {
	this.timeout(30000);
	const cases: {
		network: Network;
		tapNetwork?: tapAddress.TapNetwork;
		is: tapAddress.TapNetwork;
		hrp: string;
		coinType: number;
		activationHeight: number | undefined;
	}[] = [
		{
			network: Network.bitcoin,
			is: 'mainnet',
			hrp: 'tapbc',
			coinType: 0,
			activationHeight: 971_750
		},
		{
			network: Network.bitcoin,
			tapNetwork: 'mainnet',
			is: 'mainnet',
			hrp: 'tapbc',
			coinType: 0,
			activationHeight: 971_750
		},
		{
			network: Network.testnet,
			tapNetwork: 'testnet3',
			is: 'testnet3',
			hrp: 'taptb',
			coinType: 1,
			activationHeight: 5_183_000
		},
		{
			network: Network.testnet,
			tapNetwork: 'testnet4',
			is: 'testnet4',
			hrp: 'taptb',
			coinType: 1,
			activationHeight: 157_000
		},
		{
			network: Network.signet,
			is: 'signet',
			hrp: 'taptb',
			coinType: 1,
			activationHeight: 326_200
		},
		{
			network: Network.regtest,
			is: 'regtest',
			hrp: 'taprt',
			coinType: 1,
			activationHeight: undefined
		}
	];
	for (const c of cases) {
		it(`maps ${c.network}${c.tapNetwork ? ` with tapNetwork ${c.tapNetwork}` : ''} to ${c.is}: its address prefix, coin type and activation height`, async () => {
			const wallet = await openWallet(c.network);
			try {
				const tap = createBeignetAdapter(
					wallet,
					c.tapNetwork ? { tapNetwork: c.tapNetwork } : {}
				);
				expect(tap.network).to.equal(c.is);
				expect(tap.keys.coinType).to.equal(c.coinType);
				expect(tap.minter.verifierContext().activationHeight).to.equal(
					c.activationHeight
				);
				expect(tap.freighter.verifierContext().activationHeight).to.equal(
					c.activationHeight
				);
				const addr = await tap.freighter.createAddress({
					genesis: {
						firstPrevOut: { hash: Buffer.alloc(32, 1), index: 0 },
						tag: 'network',
						metaHash: Buffer.alloc(32),
						outputIndex: 0,
						type: asset.AssetType.Normal
					},
					amount: 10n,
					version: 1,
					proofCourierAddr: 'universerpc://localhost:10029'
				});
				const encoded = tapAddress.encodeAddress(addr);
				expect(encoded.startsWith(`${c.hrp}1`), encoded).to.equal(true);
			} finally {
				await wallet.stop();
			}
		});
	}
	it('refuses to guess which testnet a Beignet testnet wallet is on', async () => {
		const wallet = await openWallet(Network.testnet);
		try {
			const error = thrown(() => createBeignetAdapter(wallet));
			expect(isTapError(error, BeignetErrorCode.Network)).to.equal(true);
			expect((error as Error).message).to.include('testnet3 or testnet4');
			// An explicit height does not say which network either.
			expect(
				isTapError(
					thrown(() =>
						createBeignetAdapter(wallet, { activationHeight: 157_000 })
					),
					BeignetErrorCode.Network
				)
			).to.equal(true);
		} finally {
			await wallet.stop();
		}
	});
	it('refuses a tapNetwork the wallet cannot be on, and a wallet network it does not know', () => {
		const impossible: [string, tapAddress.TapNetwork][] = [
			['bitcoin', 'testnet3'],
			['bitcoin', 'regtest'],
			['testnet', 'mainnet'],
			['testnet', 'signet'],
			['signet', 'testnet4'],
			['regtest', 'mainnet'],
			['regtest', 'simnet']
		];
		for (const [walletNetwork, tapNetwork] of impossible)
			expect(
				isTapError(
					thrown(() => resolveTapNetwork(walletNetwork, tapNetwork)),
					BeignetErrorCode.Network
				),
				`${walletNetwork} ${tapNetwork}`
			).to.equal(true);
		for (const unknown of ['testnet4', 'mainnet', '', 'toString'])
			for (const tapNetwork of [undefined, 'mainnet'] as const)
				expect(
					isTapError(
						thrown(() => resolveTapNetwork(unknown, tapNetwork)),
						BeignetErrorCode.Network
					),
					unknown
				).to.equal(true);
		expect(resolveTapNetwork('bitcoin')).to.equal('mainnet');
		expect(resolveTapNetwork('signet')).to.equal('signet');
		expect(resolveTapNetwork('regtest')).to.equal('regtest');
		expect(resolveTapNetwork('testnet', 'testnet4')).to.equal('testnet4');
	});
});

describe('Beignet adapter coverage', function () {
	this.timeout(30000);
	let wallet: Wallet;
	let keys: BeignetKeys;
	let anchor: BeignetWallet;
	let previous: Map<string, Transaction>;
	let funding: Transaction;
	beforeEach(async () => {
		wallet = await openWallet(Network.regtest);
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
		funding = new Transaction();
		funding.addInput(Buffer.alloc(32, 8), 0);
		funding.addOutput(
			address.toOutputScript(src.address, networks.regtest),
			100000
		);
		funding.addOutput(Buffer.from([0x51, 0x20, ...Buffer.alloc(32, 5)]), 330);
		previous.set(funding.getId(), funding);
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
	});
	afterEach(async () => {
		await wallet.stop();
	});

	/** Answers getAddressHistory from a per-script table and records each script asked for. */
	const serveHistory = (
		table: Map<string, HistoryEntry[]>,
		asked: string[] = []
	): string[] => {
		wallet.electrum.getAddressHistory = async ({
			scriptHashes
		}): ReturnType<Wallet['electrum']['getAddressHistory']> => {
			const hash = scriptHashes?.[0]?.scriptHash ?? '';
			asked.push(hash);
			return ok(
				(table.get(hash) ?? []).map((e) => ({
					...e,
					index: 0,
					path: '',
					address: '',
					scriptHash: hash,
					publicKey: ''
				}))
			);
		};
		return asked;
	};
	/** Serves a one-transaction block at `height` holding `tx`. */
	const serveBlockOf = (tx: proof.MsgTx, height: number): void => {
		const header: proof.BlockHeader = {
			version: 1,
			prevBlock: Buffer.alloc(32),
			merkleRoot: proof.txid(tx),
			timestamp: 1,
			bits: 0x207fffff,
			nonce: 0
		};
		wallet.electrum.getBlockHex = async (): ReturnType<
			Wallet['electrum']['getBlockHex']
		> => ok(proof.encodeBlockHeader(header).toString('hex'));
		wallet.electrum.getTransactionMerkle = async (): ReturnType<
			Wallet['electrum']['getTransactionMerkle']
		> => ({ merkle: [], block_height: height, pos: 0 });
	};

	describe('spender', () => {
		it('finds the transaction that spends an outpoint, and none while nothing does', async () => {
			const id = funding.getId();
			const script = funding.outs[1].script;
			const outPoint = { hash: funding.getHash(), index: 1 };
			const table = new Map<string, HistoryEntry[]>([
				[scriptHashOf(script), [{ tx_hash: id, height: 5 }]]
			]);
			serveHistory(table);
			const chain = new BeignetChain(wallet);
			expect(await chain.spender(outPoint)).to.equal(undefined);
			// Pays the same script again and spends nothing of it.
			const paying = new Transaction();
			paying.addInput(Buffer.alloc(32, 3), 0);
			paying.addOutput(script, 330);
			// Spends the other output of the same transaction.
			const sibling = new Transaction();
			sibling.addInput(funding.getHash(), 0);
			sibling.addOutput(script, 330);
			const spend = new Transaction();
			spend.addInput(funding.getHash(), 1);
			spend.addOutput(Buffer.from([0x51]), 300);
			for (const tx of [paying, sibling, spend]) previous.set(tx.getId(), tx);
			table.set(scriptHashOf(script), [
				{ tx_hash: id, height: 5 },
				{ tx_hash: paying.getId(), height: 6 },
				{ tx_hash: sibling.getId(), height: 6 }
			]);
			expect(await chain.spender(outPoint)).to.equal(undefined);
			// In the mempool: found, at no height.
			table.get(scriptHashOf(script))!.push({
				tx_hash: spend.getId(),
				height: -1
			});
			const unconfirmed = await chain.spender(outPoint);
			expect(unconfirmed!.height).to.equal(0);
			expect(
				Buffer.from(proof.txid(unconfirmed!.transaction))
					.reverse()
					.toString('hex')
			).to.equal(spend.getId());
			table.get(scriptHashOf(script))!.pop();
			table.get(scriptHashOf(script))!.push({
				tx_hash: spend.getId(),
				height: 9
			});
			expect((await chain.spender(outPoint))!.height).to.equal(9);
		});
		it('refuses an outpoint its transaction does not have', async () => {
			serveHistory(new Map());
			const chain = new BeignetChain(wallet);
			try {
				await chain.spender({ hash: funding.getHash(), index: 9 });
				expect.fail('expected a refusal');
			} catch (error) {
				expect(isTapError(error, BeignetErrorCode.Chain)).to.equal(true);
			}
		});
	});

	describe('txBlockHeight', () => {
		it('reads the height from the history of any output of the transaction', async () => {
			const id = funding.getId();
			const asked = serveHistory(
				new Map([
					// The first output's history has the transaction only in the
					// mempool, so the second output's history decides.
					[scriptHashOf(funding.outs[0].script), [{ tx_hash: id, height: 0 }]],
					[
						scriptHashOf(funding.outs[1].script),
						[
							{ tx_hash: '00'.repeat(32), height: 3 },
							{ tx_hash: id, height: 7 }
						]
					]
				])
			);
			const chain = new BeignetChain(wallet);
			expect(await chain.txBlockHeight(funding.getHash())).to.equal(7);
			expect(asked).to.deep.equal(
				funding.outs.map((o) => scriptHashOf(o.script))
			);
		});
		it('says where a transaction that pays a script stands, and absent only when the server answered', async () => {
			const id = funding.getId();
			const script = funding.outs[0].script;
			const chain = new BeignetChain(wallet);
			const stands = (
				entries: HistoryEntry[]
			): Promise<'confirmed' | 'unconfirmed' | 'absent'> => {
				serveHistory(new Map([[scriptHashOf(script), entries]]));
				return chain.transactionStatus(funding.getHash(), script);
			};
			expect(await stands([{ tx_hash: id, height: 7 }])).to.equal('confirmed');
			expect(await stands([{ tx_hash: id, height: 0 }])).to.equal(
				'unconfirmed'
			);
			expect(await stands([{ tx_hash: id, height: -1 }])).to.equal(
				'unconfirmed'
			);
			expect(await stands([{ tx_hash: '00'.repeat(32), height: 3 }])).to.equal(
				'absent'
			);
			expect(await stands([])).to.equal('absent');
			// A server that cannot be asked gave no answer.
			wallet.electrum.getAddressHistory = async (): Promise<never> => {
				throw new Error('offline');
			};
			expect(
				await rejection(chain.transactionStatus(funding.getHash(), script))
			).to.be.instanceOf(Error);
		});
		it('refuses a transaction no output history shows confirmed', async () => {
			serveHistory(
				new Map([
					[
						scriptHashOf(funding.outs[0].script),
						[{ tx_hash: funding.getId(), height: 0 }]
					]
				])
			);
			const error = await rejection(
				new BeignetChain(wallet).txBlockHeight(funding.getHash())
			);
			expect(isTapError(error, BeignetErrorCode.Chain)).to.equal(true);
			expect((error as Error).message).to.contain('unconfirmed');
		});
		it('surfaces a failed transaction lookup', async () => {
			const error = await rejection(
				new BeignetChain(wallet).txBlockHeight(Buffer.alloc(32, 1))
			);
			expect(isTapError(error, BeignetErrorCode.Wallet)).to.equal(true);
		});
	});

	describe('waitForOutput', () => {
		it('skips mempool entries and returns the confirmed transaction paying the script', async () => {
			const tx = proof.decodeTx(funding.toBuffer());
			const script = funding.outs[1].script;
			serveHistory(
				new Map([
					[
						scriptHashOf(script),
						[
							{ tx_hash: 'ab'.repeat(32), height: 0 },
							{ tx_hash: funding.getId(), height: 4 }
						]
					]
				])
			);
			serveBlockOf(tx, 4);
			const fetched: string[] = [];
			const lookup = wallet.fetchTransactionDetails;
			wallet.fetchTransactionDetails = async (
				id
			): ReturnType<Wallet['fetchTransactionDetails']> => {
				fetched.push(id);
				return lookup(id);
			};
			const found = await new BeignetChain(wallet, {
				timeoutMs: 10000,
				pollIntervalMs: 1
			}).waitForOutput(script);
			expect(fetched).to.deep.equal([funding.getId()]);
			expect(found.outputIndex).to.equal(1);
			expect(found.block.height).to.equal(4);
			expect(proof.txid(found.tx).equals(funding.getHash())).to.equal(true);
		});
		it('refuses a history entry whose transaction does not pay the script', async () => {
			const script = Buffer.from([0x51, 0x20, ...Buffer.alloc(32, 6)]);
			serveHistory(
				new Map([
					[scriptHashOf(script), [{ tx_hash: funding.getId(), height: 4 }]]
				])
			);
			const error = await rejection(
				new BeignetChain(wallet, {
					timeoutMs: 10,
					pollIntervalMs: 1
				}).waitForOutput(script)
			);
			expect(isTapError(error, BeignetErrorCode.Timeout)).to.equal(true);
			const cause = (error as { cause?: unknown }).cause;
			expect(isTapError(cause, BeignetErrorCode.Chain)).to.equal(true);
			expect((cause as Error).message).to.contain('does not pay script');
		});
	});

	/** Headers 0 to `tip`, each linked to the one below, with given timestamps. */
	const serveHeaders = (
		timestamp: (height: number) => number
	): { fetched: number[] } => {
		const cache = new Map<number, proof.BlockHeader>();
		const at = (height: number): proof.BlockHeader => {
			const known = cache.get(height);
			if (known) return known;
			const header: proof.BlockHeader = {
				version: 1,
				prevBlock: height ? proof.blockHash(at(height - 1)) : Buffer.alloc(32),
				merkleRoot: Buffer.alloc(32),
				timestamp: timestamp(height),
				bits: 0x207fffff,
				nonce: 0
			};
			cache.set(height, header);
			return header;
		};
		const fetched: number[] = [];
		wallet.electrum.getBlockHex = async ({
			height = 0
		}): ReturnType<Wallet['electrum']['getBlockHex']> => {
			fetched.push(height);
			return ok(proof.encodeBlockHeader(at(height)).toString('hex'));
		};
		return { fetched };
	};
	const serveTip = (tip: { height: number }): void => {
		wallet.electrum.subscribeToHeader = async (): ReturnType<
			Wallet['electrum']['subscribeToHeader']
		> => ok({ height: tip.height, hash: '', hex: '' });
	};

	describe('meanBlockTimestamp', () => {
		it('takes the median over fewer than eleven blocks near genesis', async () => {
			const times = [10, 50, 20, 40, 30];
			const { fetched } = serveHeaders((h) => times[h]);
			serveTip({ height: 4 });
			const chain = new BeignetChain(wallet);
			await chain.currentHeight();
			expect(await chain.meanBlockTimestamp(4)).to.equal(30);
			expect([...fetched].sort()).to.deep.equal([0, 1, 2, 3, 4]);
			fetched.length = 0;
			expect(await chain.meanBlockTimestamp(0)).to.equal(10);
			expect(fetched).to.deep.equal([0]);
		});
	});

	describe('currentHeight', () => {
		it('reports the Electrum tip and drops cached headers above a lower tip', async () => {
			const { fetched } = serveHeaders((h) => h);
			const tip = { height: 100 };
			serveTip(tip);
			const chain = new BeignetChain(wallet);
			expect(await chain.currentHeight()).to.equal(100);
			await chain.meanBlockTimestamp(90);
			fetched.length = 0;
			await chain.meanBlockTimestamp(90);
			// Only the newest header of the window is fetched again.
			expect(fetched).to.deep.equal([90]);
			tip.height = 87;
			expect(await chain.currentHeight()).to.equal(87);
			fetched.length = 0;
			await chain.meanBlockTimestamp(90);
			expect([...fetched].sort()).to.deep.equal([88, 89, 90]);
		});
		it('surfaces an Electrum failure', async () => {
			wallet.electrum.subscribeToHeader = async (): ReturnType<
				Wallet['electrum']['subscribeToHeader']
			> => err('offline');
			const error = await rejection(new BeignetChain(wallet).currentHeight());
			expect(isTapError(error, BeignetErrorCode.Wallet)).to.equal(true);
		});
	});

	describe('signVirtualTx with singleTweak', () => {
		const hash = Buffer.alloc(32, 4);
		const tapTweaked = (internal: Buffer): Buffer =>
			Buffer.from(
				ecc.xOnlyPointAddTweak(
					internal.subarray(1),
					encoding.taggedHash('TapTweak', internal.subarray(1))
				)!.xOnlyPubkey
			);
		it('signs for the key plus the tweak, by key path and by script path', async () => {
			const key = await keys.deriveNextKey(212);
			const tweak = Buffer.alloc(32, 3);
			const internal = Buffer.from(
				ecc.pointAddScalar(key.pubKey, tweak, true)!
			);
			// The group key Go derives from the same raw key and tweak.
			expect(
				asset
					.groupPubKeyV0(key.pubKey, tweak, Buffer.alloc(0))
					.subarray(1)
					.equals(tapTweaked(internal))
			).to.equal(true);
			const keyPath = await keys.signVirtualTx({
				key,
				sigHash: hash,
				singleTweak: tweak
			});
			expect(ecc.verifySchnorr(hash, tapTweaked(internal), keyPath)).to.equal(
				true
			);
			const scriptPath = await keys.signVirtualTx({
				key,
				sigHash: hash,
				singleTweak: tweak,
				leafScript: Buffer.from([0x51])
			});
			expect(
				ecc.verifySchnorr(hash, internal.subarray(1), scriptPath)
			).to.equal(true);
			expect(
				ecc.verifySchnorr(hash, key.pubKey.subarray(1), scriptPath)
			).to.equal(false);
		});
		it('reduces a tweak at or above the group order', async () => {
			const key = await keys.deriveNextKey(212);
			const internal = Buffer.from(
				ecc.pointAddScalar(key.pubKey, scalar(1n), true)!
			);
			const signature = await keys.signVirtualTx({
				key,
				sigHash: hash,
				singleTweak: scalar(ORDER + 1n),
				leafScript: Buffer.from([0x51])
			});
			expect(ecc.verifySchnorr(hash, internal.subarray(1), signature)).to.equal(
				true
			);
		});
	});

	/** A 330 sat anchor at a TAP key of this wallet under its own script root. */
	const foreignAnchor = async (
		root: Buffer
	): Promise<{
		tx: Transaction;
		outputKey: Buffer;
		input: tapsend.AnchorTemplate['inputs'][number];
		output: tapsend.AnchorTemplate['outputs'][number];
	}> => {
		const key = await keys.deriveNextKey(212);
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
		tx.addInput(root, 0);
		tx.addOutput(script, 330);
		previous.set(tx.getId(), tx);
		const [d, tr] = tappsbt.bip32DerivationFromKeyDesc(
			{ pubKey: key.pubKey, ...key.locator },
			1
		);
		return {
			tx,
			outputKey,
			input: {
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
			},
			output: {
				internalKey: key.pubKey,
				bip32Derivation: [d],
				trBip32Derivation: [tr]
			}
		};
	};

	it('funds and signs a transfer that spends several anchors', async () => {
		const anchors = [
			await foreignAnchor(Buffer.alloc(32, 21)),
			await foreignAnchor(Buffer.alloc(32, 22))
		];
		const tpl: tapsend.AnchorTemplate = {
			tx: {
				version: 2,
				lockTime: 0,
				txIn: anchors.map((a) => ({
					prevOut: a.input.prevOut,
					sequence: 0xfffffffd,
					signatureScript: Buffer.alloc(0),
					witness: []
				})),
				txOut: [{ value: 660n, pkScript: anchors[0].input.anchor.pkScript }]
			},
			inputs: anchors.map((a) => a.input),
			outputs: [anchors[0].output]
		};
		const funded = await anchor.fundTransfer(tpl, 1, 'two-anchors');
		const psbt = Psbt.fromBase64(funded.psbt, { network: networks.regtest });
		expect(psbt.inputCount).to.equal(3);
		const signed = await anchor.signTransfer(funded.psbt);
		expect(proof.txid(signed).equals(proof.txid(funded.template.tx))).to.equal(
			true
		);
		const bitcoinTx = Transaction.fromBuffer(proof.encodeTx(signed));
		const prevOutputs = psbt.data.inputs.map((input) => input.witnessUtxo!);
		anchors.forEach((a, i) => {
			expect(
				bitcoinTx.ins[i].hash.equals(a.tx.getHash()),
				`input ${i}`
			).to.equal(true);
			const sigHash = bitcoinTx.hashForWitnessV1(
				i,
				prevOutputs.map((o) => o.script),
				prevOutputs.map((o) => o.value),
				Transaction.SIGHASH_DEFAULT
			);
			expect(
				ecc.verifySchnorr(sigHash, a.outputKey, bitcoinTx.ins[i].witness[0]),
				`input ${i}`
			).to.equal(true);
		});
		// The anchors' value pays the extra fee for their inputs, and the
		// wallet's change takes the rest, so no value is lost or created.
		const spent = prevOutputs.reduce((sum, o) => sum + o.value, 0);
		const paid = bitcoinTx.outs.reduce((sum, o) => sum + o.value, 0);
		expect(bitcoinTx.outs[0].value).to.equal(660);
		expect(spent - paid).to.be.within(1, 1000);
		await anchor.releaseFunding('two-anchors');
	});

	describe('webSocketMailboxTransport', () => {
		/** A socket whose events the test fires by hand. */
		const fakeSocket = (): {
			socket: MailboxSocket;
			fire(type: string, event?: { data?: unknown }): void;
			closes: number;
		} => {
			const handlers = new Map<
				string,
				((event: { data?: unknown }) => void)[]
			>();
			const state = {
				socket: {
					send: (): void => undefined,
					close: (): void => {
						state.closes++;
					},
					addEventListener: (type, handler): void => {
						handlers.set(type, [...(handlers.get(type) ?? []), handler]);
					}
				} as MailboxSocket,
				fire: (type: string, event: { data?: unknown } = {}): void => {
					for (const handler of handlers.get(type) ?? []) handler(event);
				},
				closes: 0
			};
			return state;
		};
		for (const event of ['error', 'close']) {
			it(`rejects the connection when the socket reports ${event} before opening`, async () => {
				const s = fakeSocket();
				const connecting = webSocketMailboxTransport(() => s.socket).connect(
					'ws://localhost',
					{}
				);
				s.fire(event);
				const error = await rejection(connecting);
				expect(
					isTapError(error, courier.CourierErrorCode.MailboxAuthentication)
				).to.equal(true);
				// A late open does not revive it.
				s.fire('open');
				expect(await rejection(connecting)).to.equal(error);
			});
		}
		it('rejects a pending receive and closes the socket on an unparseable message', async () => {
			const s = fakeSocket();
			const connecting = webSocketMailboxTransport(() => s.socket).connect(
				'ws://localhost',
				{}
			);
			s.fire('open');
			const stream = await connecting;
			const pending = stream.receive();
			s.fire('message', { data: '{"truncated":' });
			const error = await rejection(pending);
			expect(
				isTapError(error, courier.CourierErrorCode.MailboxProtocol)
			).to.equal(true);
			expect(s.closes).to.equal(1);
			// Sends fail too once the stream has failed.
			expect(
				isTapError(
					await rejection(stream.send({ auth_sig: {} })),
					courier.CourierErrorCode.MailboxProtocol
				)
			).to.equal(true);
		});
		it('reports an error after opening as a closed mailbox', async () => {
			const s = fakeSocket();
			const connecting = webSocketMailboxTransport(() => s.socket).connect(
				'ws://localhost',
				{}
			);
			s.fire('open');
			const stream = await connecting;
			const pending = stream.receive();
			s.fire('error');
			expect(
				isTapError(
					await rejection(pending),
					courier.CourierErrorCode.MailboxClosed
				)
			).to.equal(true);
		});
	});
});
