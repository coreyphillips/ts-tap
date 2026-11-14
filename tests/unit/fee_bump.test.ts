import { createHash } from 'crypto';
import { expect } from 'chai';
import { AddressVersion, type TapAddress } from '../../src/address';
import { decodeAsset } from '../../src/asset/codec';
import { formatOutPoint } from '../../src/asset/genesis';
import { AssetType, type OutPoint } from '../../src/asset/types';
import { MemoryCourier } from '../../src/courier';
import { isTapError } from '../../src/errors';
import type { AnchorBlock } from '../../src/proof/create';
import { decodeFile } from '../../src/proof/file';
import { decodeTx, encodeTx, txid, type MsgTx } from '../../src/proof/tx';
import { verifyFile } from '../../src/proof/verify';
import type { AnchorTemplate } from '../../src/tapsend';
import {
	Freighter,
	memoryFreighterStores,
	SendState,
	TapfreighterErrorCode,
	type FreighterConfig,
	type SendParcel,
	type TransferChain,
	type TransferWallet
} from '../../src/tapfreighter';
import {
	BatchState,
	Minter,
	TapgardenErrorCode,
	type FundedGenesis
} from '../../src/tapgarden';
import { FakeChain, FakeWallet, TestKeys } from './tapgarden_fixtures';

const hash = (s: string): Buffer => createHash('sha256').update(s).digest();
const hexId = (tx: MsgTx): string => txid(tx).toString('hex');

/** Funds without fee inputs, and replaces by adding one fee input per bump. */
class Wallet extends FakeWallet implements TransferWallet {
	released: string[] = [];
	moveGenesis = false;
	/** Funds with one fee input, and has each bump replace it. */
	feeInput = false;
	reject?: Error;
	async broadcast(tx: MsgTx): Promise<void> {
		if (this.reject) throw this.reject;
		return super.broadcast(tx);
	}
	async fundTransfer(
		template: AnchorTemplate
	): Promise<{ psbt: string; template: AnchorTemplate }> {
		if (!this.feeInput)
			return { psbt: encodeTx(template.tx).toString('hex'), template };
		return this.bumpTransfer(template, 1);
	}
	async fundChild(
		parent: MsgTx,
		assetOutputs: readonly number[]
	): Promise<MsgTx> {
		return {
			version: 2,
			lockTime: 0,
			txIn: [
				{
					prevOut: { hash: txid(parent), index: assetOutputs.length },
					signatureScript: Buffer.alloc(0),
					witness: [],
					sequence: 0xffffffff
				}
			],
			txOut: [{ value: 1000n, pkScript: Buffer.alloc(34, 1) }]
		};
	}
	async signTransfer(psbt: string): Promise<MsgTx> {
		const tx = decodeTx(Buffer.from(psbt, 'hex'));
		for (const i of tx.txIn) i.witness = [Buffer.alloc(64, 1)];
		return tx;
	}
	async bumpTransfer(
		template: AnchorTemplate,
		feeRate: number
	): Promise<{ psbt: string; template: AnchorTemplate }> {
		const prevOut = { hash: hash(`fee ${feeRate}`), index: 0 };
		const tx = decodeTx(encodeTx(template.tx));
		const funded = this.feeInput && feeRate > 1;
		if (funded) tx.txIn.pop();
		tx.txIn.push({
			prevOut,
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0xfffffffd
		});
		const inputs = funded ? template.inputs.slice(0, -1) : template.inputs;
		return {
			psbt: encodeTx(tx).toString('hex'),
			template: {
				...template,
				tx,
				inputs: [...inputs, { ...template.inputs[0], prevOut }]
			}
		};
	}
	async bumpGenesis(req: {
		psbt: string;
		feeRate: number;
	}): Promise<FundedGenesis> {
		const tx = decodeTx(Buffer.from(req.psbt, 'hex'));
		tx.txOut[1] = { ...tx.txOut[1], value: tx.txOut[1].value - 1000n };
		if (this.moveGenesis)
			tx.txIn[0] = {
				...tx.txIn[0],
				prevOut: { hash: hash('moved'), index: 0 }
			};
		for (const i of tx.txIn) i.witness = [];
		return {
			psbt: encodeTx(tx).toString('hex'),
			genesisPoint: tx.txIn[0].prevOut,
			anchorOutputIndex: 0,
			p2trOutputs: this.changeOutputs
		};
	}
	changeOutputs: FundedGenesis['p2trOutputs'] = [];
	async fundGenesis(
		req: Parameters<FakeWallet['fundGenesis']>[0]
	): Promise<FundedGenesis> {
		const funded = await super.fundGenesis(req);
		this.changeOutputs = funded.p2trOutputs;
		return funded;
	}
	async releaseFunding(reservationId: string): Promise<void> {
		this.released.push(reservationId);
	}
}

