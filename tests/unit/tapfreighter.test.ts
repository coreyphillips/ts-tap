import {
	decodeFile,
	fileLastProof,
	encodeFile,
	newFile
} from '../../src/proof/file';
import { expect } from 'chai';
import { MemoryCourier } from '../../src/courier';
import { AddressVersion, type TapAddress } from '../../src/address';
import { AssetType, type OutPoint } from '../../src/asset/types';
import { decodeAsset } from '../../src/asset/codec';
import { encodeTx, decodeTx, txid, type MsgTx } from '../../src/proof/tx';
import type { AnchorTemplate } from '../../src/tapsend';
import {
	Freighter,
	memoryFreighterStores,
	SendState,
	ReceiveState,
	type FreighterConfig,
	type TransferChain,
	type TransferWallet,
	type SendParcelStore,
	type SendParcel,
	type ReceiveStore,
	type ReceiveRecord
} from '../../src/tapfreighter';
import {
	Minter,
	memoryMintStores,
	bip86ScriptKey,
	keyFromRecord
} from '../../src/tapgarden';
import { FakeWallet, FakeChain, TestKeys } from './tapgarden_fixtures';

class Wallet extends FakeWallet implements TransferWallet {
	transferFunds = 0;
	transferSigns = 0;
	async fundTransfer(
		template: AnchorTemplate
	): Promise<{ psbt: string; template: AnchorTemplate }> {
		this.transferFunds++;
		return { psbt: encodeTx(template.tx).toString('hex'), template };
	}
	async signTransfer(psbt: string): Promise<MsgTx> {
		this.transferSigns++;
		const tx = decodeTx(Buffer.from(psbt, 'hex'));
		for (const i of tx.txIn) i.witness = [Buffer.alloc(64, 1)];
		return tx;
	}
}
class Chain extends FakeChain implements TransferChain {
	constructor(private readonly walletRef: Wallet) {
		super(walletRef);
	}
	async isAnchorUnspent(
		outPoint: OutPoint,
		pkScript: Buffer
	): Promise<boolean> {
		const source = this.walletRef.broadcasts.find((tx) =>
			txid(tx).equals(outPoint.hash)
		);
		if (!source?.txOut[outPoint.index]?.pkScript.equals(pkScript)) return false;
		return !this.walletRef.broadcasts.some((tx) =>
			tx.txIn.some(
				(input) =>
					input.prevOut.index === outPoint.index &&
					input.prevOut.hash.equals(outPoint.hash)
			)
		);
	}
	async waitForOutput(
		pkScript: Buffer
	): ReturnType<TransferChain['waitForOutput']> {
		for (const tx of this.walletRef.broadcasts) {
			const outputIndex = tx.txOut.findIndex((o) =>
				o.pkScript.equals(pkScript)
			);
			if (outputIndex >= 0)
				return { tx, outputIndex, block: await this.waitForConfirmation(tx) };
		}
		throw new Error('output not found');
	}
}
const env = async (
	activationHeight?: number,
	passive = false
): Promise<{
	cfg: FreighterConfig;
	receiverCfg: FreighterConfig;
	freighter: Freighter;
	receiver: Freighter;
	wallet: Wallet;
	minter: Minter;
}> => {
	const wallet = new Wallet();
	const chain = new Chain(wallet);
	const keys = new TestKeys();
	const stores = memoryFreighterStores();
	const courier = new MemoryCourier();
	const cfg: FreighterConfig = {
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		activationHeight,
		courier: () => courier
	};
	const minter = new Minter({
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		activationHeight
	});
	await minter.queue({
		name: 'flow asset',
		type: AssetType.Normal,
		amount: 1000n
	});
	if (passive)
		await minter.queue({
			name: 'passive',
			type: AssetType.Normal,
			amount: 123n
		});
	const m = await minter.finalize({ feeRate: 1 });
	await minter.waitForConfirmation(m.batchId);
	const receiverKeys = new TestKeys(Buffer.alloc(32, 33));
	const receiverCfg = {
		...cfg,
		keyRing: receiverKeys,
		signer: receiverKeys,
		stores: memoryFreighterStores()
	};
	return {
		cfg,
		receiverCfg,
		freighter: new Freighter(cfg),
		receiver: new Freighter(receiverCfg),
		wallet,
		minter
	};
};
const address = async (
	e: Awaited<ReturnType<typeof env>>,
	amount: bigint,
	version: number = AddressVersion.V1
): Promise<TapAddress> => {
	const [a] = await e.minter.listAssets();
	return e.receiver.createAddress({
		genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
		amount,
		version,
		proofCourierAddr:
			version === AddressVersion.V2
				? 'authmailbox+universerpc://localhost:10029'
				: 'universerpc://localhost:10029'
	});
};