/**
 * Confirms only the transactions let through, and reports confirmed spends
 * that tests set, as a chain where a version is stuck in the mempool.
 */
class Chain extends FakeChain implements TransferChain {
	hold = false;
	readonly spends = new Map<string, { txid: Buffer; height: number }>();
	private readonly allowed = new Set<string>();
	private waiters: (() => void)[] = [];
	constructor(private readonly walletRef: Wallet) {
		super(walletRef);
	}
	allow(tx: MsgTx): void {
		this.allowed.add(hexId(tx));
		for (const w of this.waiters.splice(0)) w();
	}
	/** Holds a transaction back again, as after a reorg it does not confirm in. */
	forbid(tx: MsgTx): void {
		this.allowed.delete(hexId(tx));
	}
	async waitForConfirmation(
		tx: MsgTx,
		minConfirmations?: number
	): Promise<AnchorBlock> {
		while (this.hold && !this.allowed.has(hexId(tx)))
			await new Promise<void>((r) => this.waiters.push(r));
		return super.waitForConfirmation(tx, minConfirmations);
	}
	async confirmedSpend(
		op: OutPoint
	): Promise<{ txid: Buffer; height: number } | undefined> {
		return this.spends.get(formatOutPoint(op));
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
				(i) =>
					i.prevOut.index === outPoint.index &&
					i.prevOut.hash.equals(outPoint.hash)
			)
		);
	}
	async waitForOutput(): ReturnType<TransferChain['waitForOutput']> {
		throw new Error('not used');
	}
}

const setup = async (): Promise<{
	wallet: Wallet;
	chain: Chain;
	minter: Minter;
	freighter: Freighter;
	receiver: Freighter;
	cfg: FreighterConfig;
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
		conflictCheckInterval: 5,
		courier: () => courier
	};
	const minter = new Minter({
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		conflictCheckInterval: 5
	});
	await minter.queue({ name: 'bump', type: AssetType.Normal, amount: 1000n });
	await minter.waitForConfirmation(
		(await minter.finalize({ feeRate: 1 })).batchId
	);
	const receiverKeys = new TestKeys(Buffer.alloc(32, 33));
	const receiver = new Freighter({
		...cfg,
		keyRing: receiverKeys,
		signer: receiverKeys,
		stores: memoryFreighterStores()
	});
	return {
		wallet,
		chain,
		minter,
		freighter: new Freighter(cfg),
		receiver,
		cfg
	};
};

const address = async (
	e: Awaited<ReturnType<typeof setup>>,
	amount: bigint
): Promise<TapAddress> => {
	const [a] = await e.minter.listAssets();
	return e.receiver.createAddress({
		genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
		amount,
		version: AddressVersion.V1,
		proofCourierAddr: 'universerpc://localhost:10029'
	});
};

/** A send stuck at WaitTxConf, with a waitForConfirmation() in flight. */
const stuck = async (
	e: Awaited<ReturnType<typeof setup>>
): Promise<{ sent: SendParcel; done: Promise<SendParcel> }> => {
	e.chain.hold = true;
	const sent = await e.freighter.send({
		addresses: [await address(e, 400n)],
		feeRate: 1
	});
	const done = e.freighter.waitForConfirmation(sent.id);
	done.catch(() => undefined);
	await new Promise((r) => setTimeout(r, 20));
	return { sent, done };
};

const expectProvenIn = async (
	e: Awaited<ReturnType<typeof setup>>,
	p: SendParcel,
	tx: MsgTx
): Promise<void> => {
	expect(p.state).to.equal(SendState.Complete);
	expect(hexId(decodeTx(Buffer.from(p.signedTx!, 'hex')))).to.equal(hexId(tx));
	expect(p.proofs).to.not.be.empty;
	for (const f of p.proofs!) {
		expect(f.locator.anchorOutPoint.split(':')[0]).to.equal(
			formatOutPoint({ hash: txid(tx), index: 0 }).split(':')[0]
		);
		await verifyFile(
			decodeFile(Buffer.from(f.file!, 'hex')),
			e.freighter.verifierContext()
		);
	}
	expect(
		(await e.freighter.listBalances()).map((b) => b.balance)
	).to.deep.equal([600n]);
};

/** Fails the next save of TransferProofs, after the output records are stored. */
const failProofsSave = (e: Awaited<ReturnType<typeof setup>>): void => {
	const parcels = e.cfg.stores.parcels;
	const put = parcels.putParcel.bind(parcels);
	parcels.putParcel = async (p): Promise<void> => {
		if (p.state !== SendState.TransferProofs) return put(p);
		parcels.putParcel = put;
		throw new Error('disk full');
	};
};

/** Fails the next save of Finalized, after the minted records are stored. */
const failFinalizedSave = (e: Awaited<ReturnType<typeof setup>>): void => {
	const batches = e.cfg.stores.batches;
	const put = batches.putBatch.bind(batches);
	batches.putBatch = async (b): Promise<void> => {
		if (b.state !== BatchState.Finalized) return put(b);
		batches.putBatch = put;
		throw new Error('disk full');
	};
};

const expectDiskFull = async (wait: Promise<unknown>): Promise<void> => {
	try {
		await wait;
		expect.fail('completed');
	} catch (error) {
		expect((error as Error).message).to.equal('disk full');
	}
};

/** The anchors of the batch's records that count in balances. */
const liveMinted = async (
	e: Awaited<ReturnType<typeof setup>>,
	batchId: string
): Promise<string[]> =>
	(await e.minter.listAssets())
		.filter((a) => a.batchId === batchId && !a.spent && !a.spentExternally)
		.map((a) => a.anchorOutPoint);