describe('tapfreighter flows', () => {
	it('normalizes odd-y BIP86 outputs to the canonical script key accepted by tapd', () => {
		const raw = Buffer.from(
			'031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
			'hex'
		);
		expect(bip86ScriptKey(raw).toString('hex')).equal(
			'028c5db7f797196d6edc4dd7df6048f4ea6b883a6af6af032342088f436543790f'
		);
	});

	for (const activationHeight of [undefined, 1]) {
		it(`sends, receives, sends change, carries passive assets and burns (${
			activationHeight ?? 'no activation'
		})`, async () => {
			const e = await env(activationHeight, true);
			const addr = await address(e, 400n);
			const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			expect(sent.state).to.equal(SendState.WaitTxConf);
			await e.freighter.waitForConfirmation(sent.id);
			await e.receiver.receive(addr);
			expect(
				(await e.freighter.listBalances()).map((b) => b.balance).sort()
			).deep.equal([123n, 600n]);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			const next = await address(e, 100n);
			const second = await e.freighter.send({ addresses: [next], feeRate: 1 });
			await e.freighter.waitForConfirmation(second.id);
			await e.receiver.receive(next);
			const balance = (await e.freighter.listBalances()).find(
				(b) => b.name === 'flow asset'
			)!;
			expect(balance.balance).equal(500n);
			const burn = await e.freighter.burn({
				assetId: Buffer.from(balance.assetId, 'hex'),
				amount: 200n,
				feeRate: 1
			});
			await e.freighter.waitForConfirmation(burn.id);
			expect(
				(await e.freighter.listBalances()).find((b) => b.name === 'flow asset')!
					.balance
			).equal(300n);
		});
	}
	it('receives a V2 fragment and spends its unique script key', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		const [a] = (await e.receiver.listAssets()).filter(
			(record) => !record.spent && !record.watchOnly
		);
		expect(a.scriptKeyTweak).to.have.length(64);
		const back = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
			amount: 200n,
			version: AddressVersion.V2,
			proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
		});
		const sent = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(sent.id);
		await e.freighter.receive(back);
		expect((await e.receiver.listBalances())[0].balance).equal(200n);
		expect((await e.freighter.listBalances())[0].balance).equal(800n);
	});
	for (const amount of [500n, 1500n]) {
		it(`receives an unknown group through a V2 address (${amount} across tranches)`, async () => {
			const e = await env(1);
			const courier = e.cfg.courier!('universerpc://localhost:10029');
			const minter = new Minter({
				...e.cfg,
				wallet: e.wallet,
				proofPublisher: courier
			});
			await minter.queue({
				name: 'group anchor',
				type: AssetType.Normal,
				amount: 1000n,
				newGroup: true
			});
			let m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			const group = (await minter.listAssets()).find(
				(a) => a.name === 'group anchor'
			)!;
			await minter.queue({
				name: 'group reissue',
				type: AssetType.Normal,
				amount: 1000n,
				groupKey: Buffer.from(group.groupKey!, 'hex')
			});
			m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			if (amount === 500n) {
				const burned = await e.freighter.burn({
					assetId: Buffer.from(group.assetId, 'hex'),
					amount: 1000n,
					feeRate: 1
				});
				await e.freighter.waitForConfirmation(burned.id);
			}
			const a = decodeAsset(Buffer.from(group.asset, 'hex'));
			const addr = await e.receiver.createAddress({
				genesis: a.genesis,
				groupKey: Buffer.from(group.groupKey!, 'hex'),
				amount,
				version: AddressVersion.V2,
				proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
			});
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await e.receiver.receive(addr);
			expect(
				(await e.receiver.listBalances()).reduce(
					(sum, b) => sum + b.balance,
					0n
				)
			).equal(amount);
			expect(await e.receiverCfg.stores.assets.getGroup(group.groupKey!)).equal(
				undefined
			);
			const received = (await e.receiver.listAssets()).find(
				(record) => !record.spent && !record.watchOnly
			)!;
			const burned = await e.receiver.burn({
				assetId: Buffer.from(received.assetId, 'hex'),
				amount: 100n,
				feeRate: 1
			});
			await e.receiver.waitForConfirmation(burned.id);
		});
	}
	it('reuses a V2 address and merges its distinct outpoint balances', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		let p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receiveNext(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(800n);
		const [a] = await e.receiver.listAssets();
		const burn = await e.receiver.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 800n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burn.id);
		expect(await e.receiver.listBalances()).deep.equal([]);
	});
	it('sends explicit amounts to a reusable variable-amount V2 address', async () => {
		const e = await env(1);
		const addr = await address(e, 0n, AddressVersion.V2);
		let p = await e.freighter.send({
			addresses: [addr],
			amounts: [400n],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		p = await e.freighter.send({
			addresses: [addr],
			amounts: [200n],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receiveNext(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(600n);
	});
	it('does not resurrect a received asset spent before mailbox acknowledgment retries', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const courier = e.cfg.courier!('authmailbox+universerpc://localhost:10029');
		const ack = courier.acknowledgeAddress!.bind(courier);
		let stopped = false;
		courier.acknowledgeAddress = async (a, proofs): Promise<void> => {
			if (!stopped) {
				stopped = true;
				throw new Error('stopped before acknowledgment');
			}
			await ack(a, proofs);
		};
		try {
			await e.receiver.receive(addr);
		} catch {}
		expect(stopped).equal(true);
		const [a] = await e.receiver.listAssets();
		const burned = await e.receiver.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 400n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burned.id);
		await new Freighter(e.receiverCfg).receive(addr);
		expect(await e.receiver.listBalances()).deep.equal([]);
	});
	it('keeps a tombstone when moving a passive asset after a full send', async () => {
		const e = await env(1, true);
		const addr = await address(e, 1000n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const passive = (await e.freighter.listAssets()).find(
			(a) => a.name === 'passive' && !a.spent
		)!;
		const dest = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(passive.asset, 'hex')).genesis,
			amount: 123n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const moved = await e.freighter.send({ addresses: [dest], feeRate: 1 });
		await e.freighter.waitForConfirmation(moved.id);
		await e.receiver.receive(dest);
		expect(
			(await e.receiver.listBalances()).find((b) => b.name === 'passive')!
				.balance
		).equal(123n);
	});
	it('reserves persisted selections before another parcel can select them', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const first = await e.freighter.queueSend({
			addresses: [addr],
			feeRate: 1
		});
		await e.freighter.advance(first.id, SendState.VirtualSign);
		const second = new Freighter(e.cfg);
		const p = await second.queueSend({ addresses: [addr], feeRate: 1 });
		let rejected = false;
		try {
			await second.advance(p.id);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		await e.freighter.advance(first.id);
		expect(e.wallet.transferFunds).equal(1);
	});
	it('an atomic reservation cannot resurrect a spent input', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
		const selected = await e.freighter.advance(p.id, SendState.VirtualSign);
		const input = selected.inputs![0];
		await e.cfg.stores.assets.putAsset({ ...input, spent: true });
		let rejected = false;
		try {
			await e.freighter.advance(p.id);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect((await e.cfg.stores.assets.listAssets())[0].spent).equal(true);
		expect(e.wallet.transferFunds).equal(0);
	});
	it('serializes competing sends across coordinators sharing one store', async () => {
		const e = await env();
		const addr = await address(e, 700n);
		const other = new Freighter(e.cfg);
		const outcomes = await Promise.allSettled([
			e.freighter.send({ addresses: [addr], feeRate: 1 }),
			other.send({ addresses: [addr], feeRate: 1 })
		]);
		expect(outcomes.filter((o) => o.status === 'fulfilled')).length(1);
		expect(e.wallet.transferFunds).equal(1);
	});
	it('rebroadcasts the saved transaction after an uncertain broadcast failure', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const base = e.wallet.broadcast.bind(e.wallet);
		let failed = false;
		e.wallet.broadcast = async (tx): Promise<void> => {
			await base(tx);
			if (!failed) {
				failed = true;
				throw new Error('connection lost after broadcast');
			}
		};
		const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
		try {
			await e.freighter.advance(p.id);
		} catch {}
		await new Freighter(e.cfg).resume();
		expect(e.wallet.transferFunds).equal(1);
		expect(e.wallet.transferSigns).equal(1);
		expect(e.wallet.broadcastTxids().size).equal(2);
	});
	it('rejects a proof offered as owned with the wrong public derivation', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex')
		);
		const scriptKey = await e.receiverCfg.keyRing.deriveNextKey(212);
		const anchorKey = await e.receiverCfg.keyRing.deriveNextKey(212);
		let rejected = false;
		try {
			await e.receiver.importProof(bytes, { scriptKey, anchorKey });
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect(await e.receiver.listAssets()).deep.equal([]);
	});
	it('rejects corrupt proof imports without storing anything', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex'),
			a.anchorOutPoint
		);
		bytes[bytes.length - 1] ^= 1;
		let rejected = false;
		try {
			await e.receiver.importProof(bytes);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect(await e.receiver.listAssets()).deep.equal([]);
	});
	it('rejects a proof whose hash chain is valid but commitment is invalid without writes', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const original = decodeFile(
			await e.freighter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		);
		const proof = fileLastProof(original);
		proof.asset.amount += 1n;
		const invalid = encodeFile(newFile(original.version, [proof]));
		let rejected = false;
		try {
			await e.receiver.importProof(invalid);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect(await e.receiver.listAssets()).deep.equal([]);
	});
	it('retries mint publication without resurrecting assets spent after confirmation', async () => {
		const e = await env();
		let publications = 0;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: {
				deliverProof: async (): Promise<void> => {
					if (++publications === 1) throw new Error('courier unavailable');
				}
			}
		});
		await minter.queue({
			name: 'published',
			type: AssetType.Normal,
			amount: 200n
		});
		const mint = await minter.finalize({ feeRate: 1 });
		try {
			await minter.waitForConfirmation(mint.batchId);
		} catch {}
		const a = (await minter.listAssets()).find((r) => r.name === 'published')!;
		const burn = await e.freighter.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(burn.id);
		await minter.resume();
		expect(publications).equal(2);
		expect(
			(await e.freighter.listBalances()).find((b) => b.name === 'published')!
				.balance
		).equal(100n);
	});
	it('spends a restored proof whose internal key uses the opposite compressed parity', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const original = decodeFile(
			await e.freighter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		);
		const proof = fileLastProof(original);
		proof.inclusionProof.internalKey[0] ^= 1;
		const restored = new Freighter({
			...e.cfg,
			stores: memoryFreighterStores()
		});
		await restored.importProof(encodeFile(newFile(original.version, [proof])), {
			scriptKey: keyFromRecord(a.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(a.anchorKeyDescriptor!)
		});
		const burn = await restored.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 1000n,
			feeRate: 1
		});
		await restored.waitForConfirmation(burn.id);
		expect(await restored.listBalances()).deep.equal([]);
	});
	it('archives a historical proof as spent when restoring into fresh stores', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex')
		);
		const burn = await e.freighter.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 1000n,
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(burn.id);
		const restored = new Freighter({
			...e.cfg,
			stores: memoryFreighterStores()
		});
		const imported = await restored.importProof(bytes, {
			scriptKey: keyFromRecord(a.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(a.anchorKeyDescriptor!)
		});
		expect(imported.spent).equal(true);
		expect(await restored.listBalances()).deep.equal([]);
		expect(
			(
				await restored.exportProof(
					Buffer.from(a.assetId, 'hex'),
					Buffer.from(a.scriptKey, 'hex'),
					a.anchorOutPoint
				)
			).equals(bytes)
		).equal(true);
	});
	it('rejects coin selection after an external transaction spends the anchor', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const minted = decodeFile(
			await e.freighter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		);
		const proof = fileLastProof(minted);
		await e.wallet.broadcast({
			version: 2,
			txIn: [
				{
					prevOut: {
						hash: txid(proof.anchorTx),
						index: proof.inclusionProof.outputIndex
					},
					signatureScript: Buffer.alloc(0),
					witness: [],
					sequence: 0xffffffff
				}
			],
			txOut: [{ value: 1n, pkScript: Buffer.from([0x6a]) }],
			lockTime: 0
		});
		const addr = await address(e, 100n);
		let code = '';
		try {
			await e.freighter.send({ addresses: [addr], feeRate: 1 });
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('tapfreighter.anchor_spent');
		expect(e.wallet.transferFunds).equal(0);
	});
	it('imports unknown ownership as watch-only and preserves distinct outpoint proofs', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex'),
			a.anchorOutPoint
		);
		await e.receiver.importProof(bytes);
		expect(await e.receiver.listBalances()).deep.equal([]);
		const store = memoryMintStores().proofs;
		await store.putProofFile('id', 'key', Buffer.from('one'), 'tx:0');
		await store.putProofFile('id', 'key', Buffer.from('two'), 'tx:1');
		expect((await store.getProofFile('id', 'key', 'tx:0'))!.toString()).equal(
			'one'
		);
		expect((await store.getProofFile('id', 'key', 'tx:1'))!.toString()).equal(
			'two'
		);
	});
	for (
		let state = SendState.VirtualCommitmentSelect;
		state <= SendState.Complete;
		state++
	) {
		it(`resumes a send persisted at stage ${state} without a second anchor`, async () => {
			const e = await env();
			const addr = await address(e, 400n);
			const inner = e.cfg.stores.parcels;
			let stopped = false;
			const stopping: SendParcelStore = {
				getParcel: (id) => inner.getParcel(id),
				listParcels: () => inner.listParcels(),
				putParcel: async (p: SendParcel): Promise<void> => {
					await inner.putParcel(p);
					if (!stopped && p.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			const f = new Freighter({
				...e.cfg,
				stores: { ...e.cfg.stores, parcels: stopping }
			});
			const p = await f.queueSend({ addresses: [addr], feeRate: 1 });
			try {
				await f.advance(p.id);
			} catch {}
			expect(stopped).equal(true);
			await new Freighter(e.cfg).resume();
			expect((await inner.getParcel(p.id))!.state).equal(SendState.Complete);
			expect(e.wallet.transferFunds).equal(1);
			expect(e.wallet.transferSigns).equal(1);
			const sends = e.wallet.broadcasts.filter((t) =>
				t.txIn.some((i) => i.prevOut.hash.equals(txid(e.wallet.broadcasts[0])))
			);
			expect(new Set(sends.map((t) => txid(t).toString('hex'))).size).equal(1);
		});
	}
	for (
		let state = SendState.VirtualCommitmentSelect;
		state <= SendState.Complete;
		state++
	) {
		it(`resumes a burn persisted at stage ${state}`, async () => {
			const e = await env();
			const [a] = await e.minter.listAssets();
			const inner = e.cfg.stores.parcels;
			let stopped = false;
			const stopping: SendParcelStore = {
				getParcel: (id) => inner.getParcel(id),
				listParcels: () => inner.listParcels(),
				putParcel: async (p): Promise<void> => {
					await inner.putParcel(p);
					if (!stopped && p.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			const f = new Freighter({
				...e.cfg,
				stores: { ...e.cfg.stores, parcels: stopping }
			});
			const p = await f.queueBurn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 400n,
				feeRate: 1
			});
			try {
				await f.advance(p.id);
			} catch {}
			expect(stopped).equal(true);
			await new Freighter(e.cfg).resume();
			expect((await e.freighter.listBalances())[0].balance).equal(600n);
			expect(e.wallet.transferFunds).equal(1);
			expect(e.wallet.transferSigns).equal(1);
		});
	}
	for (const state of [
		ReceiveState.Located,
		ReceiveState.Verified,
		ReceiveState.Complete
	]) {
		it(`resumes a receive persisted at stage ${state}`, async () => {
			const e = await env();
			const addr = await address(e, 400n);
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			const inner = e.receiverCfg.stores.receives;
			let stopped = false;
			const stopping: ReceiveStore = {
				getReceive: (id) => inner.getReceive(id),
				listReceives: () => inner.listReceives(),
				putReceive: async (r: ReceiveRecord): Promise<void> => {
					await inner.putReceive(r);
					if (!stopped && r.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			try {
				await new Freighter({
					...e.receiverCfg,
					stores: { ...e.receiverCfg.stores, receives: stopping }
				}).receive(addr);
			} catch {}
			expect(stopped).equal(true);
			await new Freighter(e.receiverCfg).receive(addr);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
		});
	}
});