describe('fee bumping', () => {
	it('replaces a stuck send and proves the replacement once it confirms', async () => {
		const e = await setup();
		const { sent, done } = await stuck(e);
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const bumped = await e.freighter.bumpFee(sent.id, 5);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		expect(hexId(replacement)).to.not.equal(hexId(original));
		expect(bumped.replaced).to.have.length(1);
		expect(e.wallet.broadcastTxids().has(hexId(replacement))).to.equal(true);
		// Same asset inputs and outputs, one more fee input.
		expect(replacement.txIn.length).to.equal(original.txIn.length + 1);
		expect(replacement.txOut).to.deep.equal(original.txOut);
		e.chain.allow(replacement);
		await expectProvenIn(e, await done, replacement);
	});

	it('completes on the original when it confirms after a bump', async () => {
		const e = await setup();
		const { sent, done } = await stuck(e);
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		await e.freighter.bumpFee(sent.id, 5);
		e.chain.allow(original);
		const p = await done;
		await expectProvenIn(e, p, original);
		expect(p.feeRate).to.equal(5);
	});

	it('completes on the original when its wait failed once after a bump', async () => {
		const e = await setup();
		const { sent, done } = await stuck(e);
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const wait = e.chain.waitForConfirmation.bind(e.chain);
		let failOnce = true;
		e.chain.waitForConfirmation = async (tx, n): Promise<AnchorBlock> => {
			if (failOnce && hexId(tx) === hexId(original)) {
				failOnce = false;
				throw new Error('connection reset');
			}
			return wait(tx, n);
		};
		await e.freighter.bumpFee(sent.id, 5);
		await new Promise((r) => setTimeout(r, 20));
		expect(failOnce).to.equal(false);
		e.chain.allow(original);
		await expectProvenIn(e, await done, original);
	});

	it('completes on the replacement when the original is reorged out before the proofs are stored', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const bumped = await e.freighter.bumpFee(sent.id, 5);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		e.chain.allow(original);
		const confirmed = await e.freighter.advance(
			sent.id,
			SendState.StorePostAnchorTxConf
		);
		expect(confirmed.state).to.equal(SendState.StorePostAnchorTxConf);
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		e.chain.allow(replacement);
		const p = await e.freighter.waitForConfirmation(sent.id);
		await expectProvenIn(e, p, replacement);
	});

	it('drops the records a reorged original left when the replacement confirms', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const bumped = await e.freighter.bumpFee(sent.id, 5);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		// The original's output records are stored, then storing TransferProofs fails.
		const parcels = e.cfg.stores.parcels;
		const put = parcels.putParcel.bind(parcels);
		parcels.putParcel = async (p): Promise<void> => {
			if (p.state !== SendState.TransferProofs) return put(p);
			parcels.putParcel = put;
			throw new Error('disk full');
		};
		e.chain.allow(original);
		try {
			await e.freighter.waitForConfirmation(sent.id);
			expect.fail('completed');
		} catch (error) {
			expect((error as Error).message).to.equal('disk full');
		}
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		e.chain.allow(replacement);
		const p = await e.freighter.waitForConfirmation(sent.id);
		await expectProvenIn(e, p, replacement);
	});

	it('keeps the outputs of a version that confirms again after a second reorg', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const bumped = await e.freighter.bumpFee(sent.id, 5);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		failProofsSave(e);
		e.chain.allow(original);
		await expectDiskFull(e.freighter.waitForConfirmation(sent.id));
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		failProofsSave(e);
		e.chain.allow(replacement);
		await expectDiskFull(e.freighter.waitForConfirmation(sent.id));
		e.chain.reorgOut(replacement);
		e.chain.forbid(replacement);
		e.chain.allow(original);
		const p = await e.freighter.waitForConfirmation(sent.id);
		await expectProvenIn(e, p, original);
	});

	it('drops the outputs a reorged version stored when its send is abandoned', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		failProofsSave(e);
		e.chain.allow(original);
		await expectDiskFull(e.freighter.waitForConfirmation(sent.id));
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		e.chain.spends.set(formatOutPoint(original.txIn[0].prevOut), {
			txid: hash('conflict'),
			height: await e.chain.currentHeight()
		});
		try {
			await e.freighter.waitForConfirmation(sent.id);
			expect.fail('completed');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.ParcelAbandoned)).to.equal(
				true
			);
		}
		expect(await e.freighter.listBalances()).to.deep.equal([]);
	});

	it('gives back the asset inputs when a reorged send is abandoned on its fee input', async () => {
		const e = await setup();
		e.wallet.feeInput = true;
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		failProofsSave(e);
		e.chain.allow(original);
		await expectDiskFull(e.freighter.waitForConfirmation(sent.id));
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		// The conflict evicted the original, so its asset input is unspent again.
		const id = hexId(original);
		for (let i = e.wallet.broadcasts.length - 1; i >= 0; i--)
			if (hexId(e.wallet.broadcasts[i]) === id)
				e.wallet.broadcasts.splice(i, 1);
		e.chain.spends.set(
			formatOutPoint(original.txIn[original.txIn.length - 1].prevOut),
			{ txid: hash('conflict'), height: await e.chain.currentHeight() }
		);
		try {
			await e.freighter.waitForConfirmation(sent.id);
			expect.fail('completed');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.ParcelAbandoned)).to.equal(
				true
			);
		}
		expect(
			(await e.freighter.listBalances()).map((b) => b.balance)
		).to.deep.equal([1000n]);
	});

	it('finds a version a restarted freighter did not wait on', async () => {
		const e = await setup();
		const { sent, done } = await stuck(e);
		// A bump through another coordinator does not wake this wait at once,
		// so the confirmed spend of its input can look like a conflict until settled.
		const other = new Freighter(e.cfg);
		const bumped = await other.bumpFee(sent.id, 3);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		const [input] = replacement.txIn;
		e.chain.spends.set(formatOutPoint(input.prevOut), {
			txid: txid(replacement),
			height: await e.chain.currentHeight()
		});
		e.chain.allow(replacement);
		await expectProvenIn(e, await done, replacement);
	});

	it('refuses to bump a send that is not waiting, or to a lower rate', async () => {
		const e = await setup();
		const { sent } = await stuck(e);
		for (const [rate, code] of [
			[1, TapfreighterErrorCode.InvalidRequest],
			[Number.NaN, TapfreighterErrorCode.InvalidRequest]
		] as const)
			try {
				await e.freighter.bumpFee(sent.id, rate);
				expect.fail('bumped');
			} catch (error) {
				expect(isTapError(error, code)).to.equal(true);
			}
		const queued = await e.freighter.queueSend({
			addresses: [await address(e, 1n)],
			feeRate: 1
		});
		try {
			await e.freighter.bumpFee(queued.id, 9);
			expect.fail('bumped');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.NotBumpable)).to.equal(
				true
			);
		}
	});

	it('abandons a send whose asset input a conflicting transaction spent', async () => {
		const e = await setup();
		const { sent, done } = await stuck(e);
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		// No conflict yet: the send could still confirm.
		try {
			await e.freighter.abandon(sent.id);
			expect.fail('abandoned');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.NotCancellable)).to.equal(
				true
			);
		}
		const conflict = hash('conflict');
		e.chain.spends.set(formatOutPoint(original.txIn[0].prevOut), {
			txid: conflict,
			height: await e.chain.currentHeight()
		});
		try {
			await done;
			expect.fail('completed');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.ParcelAbandoned)).to.equal(
				true
			);
		}
		const p = await e.freighter.getParcel(sent.id);
		expect(p.state).to.equal(SendState.Abandoned);
		expect(p.conflict).to.equal(
			Buffer.from(conflict).reverse().toString('hex')
		);
		expect(e.wallet.released).to.include(`send:${sent.id}`);
		const assets = await e.minter.listAssets();
		expect(assets.every((a) => a.reservedBy === undefined)).to.equal(true);
		expect((await e.freighter.resume()).map((o) => o.id)).to.not.include(
			sent.id
		);
		// Abandoning again only repeats the releases.
		expect((await e.freighter.abandon(sent.id)).state).to.equal(
			SendState.Abandoned
		);
	});

	it('keeps waiting when a conflict spent only a fee input a later bump replaced', async () => {
		const e = await setup();
		e.wallet.feeInput = true;
		const { sent, done } = await stuck(e);
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const fee = formatOutPoint(original.txIn[original.txIn.length - 1].prevOut);
		// Another coordinator's bump does not wake this wait at once, so it
		// can still count the original fee input as shared by every version.
		const bumped = await new Freighter(e.cfg).bumpFee(sent.id, 3);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		expect(
			replacement.txIn.map((i) => formatOutPoint(i.prevOut))
		).to.not.include(fee);
		e.chain.spends.set(fee, {
			txid: hash('unrelated'),
			height: await e.chain.currentHeight()
		});
		await new Promise((r) => setTimeout(r, 30));
		expect((await e.freighter.getParcel(sent.id)).state).to.equal(
			SendState.WaitTxConf
		);
		e.chain.allow(replacement);
		await expectProvenIn(e, await done, replacement);
	});

	it('abandons a send once a conflict spent a fee input of every version', async () => {
		const e = await setup();
		e.wallet.feeInput = true;
		const { sent, done } = await stuck(e);
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		const bumped = await e.freighter.bumpFee(sent.id, 3);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		const conflict = {
			txid: hash('conflict'),
			height: await e.chain.currentHeight()
		};
		for (const tx of [original, replacement])
			e.chain.spends.set(
				formatOutPoint(tx.txIn[tx.txIn.length - 1].prevOut),
				conflict
			);
		try {
			await done;
			expect.fail('completed');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.ParcelAbandoned)).to.equal(
				true
			);
		}
		expect((await e.freighter.getParcel(sent.id)).state).to.equal(
			SendState.Abandoned
		);
		const assets = await e.minter.listAssets();
		expect(assets.every((a) => a.reservedBy === undefined)).to.equal(true);
	});

	it('abandons a send whose rebroadcast a confirmed conflict rejects', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		e.chain.spends.set(formatOutPoint(original.txIn[0].prevOut), {
			txid: hash('conflict'),
			height: await e.chain.currentHeight()
		});
		e.wallet.reject = new Error('bad-txns-inputs-missingorspent');
		try {
			await new Freighter(e.cfg).waitForConfirmation(sent.id);
			expect.fail('completed');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.ParcelAbandoned)).to.equal(
				true
			);
		}
		const assets = await e.minter.listAssets();
		expect(assets.every((a) => a.reservedBy === undefined)).to.equal(true);
	});

	it('abandons a send whose wait rejects before the conflict check answers', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		e.chain.spends.set(formatOutPoint(original.txIn[0].prevOut), {
			txid: hash('conflict'),
			height: await e.chain.currentHeight()
		});
		const spent = e.chain.confirmedSpend.bind(e.chain);
		Object.assign(e.chain, {
			waitForConfirmation: async (): Promise<never> => {
				throw new Error('transaction not found');
			},
			confirmedSpend: async (op: OutPoint) => {
				await new Promise((r) => setTimeout(r, 10));
				return spent(op);
			}
		});
		try {
			await e.freighter.waitForConfirmation(sent.id);
			expect.fail('completed');
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.ParcelAbandoned)).to.equal(
				true
			);
		}
	});

	it('completes on the original when a bumped parcel at Broadcast cannot rebroadcast', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const original = decodeTx(Buffer.from(sent.signedTx!, 'hex'));
		await e.freighter.bumpFee(sent.id, 5);
		const stored = await e.cfg.stores.parcels.getParcel(sent.id);
		await e.cfg.stores.parcels.putParcel({
			...stored!,
			state: SendState.Broadcast
		});
		e.chain.allow(original);
		e.wallet.reject = new Error('bad-txns-inputs-missingorspent');
		const p = await new Freighter(e.cfg).waitForConfirmation(sent.id);
		await expectProvenIn(e, p, original);
	});

	it('completes a wait on a replacement another coordinator made, without confirmedSpend', async () => {
		const e = await setup();
		e.chain.confirmedSpend = undefined as never;
		const { sent, done } = await stuck(e);
		const bumped = await new Freighter(e.cfg).bumpFee(sent.id, 3);
		const replacement = decodeTx(Buffer.from(bumped.signedTx!, 'hex'));
		e.chain.allow(replacement);
		await expectProvenIn(e, await done, replacement);
	});

	it('reports a failure to protect the anchors when a bumped send resumes', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.bumpFee(sent.id, 5);
		const failure = new Error('protect failed');
		Object.assign(e.wallet, {
			protectAnchor: async (): Promise<void> => {
				throw failure;
			}
		});
		try {
			await new Freighter(e.cfg).waitForConfirmation(sent.id);
			expect.fail('waited');
		} catch (error) {
			expect(error).to.equal(failure);
		}
	});

	it('broadcasts a saved CPFP child again when the send resumes', async () => {
		const e = await setup();
		e.chain.hold = true;
		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const bumped = await e.freighter.bumpFee(sent.id, 5, { cpfp: true });
		const child = hexId(decodeTx(Buffer.from(bumped.children![0], 'hex')));
		const sends = (): number =>
			e.wallet.broadcasts.filter((tx) => hexId(tx) === child).length;
		expect(sends()).to.equal(1);
		e.chain.evictMempool();
		const done = new Freighter(e.cfg).waitForConfirmation(sent.id);
		done.catch(() => undefined);
		await new Promise((r) => setTimeout(r, 20));
		expect(sends()).to.equal(2);
		e.chain.allow(decodeTx(Buffer.from(sent.signedTx!, 'hex')));
		expect((await done).state).to.equal(SendState.Complete);
	});
});

describe('mint fee bumping', () => {
	const stuckMint = async (): Promise<{
		e: Awaited<ReturnType<typeof setup>>;
		batchId: string;
		assetIds: string[];
		done: Promise<unknown>;
	}> => {
		const e = await setup();
		e.chain.hold = true;
		await e.minter.queue({ name: 'stuck', type: AssetType.Normal, amount: 5n });
		const r = await e.minter.finalize({ feeRate: 1 });
		const done = e.minter.waitForConfirmation(r.batchId);
		done.catch(() => undefined);
		await new Promise((res) => setTimeout(res, 20));
		return {
			e,
			batchId: r.batchId,
			assetIds: r.assetIds.map((a) => a.toString('hex')),
			done
		};
	};

	const otherMinter = (e: Awaited<ReturnType<typeof setup>>): Minter =>
		new Minter({
			keyRing: e.cfg.keyRing,
			signer: e.cfg.signer,
			wallet: e.wallet,
			chain: e.chain,
			stores: e.cfg.stores,
			conflictCheckInterval: 5
		});

	/** A batch broadcast with no wait in flight. */
	const sentMint = async (): Promise<{
		e: Awaited<ReturnType<typeof setup>>;
		batchId: string;
	}> => {
		const e = await setup();
		e.chain.hold = true;
		await e.minter.queue({ name: 'sent', type: AssetType.Normal, amount: 5n });
		return { e, batchId: (await e.minter.finalize({ feeRate: 1 })).batchId };
	};

	it('abandons a signed batch at Committed whose rebroadcast a confirmed conflict rejects', async () => {
		const { e, batchId } = await sentMint();
		// Sent, then storing Broadcast failed.
		const b = (await e.cfg.stores.batches.getBatch(batchId))!;
		await e.cfg.stores.batches.putBatch({ ...b, state: BatchState.Committed });
		const tx = decodeTx(Buffer.from(b.genesis!.signedTx!, 'hex'));
		e.chain.spends.set(formatOutPoint(tx.txIn[0].prevOut), {
			txid: hash('other'),
			height: await e.chain.currentHeight()
		});
		e.wallet.reject = new Error('bad-txns-inputs-missingorspent');
		e.wallet.released = [];
		try {
			await otherMinter(e).waitForConfirmation(batchId);
			expect.fail('minted');
		} catch (error) {
			expect(isTapError(error, TapgardenErrorCode.BatchAbandoned)).to.equal(
				true
			);
		}
		expect((await e.minter.getBatch(batchId)).state).to.equal(
			BatchState.Abandoned
		);
		expect(e.wallet.released).to.include(`mint:${batchId}`);
	});

	it('completes a wait on a replacement another minter made, without confirmedSpend', async () => {
		const { e, batchId } = await sentMint();
		e.chain.confirmedSpend = undefined as never;
		const done = e.minter.waitForConfirmation(batchId);
		done.catch(() => undefined);
		await new Promise((res) => setTimeout(res, 20));
		await otherMinter(e).bumpFee(batchId, 4);
		const after = await e.minter.getBatch(batchId);
		const replacement = decodeTx(Buffer.from(after.genesis!.signedTx!, 'hex'));
		e.chain.allow(replacement);
		const result = await done;
		expect(result.state).to.equal(BatchState.Finalized);
		expect(result.anchorOutPoint.hash.equals(txid(replacement))).to.equal(true);
	});

	it('finalizes on the replacement when the original is reorged out before the proofs are stored', async () => {
		const { e, batchId } = await sentMint();
		const signed = async (): Promise<MsgTx> =>
			decodeTx(
				Buffer.from(
					(await e.minter.getBatch(batchId)).genesis!.signedTx!,
					'hex'
				)
			);
		const original = await signed();
		await e.minter.bumpFee(batchId, 4);
		const replacement = await signed();
		// The first proof write fails, leaving the batch Confirmed on the original.
		const proofs = e.cfg.stores.proofs;
		const put = proofs.putProofFile.bind(proofs);
		proofs.putProofFile = async (): Promise<never> => {
			proofs.putProofFile = put;
			throw new Error('disk full');
		};
		e.chain.allow(original);
		try {
			await e.minter.waitForConfirmation(batchId);
			expect.fail('minted');
		} catch (error) {
			expect((error as Error).message).to.equal('disk full');
		}
		expect((await e.minter.getBatch(batchId)).state).to.equal(
			BatchState.Confirmed
		);
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		e.chain.allow(replacement);
		const result = await e.minter.waitForConfirmation(batchId);
		expect(result.state).to.equal(BatchState.Finalized);
		expect(result.anchorOutPoint.hash.equals(txid(replacement))).to.equal(true);
	});

	it('drops the records a reorged original left when the replacement finalizes', async () => {
		const { e, batchId } = await sentMint();
		const signed = async (): Promise<MsgTx> =>
			decodeTx(
				Buffer.from(
					(await e.minter.getBatch(batchId)).genesis!.signedTx!,
					'hex'
				)
			);
		const original = await signed();
		await e.minter.bumpFee(batchId, 4);
		const replacement = await signed();
		// Every record is stored on the original, then storing Finalized fails.
		const batches = e.cfg.stores.batches;
		const put = batches.putBatch.bind(batches);
		batches.putBatch = async (b): Promise<void> => {
			if (b.state !== BatchState.Finalized) return put(b);
			batches.putBatch = put;
			throw new Error('disk full');
		};
		e.chain.allow(original);
		try {
			await e.minter.waitForConfirmation(batchId);
			expect.fail('minted');
		} catch (error) {
			expect((error as Error).message).to.equal('disk full');
		}
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		e.chain.allow(replacement);
		await e.minter.waitForConfirmation(batchId);
		expect(await liveMinted(e, batchId)).to.deep.equal([
			formatOutPoint({ hash: txid(replacement), index: 0 })
		]);
	});

	it('keeps the records of a version that finalizes again after a second reorg', async () => {
		const { e, batchId } = await sentMint();
		const signed = async (): Promise<MsgTx> =>
			decodeTx(
				Buffer.from(
					(await e.minter.getBatch(batchId)).genesis!.signedTx!,
					'hex'
				)
			);
		const original = await signed();
		await e.minter.bumpFee(batchId, 4);
		const replacement = await signed();
		failFinalizedSave(e);
		e.chain.allow(original);
		await expectDiskFull(e.minter.waitForConfirmation(batchId));
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		failFinalizedSave(e);
		e.chain.allow(replacement);
		await expectDiskFull(e.minter.waitForConfirmation(batchId));
		e.chain.reorgOut(replacement);
		e.chain.forbid(replacement);
		e.chain.allow(original);
		const result = await e.minter.waitForConfirmation(batchId);
		expect(result.anchorOutPoint.hash.equals(txid(original))).to.equal(true);
		expect(await liveMinted(e, batchId)).to.deep.equal([
			formatOutPoint({ hash: txid(original), index: 0 })
		]);
	});

	it('drops the records a reorged version stored when its batch is abandoned', async () => {
		const { e, batchId } = await sentMint();
		const b = await e.minter.getBatch(batchId);
		const original = decodeTx(Buffer.from(b.genesis!.signedTx!, 'hex'));
		failFinalizedSave(e);
		e.chain.allow(original);
		await expectDiskFull(e.minter.waitForConfirmation(batchId));
		e.chain.reorgOut(original);
		e.chain.forbid(original);
		e.chain.spends.set(formatOutPoint(original.txIn[0].prevOut), {
			txid: hash('other'),
			height: await e.chain.currentHeight()
		});
		try {
			await e.minter.waitForConfirmation(batchId);
			expect.fail('minted');
		} catch (error) {
			expect(isTapError(error, TapgardenErrorCode.BatchAbandoned)).to.equal(
				true
			);
		}
		expect(await liveMinted(e, batchId)).to.deep.equal([]);
	});

	it('reports a failure to protect the anchor when a bumped batch resumes', async () => {
		const { e, batchId } = await sentMint();
		await e.minter.bumpFee(batchId, 4);
		const failure = new Error('protect failed');
		Object.assign(e.wallet, {
			protectAnchor: async (): Promise<void> => {
				throw failure;
			}
		});
		try {
			await otherMinter(e).waitForConfirmation(batchId);
			expect.fail('waited');
		} catch (error) {
			expect(error).to.equal(failure);
		}
	});

	it('replaces a genesis transaction keeping the genesis point and asset IDs', async () => {
		const { e, batchId, assetIds, done } = await stuckMint();
		const before = await e.minter.getBatch(batchId);
		const bumped = await e.minter.bumpFee(batchId, 4);
		expect(bumped.assetIds.map((a) => a.toString('hex'))).to.deep.equal(
			assetIds
		);
		const after = await e.minter.getBatch(batchId);
		expect(after.genesis!.genesisPoint).to.equal(before.genesis!.genesisPoint);
		expect(after.genesis!.replaced).to.have.length(1);
		const replacement = decodeTx(Buffer.from(after.genesis!.signedTx!, 'hex'));
		e.chain.allow(replacement);
		const result = (await done) as { state: number; anchorOutPoint: OutPoint };
		expect(result.state).to.equal(BatchState.Finalized);
		expect(result.anchorOutPoint.hash.equals(txid(replacement))).to.equal(true);
		const minted = (await e.minter.listAssets()).filter((a) =>
			assetIds.includes(a.assetId)
		);
		expect(minted.map((a) => a.anchorOutPoint)).to.deep.equal([
			formatOutPoint({ hash: txid(replacement), index: 0 })
		]);
	});

	it('refuses a replacement that moves the genesis point', async () => {
		const { e, batchId } = await stuckMint();
		const before = await e.minter.getBatch(batchId);
		e.wallet.moveGenesis = true;
		try {
			await e.minter.bumpFee(batchId, 4);
			expect.fail('bumped');
		} catch (error) {
			expect(isTapError(error, TapgardenErrorCode.GenesisChanged)).to.equal(
				true
			);
		}
		expect(await e.minter.getBatch(batchId)).to.deep.equal(before);
	});

	it('abandons a batch whose genesis point a conflicting transaction spent', async () => {
		const { e, batchId, done } = await stuckMint();
		const b = await e.minter.getBatch(batchId);
		const tx = decodeTx(Buffer.from(b.genesis!.signedTx!, 'hex'));
		e.chain.spends.set(formatOutPoint(tx.txIn[0].prevOut), {
			txid: hash('other'),
			height: await e.chain.currentHeight()
		});
		try {
			await done;
			expect.fail('minted');
		} catch (error) {
			expect(isTapError(error, TapgardenErrorCode.BatchAbandoned)).to.equal(
				true
			);
		}
		expect((await e.minter.getBatch(batchId)).state).to.equal(
			BatchState.Abandoned
		);
		expect(e.wallet.released).to.include(`mint:${batchId}`);
	});
});
