import {
	decodeFile,
	fileLastProof,
	encodeFile,
	newFile
} from '../../src/proof/file';
import { expect } from 'chai';
import {
	CourierErrorCode,
	MemoryCourier,
	UniverseRpcCourier
} from '../../src/courier';
import { isTapError, TapError, WalletErrorCode } from '../../src/errors';
import { ecc } from '../../src/crypto/keys';
import { ProofErrorCode } from '../../src/proof/errors';
import { verifyFile, verifyOwnership } from '../../src/proof/verify';
import { VmErrorCode } from '../../src/vm';
import { assetId } from '../../src/asset/commitment';
import { ScriptKeyType } from '../../src/asset/script-key';
import { queryAssets } from '../../src/tapgarden/query';
import { toPsbtKeyDescriptor, type AssetSigner } from '../../src/keychain';
import {
	decodePacket,
	encodePacket,
	forInteractiveSend,
	ownershipProofPacket,
	type VPacket
} from '../../src/tappsbt';
import {
	computeTaprootScript,
	newInputSet,
	virtualTx
} from '../../src/tapscript/tx';
import {
	AddressVersion,
	encodeAddress,
	type TapAddress
} from '../../src/address';
import { AssetType, type OutPoint } from '../../src/asset/types';
import { decodeAsset } from '../../src/asset/codec';
import { isBurn } from '../../src/asset/predicates';
import { formatOutPoint, parseOutPoint } from '../../src/asset/genesis';
import type { AnchorBlock } from '../../src/proof/create';
import { MetaType } from '../../src/proof/meta';
import { encodeProof, proofOutPoint } from '../../src/proof/proof';
import { encodeTx, decodeTx, txid, type MsgTx } from '../../src/proof/tx';
import {
	createTaprootSignature,
	signVirtualTransaction,
	TapsendErrorCode,
	type AnchorTemplate
} from '../../src/tapsend';
import {
	Freighter,
	memoryFreighterStores,
	SendState,
	ReceiveState,
	TapfreighterErrorCode,
	type FreighterConfig,
	type FreighterStores,
	type TransferChain,
	type TransferWallet,
	type SendParcelStore,
	type SendParcel,
	type ReceiveStore,
	type ReceiveRecord,
	type OwnershipProofRequest
} from '../../src/tapfreighter';
import {
	Minter,
	BatchState,
	memoryMintStores,
	bip86ScriptKey,
	keyFromRecord,
	TAPROOT_ASSETS_KEY_FAMILY,
	TapgardenErrorCode,
	tweakedScriptKey,
	type OwnedAssetRecord
} from '../../src/tapgarden';
import {
	BASE_LEAF_VERSION,
	preimageFromLeaf,
	tapLeafHash
} from '../../src/commitment/tapscript';
import {
	FakeWallet,
	FakeChain,
	hostLock,
	TestKeys
} from './tapgarden_fixtures';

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

/** Spends an anchor with a transaction no wallet store records. */
const spendExternally = (
	e: Awaited<ReturnType<typeof env>>,
	anchorOutPoint: string
): Promise<void> =>
	e.wallet.broadcast({
		version: 2,
		txIn: [
			{
				prevOut: parseOutPoint(anchorOutPoint),
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xffffffff
			}
		],
		txOut: [{ value: 1n, pkScript: Buffer.from([0x6a]) }],
		lockTime: 0
	});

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
		expect(a.scriptKeyType).equal(ScriptKeyType.UniquePedersen);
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
	// Proofs of a batch come back grouped by tap commitment key, so the
	// reissuances below are stored out of seedling order.
	const layouts: [string, string[], [string, string?][]][] = [
		[
			'a group split by an ungrouped asset',
			['g'],
			[['g 1', 'g'], ['ungrouped'], ['g 2', 'g']]
		],
		[
			'two interleaved groups and an ungrouped asset',
			['g1', 'g2'],
			[
				['g1 1', 'g1'],
				['g2 1', 'g2'],
				['ungrouped'],
				['g1 2', 'g1'],
				['g2 2', 'g2']
			]
		]
	];
	for (const [label, groups, seedlings] of layouts) {
		it(`sends every asset of a batch reissuing into ${label}`, async function () {
			this.timeout(20_000);
			const e = await env(1);
			// The receiver learns each group from its published issuance.
			const minter = new Minter({
				...e.cfg,
				wallet: e.wallet,
				proofPublisher: e.cfg.courier!('universerpc://localhost:10029')
			});
			const groupKeys = new Map<string, Buffer>();
			for (const g of groups) {
				await minter.queue({
					name: g,
					type: AssetType.Normal,
					amount: 1000n,
					newGroup: true
				});
				const m = await minter.finalize({ feeRate: 1 });
				await minter.waitForConfirmation(m.batchId);
				const anchor = (await minter.listAssets()).find((a) => a.name === g)!;
				groupKeys.set(g, Buffer.from(anchor.groupKey!, 'hex'));
			}
			for (const [name, g] of seedlings)
				await minter.queue({
					name,
					type: AssetType.Normal,
					amount: 100n,
					...(g ? { groupKey: groupKeys.get(g)! } : {})
				});
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			for (const [name] of seedlings) {
				const a = (await e.freighter.listAssets()).find(
					(r) => r.name === name && !r.spent
				)!;
				const addr = await e.receiver.createAddress({
					genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
					...(a.groupKey ? { groupKey: Buffer.from(a.groupKey, 'hex') } : {}),
					amount: 40n,
					proofCourierAddr: 'universerpc://localhost:10029'
				});
				const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
				await e.freighter.waitForConfirmation(p.id);
				await e.receiver.receive(addr);
			}
			const balanceOf = async (f: Freighter): Promise<Record<string, bigint>> =>
				Object.fromEntries(
					(await f.listBalances())
						.filter((b) => seedlings.some(([name]) => name === b.name))
						.map((b) => [b.name, b.balance])
				);
			const names = seedlings.map(([name]) => name);
			expect(await balanceOf(e.freighter)).deep.equal(
				Object.fromEntries(names.map((n) => [n, 60n]))
			);
			expect(await balanceOf(e.receiver)).deep.equal(
				Object.fromEntries(names.map((n) => [n, 40n]))
			);
		});
	}
	it('sends assets minted to a caller script key, a caller group key, a group anchor member and a batch sibling', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: e.cfg.courier!('universerpc://localhost:10029')
		});
		const keys = e.cfg.keyRing;
		const leafScript = Buffer.concat([
			Buffer.from([0x20]),
			Buffer.alloc(32, 9),
			Buffer.from([0xac])
		]);
		const tweak = tapLeafHash(BASE_LEAF_VERSION, leafScript);
		const raw = await keys.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		const internal = await keys.deriveNextKey(301);
		await minter.queue({
			name: 'scripted',
			type: AssetType.Normal,
			amount: 100n,
			scriptKey: {
				pubKey: tweakedScriptKey(raw.pubKey, tweak),
				rawKey: raw,
				tweak
			}
		});
		await minter.queue({
			name: 'own group',
			type: AssetType.Normal,
			amount: 100n,
			newGroup: true,
			groupKeyVersion: 1,
			groupInternalKey: internal,
			groupTapscriptRoot: tweak
		});
		await minter.queue({
			name: 'member',
			type: AssetType.Normal,
			amount: 100n,
			groupAnchor: 'own group'
		});
		const m = await minter.finalize({
			feeRate: 1,
			tapscriptSibling: preimageFromLeaf(leafScript)
		});
		await minter.waitForConfirmation(m.batchId);
		const names = ['scripted', 'own group', 'member'];
		for (const name of names) {
			const a = (await e.freighter.listAssets()).find(
				(r) => r.name === name && !r.spent
			)!;
			const addr = await e.receiver.createAddress({
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				...(a.groupKey ? { groupKey: Buffer.from(a.groupKey, 'hex') } : {}),
				amount: 40n,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await e.receiver.receive(addr);
		}
		const balances = async (f: Freighter): Promise<Record<string, bigint>> =>
			Object.fromEntries(
				(await f.listBalances())
					.filter((b) => names.includes(b.name))
					.map((b) => [b.name, b.balance])
			);
		expect(await balances(e.freighter)).deep.equal(
			Object.fromEntries(names.map((n) => [n, 60n]))
		);
		expect(await balances(e.receiver)).deep.equal(
			Object.fromEntries(names.map((n) => [n, 40n]))
		);
	});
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
	it('records a script key type on every asset it mints, sends, receives and imports', async () => {
		const e = await env(1);
		const addr = await address(e, 1000n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		const [received] = await e.receiver.listAssets();
		const burned = await e.receiver.burn({
			assetId: Buffer.from(received.assetId, 'hex'),
			amount: 400n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burned.id);
		const watcher = new Freighter({
			...e.receiverCfg,
			stores: memoryFreighterStores()
		});
		await watcher.importProof(
			await e.receiver.exportProof(
				Buffer.from(received.assetId, 'hex'),
				Buffer.from(received.scriptKey, 'hex'),
				received.anchorOutPoint
			)
		);
		const types = (rs: OwnedAssetRecord[]): (number | undefined)[] =>
			rs.map((a) => a.scriptKeyType).sort();
		const T = ScriptKeyType;
		// The receiver's output, watch-only here, the mint and the
		// full-value send's tombstone.
		expect(types(await e.freighter.listAssets())).deep.equal([
			T.Unknown,
			T.Bip86,
			T.Tombstone
		]);
		// The receipt, the burn and the change.
		expect(types(await e.receiver.listAssets())).deep.equal([
			T.Bip86,
			T.Bip86,
			T.Burn
		]);
		// Watch-only, so the derivation is unknown.
		expect(types(await watcher.listAssets())).deep.equal([T.Unknown]);
		expect(
			await queryAssets(e.receiverCfg.stores.assets, {
				scriptKeyType: T.Burn
			})
		).to.have.length(1);
	});
	it('keeps a Channel script key type across a passive move and a reimport', async () => {
		const e = await env(1, true);
		const passiveRecord = async (): Promise<OwnedAssetRecord> =>
			(await e.freighter.listAssets()).find(
				(a) => a.name === 'passive' && !a.spent
			)!;
		await e.cfg.stores.assets.putAsset({
			...(await passiveRecord()),
			scriptKeyType: ScriptKeyType.Channel
		});
		const addr = await address(e, 1000n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const moved = await passiveRecord();
		expect(moved.scriptKeyType).equal(ScriptKeyType.Channel);
		const reimported = await e.freighter.importProof(
			await e.freighter.exportProof(
				Buffer.from(moved.assetId, 'hex'),
				Buffer.from(moved.scriptKey, 'hex'),
				moved.anchorOutPoint
			)
		);
		expect(reimported.scriptKeyType).equal(ScriptKeyType.Channel);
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
	// Serialized selection fails the loser at selection, so it never stores
	// inputs. Unserialized, both select the same inputs and the loser fails
	// only when it tries to reserve them.
	const raceSends = async (
		e: Awaited<ReturnType<typeof env>>,
		a: Freighter,
		b: Freighter
	): Promise<void> => {
		const addr = await address(e, 700n);
		const outcomes = await Promise.allSettled([
			a.send({ addresses: [addr], feeRate: 1 }),
			b.send({ addresses: [addr], feeRate: 1 })
		]);
		expect(outcomes.filter((o) => o.status === 'fulfilled')).length(1);
		const [lost] = outcomes.filter(
			(o): o is PromiseRejectedResult => o.status === 'rejected'
		);
		expect(
			isTapError(lost.reason, TapfreighterErrorCode.InsufficientBalance),
			String(lost.reason)
		).equal(true);
		expect(e.wallet.transferFunds).equal(1);
		const loser = (await e.cfg.stores.parcels.listParcels()).find(
			(p) => p.state === SendState.Cancelled
		)!;
		expect(loser.inputs).equal(undefined);
	};
	it('serializes competing sends on one coordinator', async () => {
		const e = await env();
		await raceSends(e, e.freighter, e.freighter);
	});
	it('serializes competing sends across coordinators sharing one store', async () => {
		const e = await env();
		await raceSends(e, e.freighter, new Freighter({ ...e.cfg }));
	});
	it('serializes competing sends across store objects that share a host lock', async () => {
		const e = await env();
		const { lock, scopes } = hostLock();
		const freighter = (): Freighter =>
			new Freighter({ ...e.cfg, stores: { ...e.cfg.stores }, lock });
		await raceSends(e, freighter(), freighter());
		expect(scopes).include('wallet');
		expect(scopes.some((s) => s.startsWith('send:'))).equal(true);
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
	it('marks an anchor spent by an external transaction and selects nothing from it', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		await spendExternally(e, a.anchorOutPoint);
		const addr = await address(e, 100n);
		for (let attempt = 0; attempt < 2; attempt++) {
			let code = '';
			try {
				await e.freighter.send({ addresses: [addr], feeRate: 1 });
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
		}
		expect(e.wallet.transferFunds).equal(0);
		const [record] = await e.freighter.listAssets();
		expect(record.spent).not.equal(true);
		expect(record.spentExternally).equal(true);
		expect(await e.freighter.listBalances()).deep.equal([]);
	});
	it('unmarks an anchor once its external spend leaves the mempool', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const balance = [{ ...(await e.freighter.listBalances())[0] }];
		await spendExternally(e, a.anchorOutPoint);
		expect(
			(await e.freighter.reconcile()).map((r) => r.spentExternally)
		).deep.equal([true]);
		expect(await e.freighter.listBalances()).deep.equal([]);
		// Eviction of the external spend.
		e.wallet.broadcasts.pop();
		expect(
			(await e.freighter.reconcile()).map((r) => r.spentExternally)
		).deep.equal([undefined]);
		expect(await e.freighter.listBalances()).deep.equal(balance);
		// A send finds the anchor live again without reconcile().
		await spendExternally(e, a.anchorOutPoint);
		const addr = await address(e, 100n);
		let code = '';
		try {
			await e.freighter.send({ addresses: [addr], feeRate: 1 });
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
		e.wallet.broadcasts.pop();
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const input = (await e.freighter.listAssets()).find(
			(r) => r.anchorOutPoint === a.anchorOutPoint
		)!;
		expect(input.spent).equal(true);
		expect(input.spentExternally).equal(undefined);
	});
	it('skips an externally spent anchor and sends from the live ones', async function () {
		this.timeout(20_000);
		const e = await env();
		for (const amount of [100n, 200n, 300n]) {
			const addr = await address(e, amount);
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await e.receiver.receive(addr);
		}
		const held = (await e.receiver.listAssets()).filter((r) => !r.spent);
		expect(held.map((r) => r.amount)).deep.equal(['100', '200', '300']);
		await spendExternally(e, held[0].anchorOutPoint);
		// The recorded balance still includes the dead 100 until a send or
		// reconcile() finds it.
		expect((await e.receiver.listBalances())[0].balance).equal(600n);
		const [mine] = await e.minter.listAssets();
		const back = (amount: bigint): Promise<TapAddress> =>
			e.freighter.createAddress({
				genesis: decodeAsset(Buffer.from(mine.asset, 'hex')).genesis,
				amount,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
		// 550 is covered only if the spent anchor is counted.
		let code = '';
		try {
			await e.receiver.send({ addresses: [await back(550n)], feeRate: 1 });
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
		expect((await e.receiver.listBalances())[0].balance).equal(500n);
		const p = await e.receiver.send({
			addresses: [await back(400n)],
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(p.id);
		expect((await e.receiver.listBalances())[0].balance).equal(100n);
		const dead = (await e.receiver.listAssets()).find(
			(r) => r.anchorOutPoint === held[0].anchorOutPoint
		)!;
		expect(dead.spent).not.equal(true);
		expect(dead.spentExternally).equal(true);
		const spent = (await e.receiver.listAssets()).filter(
			(r) => r.spent && !r.spentExternally
		);
		expect(spent.map((r) => r.anchorOutPoint).sort()).deep.equal(
			[held[1].anchorOutPoint, held[2].anchorOutPoint].sort()
		);
	});
	it('reconciles externally spent anchors and leaves those of a pending send alone', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		expect(p.state).equal(SendState.WaitTxConf);
		// The pending send's own transaction spends its input anchor.
		expect(await e.freighter.reconcile()).deep.equal([]);
		expect((await e.freighter.listAssets()).some((r) => r.spent)).equal(false);
		await e.freighter.waitForConfirmation(p.id);
		const [change] = (await e.freighter.listAssets()).filter(
			(r) => !r.spent && !r.watchOnly
		);
		expect(await e.freighter.reconcile()).deep.equal([]);
		await spendExternally(e, change.anchorOutPoint);
		const marked = await e.freighter.reconcile();
		expect(marked.map((r) => r.anchorOutPoint)).deep.equal([
			change.anchorOutPoint
		]);
		expect(marked[0].spentExternally).equal(true);
		expect(await e.freighter.listBalances()).deep.equal([]);
		expect(await e.freighter.reconcile()).deep.equal([]);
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

describe('tapfreighter key reuse', () => {
	const rejectsReuse = async (pending: Promise<unknown>): Promise<void> => {
		try {
			await pending;
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.KeyReused)).equal(true);
			return;
		}
		expect.fail('accepted a reused key');
	};
	it('refuses to replace a stored parcel or receive when a restarted key ring repeats its keys', async () => {
		const e = await env();
		const restarted = (cfg: FreighterConfig, seed: number): Freighter =>
			new Freighter({ ...cfg, keyRing: new TestKeys(Buffer.alloc(32, seed)) });
		const addr = await address(e, 400n);
		const parcel = await restarted(e.cfg, 9).queueSend({
			addresses: [addr],
			feeRate: 1
		});
		await rejectsReuse(
			restarted(e.cfg, 9).queueSend({ addresses: [addr], feeRate: 1 })
		);
		const [a] = await e.minter.listAssets();
		await rejectsReuse(
			restarted(e.cfg, 9).queueBurn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 1n,
				feeRate: 1
			})
		);
		expect(await e.cfg.stores.parcels.listParcels()).deep.equal([parcel]);
		const receive = await e.receiverCfg.stores.receives.listReceives();
		await rejectsReuse(
			restarted(e.receiverCfg, 33).createAddress({
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				amount: 400n,
				version: AddressVersion.V1,
				proofCourierAddr: 'universerpc://localhost:10029'
			})
		);
		expect(await e.receiverCfg.stores.receives.listReceives()).deep.equal(
			receive
		);
	});
});

describe('tapfreighter final review regressions', () => {
	it('does not reserve spent or watch-only records even when expected state agrees', async () => {
		const e = await env();
		const [owned] = await e.freighter.listAssets();
		await e.cfg.stores.assets.putAsset({ ...owned, spent: true });
		expect(
			await e.cfg.stores.assets.reserveAssets!('parcel', [
				{ ...owned, spent: true }
			])
		).equal(false);
		const fresh = memoryFreighterStores().assets;
		await fresh.putAsset({ ...owned, watchOnly: true });
		expect(
			await fresh.reserveAssets!('parcel', [{ ...owned, watchOnly: true }])
		).equal(false);
	});

	it('can send to itself while its receive is waiting for the output', async () => {
		const e = await env();
		const [owned] = await e.freighter.listAssets();
		const addr = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(owned.asset, 'hex')).genesis,
			amount: 400n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const original = e.cfg.chain.waitForOutput.bind(e.cfg.chain);
		e.cfg.chain.waitForOutput = async (
			script
		): ReturnType<TransferChain['waitForOutput']> => {
			entered();
			await gate;
			return original(script);
		};
		const receiving = e.freighter.receive(addr);
		await ready;
		const sending = e.freighter
			.send({ addresses: [addr], feeRate: 1 })
			.then((p) => e.freighter.waitForConfirmation(p.id));
		const advanced = await Promise.race([
			sending.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))
		]);
		release();
		const results = await Promise.allSettled([sending, receiving]);
		expect(advanced, 'send blocked behind its own receive').equal(true);
		expect(results.every((r) => r.status === 'fulfilled')).equal(true);
		expect((await e.freighter.listBalances())[0].balance).equal(1000n);
	});

	it('permits fee input scriptSig finalization without changing transaction intent', async () => {
		const e = await env();
		const baseFund = e.wallet.fundTransfer.bind(e.wallet);
		e.wallet.fundTransfer = async (
			template
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await baseFund(template);
			funded.template.tx.txIn.push({
				prevOut: { hash: Buffer.alloc(32, 77), index: 0 },
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xfffffffd
			});
			funded.psbt = encodeTx(funded.template.tx).toString('hex');
			return funded;
		};
		const baseSign = e.wallet.signTransfer.bind(e.wallet);
		e.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const tx = await baseSign(psbt);
			tx.txIn[tx.txIn.length - 1].signatureScript = Buffer.from([1, 1]);
			return tx;
		};
		const addr = await address(e, 400n);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	for (const [name, mutate] of [
		[
			'asset input scriptSig',
			(tx: MsgTx): void => {
				tx.txIn[0].signatureScript = Buffer.from([1, 1]);
			}
		],
		[
			'asset input sequence',
			(tx: MsgTx): void => {
				tx.txIn[0].sequence ^= 1;
			}
		],
		[
			'output amount',
			(tx: MsgTx): void => {
				tx.txOut[0].value -= 1n;
			}
		]
	] as const) {
		it(`rejects signed transaction changes to ${name}`, async () => {
			const e = await env();
			const base = e.wallet.signTransfer.bind(e.wallet);
			e.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
				const tx = await base(psbt);
				mutate(tx);
				return tx;
			};
			let code = '';
			try {
				await e.freighter.send({
					addresses: [await address(e, 400n)],
					feeRate: 1
				});
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal('tapfreighter.invalid_anchor');
			expect(e.wallet.broadcastTxids().size).equal(1);
		});
	}

	it('rejects funding that changes an asset output through the supplied object', async () => {
		const e = await env();
		const base = e.wallet.fundTransfer.bind(e.wallet);
		e.wallet.fundTransfer = async (
			template
		): ReturnType<TransferWallet['fundTransfer']> => {
			template.tx.txOut[0].value -= 1n;
			return base(template);
		};
		let code = '';
		try {
			await e.freighter.send({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('tapfreighter.invalid_anchor');
		expect(e.wallet.transferSigns).equal(0);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});

	it('does not spend a shared anchor containing a watch-only passive asset', async () => {
		const e = await env(undefined, true);
		const passive = (await e.freighter.listAssets()).find(
			(a) => a.amount === '123'
		)!;
		await e.cfg.stores.assets.putAsset({ ...passive, watchOnly: true });
		let code = '';
		try {
			await e.freighter.send({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('tapfreighter.insufficient_balance');
		expect(e.wallet.transferFunds).equal(0);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});

	it('reports unsupported hashmail consistently with an uppercase scheme', async () => {
		const e = await env();
		const [owned] = await e.freighter.listAssets();
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(owned.asset, 'hex')).genesis,
			amount: 400n,
			proofCourierAddr: 'HASHMAIL://localhost:10029'
		});
		for (const op of [
			(): Promise<SendParcel> =>
				e.freighter.send({ addresses: [addr], feeRate: 1 }),
			(): Promise<ReceiveRecord> => e.receiver.receive(addr)
		]) {
			let code = '';
			try {
				await op();
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal('tapfreighter.unsupported_courier');
		}
	});

	it('fails a send to an unmapped courier before storing or funding it', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		let requests = 0;
		const f = new Freighter({
			...e.cfg,
			courier: (uri): UniverseRpcCourier =>
				new UniverseRpcCourier(uri, {
					fetch: async (): Promise<never> => {
						requests++;
						throw new Error('unexpected request');
					},
					resolveEndpoint: (): undefined => undefined
				})
		});
		const before = await e.cfg.stores.parcels.listParcels();
		let error: unknown;
		try {
			await f.send({ addresses: [addr], feeRate: 1 });
		} catch (caught) {
			error = caught;
		}
		expect(isTapError(error, CourierErrorCode.EndpointRequired)).equal(true);
		expect(await e.cfg.stores.parcels.listParcels()).deep.equal(before);
		expect(e.wallet.transferFunds).equal(0);
		expect(requests).equal(0);
	});
});

describe('tapfreighter funding reservations', () => {
	/**
	 * Funds each send with a new fee coin held under the send's reservation
	 * id, and refuses to sign once that coin is no longer held, as Beignet
	 * does. Returns the held coins.
	 */
	const feeCoins = (
		e: Awaited<ReturnType<typeof env>>
	): Map<string, string> => {
		const held = new Map<string, string>();
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			template,
			_feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await fund(template);
			const prevOut = {
				hash: Buffer.alloc(32, e.wallet.transferFunds),
				index: 0
			};
			funded.template.tx.txIn.push({
				prevOut,
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xfffffffd
			});
			funded.psbt = encodeTx(funded.template.tx).toString('hex');
			held.set(formatOutPoint(prevOut), id!);
			return funded;
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			for (const [coin, owner] of held) if (owner === id) held.delete(coin);
		};
		const sign = e.wallet.signTransfer.bind(e.wallet);
		e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const tx = decodeTx(Buffer.from(psbt, 'hex'));
			if (!held.has(formatOutPoint(tx.txIn[tx.txIn.length - 1].prevOut)))
				throw new TapError(
					WalletErrorCode.FundingLost,
					'fee input reservation is no longer owned'
				);
			return sign(psbt);
		};
		return held;
	};

	it('keeps a funded PSBT through a signer failure, and funds again once its fee input is gone', async () => {
		const e = await env();
		const held = feeCoins(e);
		const sign = e.cfg.wallet.signTransfer;
		let offline = true;
		e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			if (offline) throw new TapError('ERR_TEST_SIGNER_OFFLINE');
			return sign(psbt);
		};
		const addr = await address(e, 400n);
		const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
		let error: unknown;
		try {
			await e.freighter.advance(p.id);
		} catch (err) {
			error = err;
		}
		expect(isTapError(error, 'ERR_TEST_SIGNER_OFFLINE')).equal(true);
		const funded = await e.freighter.getParcel(p.id);
		expect(funded.state).equal(SendState.AnchorSign);
		expect(funded.psbt).a('string');
		expect([...held.values()]).deep.equal([`send:${p.id}`]);

		offline = false;
		// The fee coin was spent elsewhere, or the wallet was restored from a
		// snapshot taken before it was reserved.
		held.clear();
		const [done] = await new Freighter(e.cfg).resume();
		expect(done.error).equal(undefined);
		expect(done.state).equal(SendState.Complete);
		expect(e.wallet.transferFunds).equal(2);
		expect(e.wallet.transferSigns).equal(1);
		const tx = decodeTx(Buffer.from(done.parcel!.signedTx!, 'hex'));
		expect(tx.txIn[tx.txIn.length - 1].prevOut.hash).deep.equal(
			Buffer.alloc(32, 2)
		);
		expect(held.size).equal(0);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		expect((await e.freighter.listBalances())[0].balance).equal(600n);
	});

	it('funds a send at most twice per attempt while the wallet keeps losing its funding', async () => {
		const e = await env();
		const held = feeCoins(e);
		const fund = e.cfg.wallet.fundTransfer;
		e.cfg.wallet.fundTransfer = async (
			...args
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await fund(...args);
			held.clear();
			return funded;
		};
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		let error: unknown;
		try {
			await e.freighter.advance(p.id);
		} catch (err) {
			error = err;
		}
		expect(isTapError(error, WalletErrorCode.FundingLost)).equal(true);
		expect(e.wallet.transferFunds).equal(2);
		expect(e.wallet.transferSigns).equal(0);
		const stored = await e.freighter.getParcel(p.id);
		expect(stored.state).equal(SendState.VirtualSign);
		expect(stored.psbt).equal(undefined);
		expect(stored.template).equal(undefined);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});

	for (const stop of ['funding', 'saved', 'broadcast', 'release']) {
		it(`retains or reclaims fee reservations after ${stop} failure`, async () => {
			const e = await env();
			const held = new Set<string>();
			let stopped = false;
			const fund = e.wallet.fundTransfer.bind(e.wallet);
			e.cfg.wallet.fundTransfer = async (
				template,
				_feeRate,
				id
			): ReturnType<TransferWallet['fundTransfer']> => {
				expect(id).match(/^send:/);
				expect(held.has(id!)).equal(false);
				held.add(id!);
				const result = await fund(template);
				if (stop === 'funding' && !stopped) {
					stopped = true;
					throw new Error('funding interrupted');
				}
				return result;
			};
			e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
				if (stop === 'release' && held.has(id) && !stopped) {
					stopped = true;
					throw new Error('release interrupted');
				}
				held.delete(id);
			};
			const sign = e.wallet.signTransfer.bind(e.wallet);
			e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
				expect(held.size).equal(1);
				return sign(psbt);
			};
			const broadcast = e.wallet.broadcast.bind(e.wallet);
			e.cfg.wallet.broadcast = async (tx): Promise<void> => {
				expect(held.size).equal(1);
				await broadcast(tx);
				if (stop === 'broadcast' && !stopped) {
					stopped = true;
					throw new Error('unknown broadcast result');
				}
			};
			const inner = e.cfg.stores.parcels;
			const parcels: SendParcelStore = {
				getParcel: (id) => inner.getParcel(id),
				listParcels: () => inner.listParcels(),
				putParcel: async (p): Promise<void> => {
					await inner.putParcel(p);
					if (
						stop === 'saved' &&
						p.state === SendState.AnchorSign &&
						!stopped
					) {
						stopped = true;
						throw new Error('funded parcel saved');
					}
				}
			};
			const f = new Freighter({
				...e.cfg,
				stores: { ...e.cfg.stores, parcels }
			});
			const p = await f.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			try {
				await f.advance(p.id, SendState.WaitTxConf);
			} catch {}
			if (stop === 'release') {
				// Broadcast keeps the reservation. It is released on confirmation.
				expect(stopped).equal(false);
				expect([...held]).deep.equal([`send:${p.id}`]);
				try {
					await f.advance(p.id);
				} catch {}
			}
			expect(stopped).equal(true);
			expect([...held]).deep.equal([`send:${p.id}`]);
			await new Freighter(e.cfg).resume();
			expect(held.size).equal(0);
			expect(e.wallet.transferFunds).equal(stop === 'funding' ? 2 : 1);
			expect(e.wallet.transferSigns).equal(1);
			expect(e.wallet.broadcastTxids().size).equal(2);
		});
	}

	it('rebroadcasts a send that left the mempool and holds its fee inputs until it confirms', async () => {
		const e = await env();
		const held = new Set<string>();
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			template,
			_feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			held.add(id!);
			return fund(template);
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			held.delete(id);
		};
		const broadcast = e.wallet.broadcast.bind(e.wallet);
		e.cfg.wallet.broadcast = async (tx): Promise<void> => {
			expect(held.size).equal(1);
			await broadcast(tx);
		};
		const p = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		expect(p.state).equal(SendState.WaitTxConf);
		expect([...held]).deep.equal([`send:${p.id}`]);
		(e.cfg.chain as Chain).evictMempool();

		const [done] = await new Freighter(e.cfg).resume();
		expect(done.state).equal(SendState.Complete);
		expect(held.size).equal(0);
		expect(e.wallet.transferFunds).equal(1);
		const sent = e.wallet.broadcasts.filter((tx) =>
			txid(tx).equals(txid(decodeTx(Buffer.from(p.signedTx!, 'hex'))))
		);
		expect(sent).length(2);
	});

	it('rejects duplicate receive proofs instead of counting their amount twice', async () => {
		const e = await env(1);
		const addr = await address(e, 800n, AddressVersion.V2);
		const sent = await e.freighter.send({
			addresses: [{ ...addr, amount: 400n }],
			feeRate: 1
		});
		const p = await e.freighter.waitForConfirmation(sent.id);
		const file = p.proofs!.find((f) => f.address)!;
		const courier = e.cfg.courier!(addr.proofCourierAddr);
		courier.receiveAddressProofs = async (): ReturnType<
			NonNullable<typeof courier.receiveAddressProofs>
		> => [file, file].map((f) => ({ ...f, file: Buffer.from(f.file!, 'hex') }));
		let code = '';
		try {
			await e.receiver.receive(addr);
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('tapfreighter.invalid_proof');
		expect(await e.receiver.listBalances()).deep.equal([]);
	});

	it('rejects a reused address receipt that repeats an earlier payment proof', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		const p = await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(addr);
		const file = p.proofs!.find((f) => f.address)!;
		const courier = e.cfg.courier!(addr.proofCourierAddr);
		courier.receiveAddressProofs = async (): ReturnType<
			NonNullable<typeof courier.receiveAddressProofs>
		> => [{ ...file, file: Buffer.from(file.file!, 'hex') }];
		let code = '';
		try {
			await e.receiver.receiveNext(addr);
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('tapfreighter.invalid_proof');
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});
});

describe('tapfreighter cancellation', () => {
	type Env = Awaited<ReturnType<typeof env>>;
	const E = TapfreighterErrorCode;
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const reserved = async (e: Env): Promise<string[]> =>
		(await e.cfg.stores.assets.listAssets())
			.filter((a) => a.reservedBy !== undefined)
			.map((a) => a.reservedBy!);
	/** Fee reservations the wallet holds, by reservation id. */
	const trackFunding = (e: Env): Set<string> => {
		const held = new Set<string>();
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			template,
			_feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			held.add(id!);
			return fund(template);
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			held.delete(id);
		};
		return held;
	};

	it('cancels a send that fails at funding, so resume cannot pay it after a second send', async () => {
		const e = await env();
		const held = trackFunding(e);
		const fund = e.cfg.wallet.fundTransfer;
		let hasBtc = false;
		e.cfg.wallet.fundTransfer = async (
			template,
			feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await fund(template, feeRate, id);
			if (!hasBtc) throw new Error('insufficient BTC');
			return funded;
		};
		const first = await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		expect((first as Error).message).equal('insufficient BTC');
		const [cancelled] = await e.cfg.stores.parcels.listParcels();
		expect(cancelled.state).equal(SendState.Cancelled);
		expect(held.size).equal(0);
		expect(await reserved(e)).deep.equal([]);

		hasBtc = true;
		const addr = await address(e, 400n);
		const second = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		expect(second.inputs!.map((a) => a.anchorOutPoint)).deep.equal(
			cancelled.inputs!.map((a) => a.anchorOutPoint)
		);
		const sent = e.wallet.broadcastTxids();
		const resumed = await new Freighter(e.cfg).resume();
		expect(resumed.map((p) => [p.id, p.state])).deep.equal([
			[second.id, SendState.Complete]
		]);
		expect(e.wallet.broadcastTxids()).deep.equal(sent);
		expect((await e.freighter.getParcel(cancelled.id)).state).equal(
			SendState.Cancelled
		);
		expect(held.size).equal(0);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		expect((await e.freighter.listBalances())[0].balance).equal(600n);
	});

	it('releases every reservation of a parcel that failed after reserving once it is cancelled', async () => {
		const e = await env(undefined, true);
		const held = trackFunding(e);
		const sign = e.wallet.signTransfer.bind(e.wallet);
		e.cfg.wallet.signTransfer = async (): Promise<MsgTx> => {
			throw new Error('unsignable PSBT');
		};
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await rejection(e.freighter.advance(p.id));
		// The explicit advance path keeps a failed parcel for resume.
		expect((await e.freighter.getParcel(p.id)).state).equal(
			SendState.AnchorSign
		);
		expect(await reserved(e)).deep.equal([p.id, p.id]);
		expect([...held]).deep.equal([`send:${p.id}`]);

		expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);
		expect(await reserved(e)).deep.equal([]);
		expect(held.size).equal(0);
		expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);
		expect(await new Freighter(e.cfg).resume()).deep.equal([]);
		expect(
			isTapError(await rejection(e.freighter.advance(p.id)), E.ParcelCancelled)
		).equal(true);

		e.cfg.wallet.signTransfer = sign;
		const next = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(next.id);
		expect(e.wallet.transferSigns).equal(1);
		expect(e.wallet.broadcastTxids().size).equal(2);
	});

	it('refuses to cancel a parcel at or after Broadcast', async () => {
		const e = await env();
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.advance(p.id, SendState.Broadcast);
		expect(
			isTapError(await rejection(e.freighter.cancel(p.id)), E.NotCancellable)
		).equal(true);
		expect((await e.freighter.getParcel(p.id)).state).equal(
			SendState.Broadcast
		);
		expect(await reserved(e)).deep.equal([p.id]);
		expect((await e.freighter.advance(p.id)).state).equal(SendState.Complete);
		expect(
			isTapError(await rejection(e.freighter.cancel(p.id)), E.NotCancellable)
		).equal(true);
	});

	it('keeps a send whose broadcast failed, for resume to finish', async () => {
		const e = await env();
		const base = e.wallet.broadcast.bind(e.wallet);
		let failed = false;
		e.cfg.wallet.broadcast = async (tx): Promise<void> => {
			await base(tx);
			if (!failed) {
				failed = true;
				throw new Error('connection lost after broadcast');
			}
		};
		await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		const [p] = await e.cfg.stores.parcels.listParcels();
		expect(p.state).equal(SendState.Broadcast);
		const [done] = await new Freighter(e.cfg).resume();
		expect(done.state).equal(SendState.Complete);
		expect(e.wallet.transferFunds).equal(1);
	});

	it('cancels a burn that fails selection', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const error = await rejection(
			e.freighter.burn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 5000n,
				feeRate: 1
			})
		);
		expect(isTapError(error, E.InsufficientBalance)).equal(true);
		const [p] = await e.cfg.stores.parcels.listParcels();
		expect(p.state).equal(SendState.Cancelled);
		expect(await e.freighter.resume()).deep.equal([]);
	});

	it('cancels a send whose first parcel write stored it and then failed', async () => {
		const e = await env();
		const parcels = e.cfg.stores.parcels;
		const put = parcels.putParcel.bind(parcels);
		let rejectNext = true;
		parcels.putParcel = async (p): Promise<void> => {
			await put(p);
			if (rejectNext) {
				rejectNext = false;
				throw new Error('write timed out');
			}
		};
		const sent = e.wallet.broadcastTxids().size;
		const error = await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		expect((error as Error).message).equal('write timed out');
		const [p] = await parcels.listParcels();
		expect(p.state).equal(SendState.Cancelled);
		expect(await new Freighter(e.cfg).resume()).deep.equal([]);
		expect(e.wallet.broadcastTxids().size).equal(sent);
	});

	it('skips a parcel cancelled after resume listed it', async () => {
		const e = await env();
		const first = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const second = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const parcels = e.cfg.stores.parcels;
		const list = parcels.listParcels.bind(parcels);
		parcels.listParcels = async (): Promise<SendParcel[]> => {
			parcels.listParcels = list;
			const snapshot = await list();
			await e.freighter.cancel(first.id);
			return snapshot;
		};
		const resumed = await e.freighter.resume();
		expect(resumed.map((p) => [p.id, p.state])).deep.equal([
			[second.id, SendState.Complete]
		]);
	});

	it('clears a reservation only through releaseAssets for its own parcel', async () => {
		const e = await env();
		const store = e.cfg.stores.assets;
		const [owned] = await store.listAssets();
		expect(await store.reserveAssets!('one', [owned])).equal(true);
		const [stale] = await store.listAssets();
		await store.putAsset({ ...owned, reservedBy: undefined });
		await store.putAsset({ ...owned, reservedBy: 'two' });
		await store.releaseAssets!('two');
		expect(await reserved(e)).deep.equal(['one']);
		await store.releaseAssets!('one');
		await store.releaseAssets!('one');
		// A mint replay writes back the record it read before the release.
		await store.putAsset(stale);
		expect(await store.listAssets()).deep.equal([owned]);
	});

	const key = (n: number): Buffer =>
		Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true) as Uint8Array);
	for (const [name, internalKey, code] of [
		['pays to another key', key(0x52), ProofErrorCode.InvalidAnchorOutput],
		['has no internal key', undefined, TapsendErrorCode.MissingInternalKey]
	] as const) {
		it(`fails a send at VerifyPreBroadcast, never broadcast, when a funded P2TR output ${name}`, async () => {
			const e = await env();
			const held = trackFunding(e);
			const fund = e.cfg.wallet.fundTransfer;
			let faulty = true;
			// A BTC change output the template describes wrongly. Only the
			// output proofs look at it.
			e.cfg.wallet.fundTransfer = async (
				template,
				feeRate,
				id
			): ReturnType<TransferWallet['fundTransfer']> => {
				const funded = await fund(template, feeRate, id);
				if (!faulty) return funded;
				funded.template.tx.txOut.push({
					value: 10_000n,
					pkScript: computeTaprootScript(key(0x51).subarray(1))
				});
				funded.template.outputs.push({
					...(internalKey ? { internalKey } : {}),
					bip32Derivation: [],
					trBip32Derivation: []
				});
				funded.psbt = encodeTx(funded.template.tx).toString('hex');
				return funded;
			};
			const broadcast = e.cfg.wallet.broadcast.bind(e.wallet);
			let broadcasts = 0;
			e.cfg.wallet.broadcast = async (tx): Promise<void> => {
				broadcasts++;
				await broadcast(tx);
			};
			const p = await e.freighter.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			const error = await rejection(e.freighter.advance(p.id));
			expect(isTapError(error, code), String(error)).equal(true);
			expect((await e.freighter.getParcel(p.id)).state).equal(
				SendState.VerifyPreBroadcast
			);
			expect(e.wallet.transferSigns).equal(1);
			expect(broadcasts).equal(0);

			expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);
			expect(await reserved(e)).deep.equal([]);
			expect(held.size).equal(0);

			faulty = false;
			const addr = await address(e, 400n);
			const next = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			expect(next.inputs!.map((a) => a.anchorOutPoint)).deep.equal(
				(await e.freighter.getParcel(p.id)).inputs!.map((a) => a.anchorOutPoint)
			);
			await e.freighter.waitForConfirmation(next.id);
			expect(e.wallet.broadcastTxids().size).equal(2);
			await e.receiver.receive(addr);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			expect((await e.freighter.listBalances())[0].balance).equal(600n);
		});
	}

	it('cancels a failed send even when the asset store cannot release', async () => {
		const e = await env();
		const store = e.cfg.stores.assets;
		const release = store.releaseAssets;
		store.releaseAssets = undefined;
		const sent = e.wallet.broadcastTxids().size;
		const error = await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		expect(isTapError(error, E.InvalidState)).equal(true);
		const [p] = await e.cfg.stores.parcels.listParcels();
		expect(p.state).equal(SendState.Cancelled);
		store.releaseAssets = release;
		expect(await new Freighter(e.cfg).resume()).deep.equal([]);
		expect(e.wallet.broadcastTxids().size).equal(sent);
	});
});

describe('tapfreighter flow state', () => {
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const anchorOf = (file: Buffer): string =>
		formatOutPoint(proofOutPoint(fileLastProof(decodeFile(file))));
	const displayTxid = (tx: MsgTx): string =>
		Buffer.from(txid(tx)).reverse().toString('hex');

	it('keeps a change made to an input record between selection and confirmation', async () => {
		const e = await env();
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const selected = await e.freighter.advance(p.id, SendState.VirtualSign);
		const [input] = selected.inputs!;
		const find = async (): Promise<OwnedAssetRecord> =>
			(await e.cfg.stores.assets.listAssets()).find(
				(a) => a.anchorOutPoint === input.anchorOutPoint
			)!;
		await e.cfg.stores.assets.putAsset({ ...(await find()), name: 'renamed' });
		await e.freighter.advance(p.id);
		const after = await find();
		expect(after.name).equal('renamed');
		expect(after.spent).equal(true);
		expect(after.reservedBy).equal(undefined);
	});

	it('exports the proof of the current anchor of a passive asset from Minter and Freighter', async () => {
		const e = await env(1, true);
		const p = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		const records = (await e.freighter.listAssets()).filter(
			(a) => a.name === 'passive'
		);
		expect(records).length(2);
		const old = records.find((a) => a.spent)!;
		const live = records.find((a) => !a.spent)!;
		const id = Buffer.from(live.assetId, 'hex');
		const key = Buffer.from(live.scriptKey, 'hex');
		// The restored store gets the current file first, so a store that
		// answered with its newest match would export the spent anchor.
		const stores = memoryFreighterStores();
		const restored = new Freighter({ ...e.cfg, stores });
		await restored.importProof(
			await e.freighter.exportProof(id, key, live.anchorOutPoint)
		);
		await restored.importProof(
			await e.minter.exportProof(id, key, old.anchorOutPoint)
		);
		for (const exporter of [
			e.minter,
			e.freighter,
			restored,
			new Minter({ ...e.cfg, wallet: e.wallet, stores })
		]) {
			expect(anchorOf(await exporter.exportProof(id, key))).equal(
				live.anchorOutPoint
			);
			expect(
				anchorOf(await exporter.exportProof(id, key, old.anchorOutPoint))
			).equal(old.anchorOutPoint);
		}
	});

	it('refuses to guess between two unspent anchors of one asset and script key', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		for (const next of [false, true]) {
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await (next ? e.receiver.receiveNext(addr) : e.receiver.receive(addr));
		}
		const held = await e.receiver.listAssets();
		expect(held).length(2);
		const id = Buffer.from(held[0].assetId, 'hex');
		const key = Buffer.from(held[0].scriptKey, 'hex');
		const minter = new Minter({ ...e.receiverCfg, wallet: e.wallet });
		expect(
			isTapError(
				await rejection(e.receiver.exportProof(id, key)),
				TapfreighterErrorCode.AmbiguousProof
			)
		).equal(true);
		expect(
			isTapError(
				await rejection(minter.exportProof(id, key)),
				TapgardenErrorCode.AmbiguousProof
			)
		).equal(true);
		for (const a of held) {
			expect(
				anchorOf(await e.receiver.exportProof(id, key, a.anchorOutPoint))
			).equal(a.anchorOutPoint);
			expect(
				anchorOf(await minter.exportProof(id, key, a.anchorOutPoint))
			).equal(a.anchorOutPoint);
		}
	});

	it('protects the anchors a send, a burn and a mint create before waiting for them to confirm', async () => {
		const e = await env(1, true);
		const log: string[] = [];
		e.cfg.wallet.protectAnchor = async (op): Promise<void> => {
			log.push(`protect ${op}`);
		};
		const chain = e.cfg.chain;
		const wait = chain.waitForConfirmation.bind(chain);
		chain.waitForConfirmation = async (tx): Promise<AnchorBlock> => {
			log.push(`wait ${displayTxid(tx)}`);
			return wait(tx);
		};
		const protectedBeforeWait = (id: string): string[] => {
			const at = log.indexOf(`wait ${id}`);
			expect(at).greaterThan(-1);
			return [
				...new Set(
					log
						.slice(0, at)
						.filter((l) => l.startsWith(`protect ${id}:`))
						.map((l) => l.slice('protect '.length))
				)
			].sort();
		};
		/** Anchors of `id` whose internal key the sender's store records as its own. */
		const owned = async (id: string): Promise<string[]> =>
			[
				...new Set(
					(await e.freighter.listAssets())
						.filter(
							(a) =>
								a.anchorOutPoint.startsWith(`${id}:`) && a.anchorKeyDescriptor
						)
						.map((a) => a.anchorOutPoint)
				)
			].sort();

		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const sendId = displayTxid(decodeTx(Buffer.from(sent.signedTx!, 'hex')));
		await e.freighter.waitForConfirmation(sent.id);
		const atSend = (await e.freighter.listAssets()).filter((a) =>
			a.anchorOutPoint.startsWith(`${sendId}:`)
		);
		// The receiver's output is in the store but its anchor key is not ours.
		expect(atSend.some((a) => !a.anchorKeyDescriptor)).equal(true);
		expect(await owned(sendId)).not.empty;
		expect(protectedBeforeWait(sendId)).deep.equal(await owned(sendId));

		const [flow] = (await e.freighter.listBalances()).filter(
			(b) => b.name === 'flow asset'
		);
		const burn = await e.freighter.burn({
			assetId: Buffer.from(flow.assetId, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		const burnId = displayTxid(decodeTx(Buffer.from(burn.signedTx!, 'hex')));
		await e.freighter.waitForConfirmation(burn.id);
		expect(
			(await e.freighter.listAssets()).some(
				(a) =>
					a.anchorOutPoint.startsWith(`${burnId}:`) &&
					a.spent &&
					a.anchorKeyDescriptor
			)
		).equal(true);
		expect(protectedBeforeWait(burnId)).deep.equal(await owned(burnId));

		await e.minter.queue({
			name: 'later',
			type: AssetType.Normal,
			amount: 5n
		});
		const mint = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(mint.batchId);
		const anchor = formatOutPoint(mint.anchorOutPoint);
		expect(protectedBeforeWait(anchor.split(':')[0])).deep.equal([anchor]);
	});

	it('protects new anchors when a send or mint broadcast fails after reaching the wallet', async () => {
		const e = await env(1, true);
		const protects: string[] = [];
		e.cfg.wallet.protectAnchor = async (op): Promise<void> => {
			protects.push(op);
		};
		const base = e.wallet.broadcast.bind(e.wallet);
		e.wallet.broadcast = async (tx): Promise<void> => {
			await base(tx);
			throw new Error('connection lost after broadcast');
		};
		const lastId = (): string => displayTxid(e.wallet.broadcasts.at(-1)!);
		const protectedOf = (id: string): string[] =>
			[...new Set(protects.filter((op) => op.startsWith(`${id}:`)))].sort();

		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await rejection(e.freighter.advance(p.id));
		const sendId = lastId();
		const atSend = protectedOf(sendId);

		await e.minter.queue({ name: 'later', type: AssetType.Normal, amount: 5n });
		await rejection(e.minter.finalize({ feeRate: 1 }));
		const mintId = lastId();
		const atMint = protectedOf(mintId);

		e.wallet.broadcast = base;
		await e.freighter.waitForConfirmation(p.id);
		const owned = [
			...new Set(
				(await e.freighter.listAssets())
					.filter(
						(a) =>
							a.anchorOutPoint.startsWith(`${sendId}:`) && a.anchorKeyDescriptor
					)
					.map((a) => a.anchorOutPoint)
			)
		].sort();
		expect(owned).not.empty;
		expect(atSend).deep.equal(owned);

		const [mint] = await e.minter.resume();
		expect(atMint).deep.equal([formatOutPoint(mint.result!.anchorOutPoint)]);
	});
});

describe('tapfreighter ownership proofs', () => {
	const challenge = Buffer.alloc(32, 0x5a);
	const unhex = (s: string): Buffer => Buffer.from(s, 'hex');
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const expectCode = async (
		pending: Promise<unknown>,
		code: string
	): Promise<void> => {
		const error = await rejection(pending);
		expect(isTapError(error, code), String(error)).equal(true);
	};
	const requestFor = (
		a: OwnedAssetRecord,
		withChallenge: Buffer | null = challenge
	): OwnershipProofRequest => ({
		assetId: unhex(a.assetId),
		scriptKey: unhex(a.scriptKey),
		anchorOutPoint: a.anchorOutPoint,
		...(withChallenge ? { challenge: withChallenge } : {})
	});
	/** Signs with a key of another wallet, whatever key it is asked for. */
	const foreignSigner = async (): Promise<AssetSigner> => {
		const other = new TestKeys(Buffer.alloc(32, 99));
		const key = await other.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		return {
			signVirtualTx: (req) => other.signVirtualTx({ ...req, key })
		};
	};

	it('proves a minted asset for one challenge only, without changing state', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const broadcasts = e.wallet.broadcasts.length;
		const ctx = e.freighter.verifierContext();
		const bytes = await e.freighter.proveOwnership(requestFor(a));
		const snapshot = await verifyOwnership(bytes, { ...ctx, challenge });
		expect(assetId(snapshot.asset).toString('hex')).equal(a.assetId);
		expect(formatOutPoint(snapshot.outPoint)).equal(a.anchorOutPoint);
		await expectCode(
			verifyOwnership(bytes, { ...ctx, challenge: Buffer.alloc(32, 0x5b) }),
			ProofErrorCode.InvalidChallengeWitness
		);
		await expectCode(
			verifyOwnership(bytes, ctx),
			ProofErrorCode.InvalidChallengeWitness
		);
		// Without a challenge the proof pays to the bare NUMS key.
		const open = await e.freighter.proveOwnership(requestFor(a, null));
		await verifyOwnership(open, ctx);
		await expectCode(
			verifyOwnership(open, { ...ctx, challenge }),
			ProofErrorCode.InvalidChallengeWitness
		);
		expect(await e.freighter.listAssets()).deep.equal([a]);
		expect(e.wallet.broadcasts.length).equal(broadcasts);
	});

	it('proves a received V2 output and the change of a send, and refuses the spent input', async () => {
		const e = await env(1);
		const [minted] = await e.freighter.listAssets();
		const addr = await address(e, 400n, AddressVersion.V2);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		const [received] = await e.receiver.listAssets();
		expect(received.scriptKeyTweak).to.not.equal(undefined);
		const change = (await e.freighter.listAssets()).find((a) => !a.spent)!;
		for (const [freighter, a] of [
			[e.receiver, received],
			[e.freighter, change]
		] as const) {
			const bytes = await freighter.proveOwnership({
				...requestFor(a),
				anchorOutPoint: undefined
			});
			const snapshot = await verifyOwnership(bytes, {
				...freighter.verifierContext(),
				challenge
			});
			expect(formatOutPoint(snapshot.outPoint)).equal(a.anchorOutPoint);
			expect(snapshot.asset.amount).equal(BigInt(a.amount));
		}
		await expectCode(
			e.freighter.proveOwnership(requestFor(minted)),
			TapfreighterErrorCode.AnchorSpent
		);
	});

	it('rejects a proof without a challenge witness and a challenge that is not 32 bytes', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const ctx = e.freighter.verifierContext();
		const plain = encodeProof(
			fileLastProof(
				decodeFile(
					await e.freighter.exportProof(
						unhex(a.assetId),
						unhex(a.scriptKey),
						a.anchorOutPoint
					)
				)
			)
		);
		for (const opts of [ctx, { ...ctx, challenge }])
			await expectCode(
				verifyOwnership(plain, opts),
				ProofErrorCode.MissingChallengeWitness
			);
		const short = Buffer.alloc(31, 1);
		await expectCode(
			e.freighter.proveOwnership(requestFor(a, short)),
			ProofErrorCode.InvalidChallenge
		);
		const bytes = await e.freighter.proveOwnership(requestFor(a));
		await expectCode(
			verifyOwnership(bytes, { ...ctx, challenge: short }),
			ProofErrorCode.InvalidChallenge
		);
	});

	it('cannot produce a verifying proof without the script key', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const req = requestFor(a);
		const file = await e.freighter.exportProof(
			req.assetId,
			req.scriptKey,
			a.anchorOutPoint
		);
		// A wallet holding the proof but not the key imports it watch-only.
		await e.receiver.importProof(file);
		await expectCode(
			e.receiver.proveOwnership(req),
			TapfreighterErrorCode.NotOwned
		);
		// The same records behind a key ring that did not derive the key.
		const strangerKeys = new TestKeys(Buffer.alloc(32, 99));
		await expectCode(
			new Freighter({
				...e.cfg,
				keyRing: strangerKeys,
				signer: strangerKeys
			}).proveOwnership(req),
			TapfreighterErrorCode.NotOwned
		);
		// A signer holding some other key produces a witness the VM rejects.
		const signer = await foreignSigner();
		await expectCode(
			new Freighter({ ...e.cfg, signer }).proveOwnership(req),
			VmErrorCode.InvalidTransferWitness
		);
		// The same witness attached by hand fails verification.
		const proof = fileLastProof(decodeFile(file));
		const record = (await e.freighter.listAssets())[0];
		const pkt = ownershipProofPacket(proof.asset, challenge, 'taprt', {
			rawKey: toPsbtKeyDescriptor(keyFromRecord(record.scriptKeyDescriptor!)),
			tweak: Buffer.alloc(0)
		});
		const [vIn] = pkt.inputs;
		const out = pkt.outputs[0].asset!;
		const { tx } = virtualTx(
			out,
			newInputSet([{ prevId: vIn.prevId, asset: vIn.asset! }])
		);
		const forged = encodeProof({
			...proof,
			challengeWitness: await createTaprootSignature(vIn, tx, out, 0, signer)
		});
		await expectCode(
			verifyOwnership(forged, {
				...e.freighter.verifierContext(),
				challenge
			}),
			ProofErrorCode.InvalidChallengeWitness
		);
	});
});

describe('tapfreighter resume', () => {
	/**
	 * Holds each confirmation wait until a second one has started, or until
	 * a second has passed, and reports the most waits seen at once.
	 */
	const overlapWaits = (chain: TransferChain): (() => number) => {
		const wait = chain.waitForConfirmation.bind(chain);
		let waiting = 0;
		let peak = 0;
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
			setTimeout(resolve, 1000);
		});
		chain.waitForConfirmation = async (tx): Promise<AnchorBlock> => {
			peak = Math.max(peak, ++waiting);
			if (waiting === 2) open();
			await gate;
			waiting--;
			return wait(tx);
		};
		return () => peak;
	};

	it('finishes a broadcast parcel when an earlier parcel fails', async () => {
		const e = await env();
		const failing = await e.freighter.queueSend({
			addresses: [await address(e, 5000n)],
			feeRate: 1
		});
		const addr = await address(e, 400n);
		const healthy = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		expect(healthy.state).equal(SendState.WaitTxConf);

		const outcomes = await new Freighter(e.cfg).resume();
		expect(outcomes.map((o) => [o.id, o.state])).deep.equal([
			[failing.id, SendState.VirtualCommitmentSelect],
			[healthy.id, SendState.Complete]
		]);
		expect(
			isTapError(outcomes[0].error, TapfreighterErrorCode.InsufficientBalance)
		).equal(true);
		expect(outcomes[0].parcel).equal(undefined);
		expect(outcomes[1].error).equal(undefined);
		expect(outcomes[1].parcel!.state).equal(SendState.Complete);
		expect((await e.freighter.listBalances())[0].balance).equal(600n);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	it('waits for the confirmation of every broadcast parcel at once', async () => {
		const e = await env();
		await e.minter.queue({
			name: 'second asset',
			type: AssetType.Normal,
			amount: 500n
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const sent: SendParcel[] = [];
		for (const a of await e.minter.listAssets()) {
			const addr = await e.receiver.createAddress({
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				amount: 100n,
				version: AddressVersion.V1,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
			sent.push(await e.freighter.send({ addresses: [addr], feeRate: 1 }));
		}
		expect(sent.map((p) => p.state)).deep.equal([
			SendState.WaitTxConf,
			SendState.WaitTxConf
		]);
		const peak = overlapWaits(e.cfg.chain);

		const outcomes = await new Freighter(e.cfg).resume();
		expect(outcomes.map((o) => [o.id, o.state, o.error])).deep.equal(
			sent.map((p) => [p.id, SendState.Complete, undefined])
		);
		expect(peak()).equal(2);
	});

	for (const state of [ReceiveState.Located, ReceiveState.Verified]) {
		it(`resumes a receive stopped at stage ${state} from its stored address`, async () => {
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
			// Never paid, so it stays Registered and is not polled.
			const unpaid = await address(e, 100n);

			const outcomes = await new Freighter(e.receiverCfg).resumeReceives();
			expect(outcomes.map((o) => [o.id, o.state, o.error])).deep.equal([
				[encodeAddress(addr), ReceiveState.Complete, undefined]
			]);
			expect(outcomes[0].receive!.state).equal(ReceiveState.Complete);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			expect((await inner.getReceive(encodeAddress(unpaid)))!.state).equal(
				ReceiveState.Registered
			);
			expect(await new Freighter(e.receiverCfg).resumeReceives()).deep.equal(
				[]
			);
		});
	}

	it('reports a receive that cannot finish without stopping the others', async () => {
		const e = await env();
		const good = await address(e, 400n);
		const bad = await address(e, 300n);
		const p = await e.freighter.send({ addresses: [good], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(good, ReceiveState.Located);
		const receives = e.receiverCfg.stores.receives;
		const record = (await receives.getReceive(encodeAddress(bad)))!;
		// Located on an anchor whose proof the courier never had.
		await receives.putReceive({
			...record,
			state: ReceiveState.Located,
			locator: {
				assetId: '00'.repeat(32),
				scriptKey: '02'.repeat(33),
				anchorOutPoint: `${'11'.repeat(32)}:0`
			}
		});

		const outcomes = await new Freighter(e.receiverCfg).resumeReceives();
		expect(outcomes.map((o) => [o.id, o.state])).deep.equal([
			[encodeAddress(good), ReceiveState.Complete],
			[encodeAddress(bad), ReceiveState.Located]
		]);
		expect(outcomes[0].error).equal(undefined);
		expect(outcomes[1].error).instanceOf(Error);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});
});

describe('tapfreighter reorg safety', () => {
	const COURIER = 'universerpc://localhost:10029';
	const sentTx = (p: SendParcel): MsgTx =>
		decodeTx(Buffer.from(p.signedTx!, 'hex'));
	const expectCode = async (
		run: Promise<unknown>,
		code: string
	): Promise<void> => {
		try {
			await run;
		} catch (error) {
			expect(isTapError(error, code), String(error)).equal(true);
			return;
		}
		expect.fail(`expected ${code}`);
	};
	const spendable = async (f: Freighter): Promise<OwnedAssetRecord[]> =>
		(await f.listAssets()).filter((a) => !a.spent && !a.watchOnly);
	const verifyStored = async (
		f: Freighter,
		records: OwnedAssetRecord[]
	): Promise<void> => {
		for (const a of records)
			await verifyFile(
				decodeFile(
					await f.exportProof(
						Buffer.from(a.assetId, 'hex'),
						Buffer.from(a.scriptKey, 'hex'),
						a.anchorOutPoint
					)
				),
				f.verifierContext()
			);
	};

	it('builds and delivers proofs only once the anchor is minConfirmations deep', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const deep = new Freighter({ ...e.cfg, minConfirmations: 3 });
		const addr = await address(e, 400n);
		const p = await deep.send({ addresses: [addr], feeRate: 1 });
		chain.shallow = true;
		await expectCode(
			deep.waitForConfirmation(p.id),
			TapgardenErrorCode.NotBuried
		);
		expect((await deep.getParcel(p.id)).state).equal(SendState.WaitTxConf);
		// Nothing reached the courier, so the receiver has nothing to import.
		await expectCode(e.receiver.receive(addr), CourierErrorCode.ProofNotFound);
		chain.shallow = false;
		const done = await deep.waitForConfirmation(p.id);
		expect(done.state).equal(SendState.Complete);
		expect(chain.depths).to.include(3);
		expect(
			(await chain.currentHeight()) - done.block!.height + 1
		).to.be.at.least(3);
		expect(() => new Freighter({ ...e.cfg, minConfirmations: 0 })).to.throw(
			TapError
		);
	});

	it('holds resumed sends and receives until the current depth', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const deep = new Freighter({ ...e.cfg, minConfirmations: 3 });
		const addr = await address(e, 400n);
		// Confirmed at one confirmation, as under an earlier config.
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.advance(p.id, SendState.StorePostAnchorTxConf);
		chain.shallow = true;
		await expectCode(deep.advance(p.id), TapgardenErrorCode.NotBuried);
		expect((await deep.getParcel(p.id)).state).equal(
			SendState.StorePostAnchorTxConf
		);
		await e.freighter.advance(p.id, SendState.TransferProofs);
		await expectCode(deep.advance(p.id), TapgardenErrorCode.NotBuried);
		expect((await deep.getParcel(p.id)).state).equal(SendState.TransferProofs);
		await expectCode(e.receiver.receive(addr), CourierErrorCode.ProofNotFound);
		chain.shallow = false;
		expect((await deep.advance(p.id)).state).equal(SendState.Complete);

		// The send left its anchor three deep.
		await e.receiver.receive(addr, ReceiveState.Verified);
		const deeper = new Freighter({ ...e.receiverCfg, minConfirmations: 5 });
		chain.shallow = true;
		await expectCode(deeper.receive(addr), TapgardenErrorCode.NotBuried);
		expect(await deeper.listBalances()).deep.equal([]);
		chain.shallow = false;
		expect((await deeper.receive(addr)).state).equal(ReceiveState.Complete);
		expect((await deeper.listBalances())[0].balance).equal(400n);
	});

	it('rebuilds, republishes and spends a mint whose block was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: courier
		});
		await minter.queue({
			name: 'reorged',
			type: AssetType.Normal,
			amount: 50n
		});
		const m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const before = await minter.getBatch(m.batchId);
		// Five deep, so the orphaned height is past the safe depth once replaced.
		chain.mine(4);
		chain.reorgOut(decodeTx(Buffer.from(before.genesis!.signedTx!, 'hex')));
		const minted = (await spendable(e.freighter)).filter(
			(a) => a.name === 'reorged'
		);
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(minted[0].asset, 'hex')).genesis,
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		let failed = false;
		await e.freighter
			.send({ addresses: [addr], feeRate: 1 })
			.catch(() => (failed = true));
		expect(failed).equal(true);

		expect(await minter.repairProofs()).deep.equal([{ batchId: m.batchId }]);
		const after = await minter.getBatch(m.batchId);
		expect(after.block!.height).to.be.greaterThan(before.block!.height);
		await verifyStored(e.freighter, minted);
		const published = await courier.receiveProof({
			assetId: minted[0].assetId,
			scriptKey: minted[0].scriptKey,
			anchorOutPoint: minted[0].anchorOutPoint
		});
		expect(published.toString('hex')).equal(
			(
				await e.freighter.exportProof(
					Buffer.from(minted[0].assetId, 'hex'),
					Buffer.from(minted[0].scriptKey, 'hex'),
					minted[0].anchorOutPoint
				)
			).toString('hex')
		);
		expect(await minter.repairProofs()).deep.equal([]);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(20n);
	});

	it('rebuilds change, passive and recipient proofs after a reorg, delivers them again and spends the change', async () => {
		const e = await env(1, true);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		const delivered = p.proofs!.find((f) => f.address)!;
		const before = await courier.receiveProof(delivered.locator);
		chain.reorgOut(sentTx(p));
		const held = await spendable(e.freighter);
		expect(held.map((a) => a.amount).sort()).deep.equal(['123', '600']);

		const repaired = await e.freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		// The recipient's output is stored too, as watch-only.
		const unspent = (await e.freighter.listAssets()).filter((a) => !a.spent);
		expect(unspent).to.have.length(3);
		expect(repaired.map((r) => r.id).sort()).deep.equal(
			[
				p.id,
				...unspent.map((a) => `${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`)
			].sort()
		);
		await verifyStored(e.freighter, held);
		const after = await e.freighter.getParcel(p.id);
		expect(after.state).equal(SendState.Complete);
		expect(after.block!.height).to.be.greaterThan(p.block!.height);
		const redelivered = await courier.receiveProof(delivered.locator);
		expect(redelivered.equals(before)).equal(false);
		expect(redelivered.toString('hex')).equal(
			after.proofs!.find((f) => f.address)!.file
		);
		expect(await e.freighter.repairProofs()).deep.equal([]);

		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		const next = await address(e, 500n);
		const second = await e.freighter.send({ addresses: [next], feeRate: 1 });
		await e.freighter.waitForConfirmation(second.id);
		await e.receiver.receive(next);
		expect((await e.receiver.listBalances())[0].balance).equal(900n);
	});

	for (const cleanup of ['burial', 'pruning']) {
		it(`keeps a repaired burn proof after ${cleanup}`, async () => {
			const e = await env(1);
			const chain = e.cfg.chain as Chain;
			const [minted] = await e.minter.listAssets();
			const p = await e.freighter.waitForConfirmation(
				(
					await e.freighter.burn({
						assetId: Buffer.from(minted.assetId, 'hex'),
						amount: 50n,
						feeRate: 1
					})
				).id
			);
			const burned = (await e.freighter.listAssets()).find(
				(a) => a.amount === '50'
			)!;
			expect(burned.spent).equal(true);
			await verifyStored(e.freighter, [burned]);
			if (cleanup === 'pruning')
				expect(await e.freighter.pruneCompleted()).deep.equal([p.id]);
			chain.reorgOut(sentTx(p));
			const repaired = await e.freighter.repairProofs();
			expect(repaired.filter((r) => r.error)).deep.equal([]);
			expect(repaired.filter((r) => r.parcel)).deep.equal([
				{ id: p.id, parcel: true }
			]);
			await verifyStored(e.freighter, [burned]);

			if (cleanup === 'burial') {
				chain.mine(10);
				expect(await e.freighter.repairProofs()).deep.equal([]);
			} else {
				expect(await e.freighter.pruneCompleted()).deep.equal([p.id]);
			}
			const after = await e.freighter.getParcel(p.id);
			expect(!!after.buried).equal(cleanup === 'burial');
			expect(after.proofs!.some((f) => f.file)).equal(false);
			await verifyStored(e.freighter, [burned]);
			expect(await e.freighter.repairProofs()).deep.equal([]);
		});
	}

	it('delivers a repaired send again on the next pass after a courier failure', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		chain.reorgOut(sentTx(p));
		const deliver = courier.deliverProofs;
		courier.deliverProofs = async (): Promise<void> => {
			throw new Error('courier down');
		};
		const failed = (await e.freighter.repairProofs()).find((r) => r.parcel);
		expect(failed?.error).to.be.an('error');
		courier.deliverProofs = deliver;
		expect(
			(await e.freighter.repairProofs()).filter((r) => r.parcel)
		).deep.equal([{ id: p.id, parcel: true }]);
		const after = await e.freighter.getParcel(p.id);
		expect(after.state).equal(SendState.Complete);
		const sent = after.proofs!.find((f) => f.address)!;
		expect((await courier.receiveProof(sent.locator)).toString('hex')).equal(
			sent.file
		);
	});

	it('receives a proof delivered before a reorg, then repairs it once imported', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		chain.reorgOut(sentTx(p));
		await e.receiver.receive(addr);
		const [got] = await spendable(e.receiver);
		await verifyStored(e.receiver, [got]);

		// The orphaned height is past the safe depth, but the pass still
		// repairs it rather than retiring it by age.
		const id = `${got.assetId}:${got.scriptKey}:${got.anchorOutPoint}`;
		chain.reorgOut(sentTx(p));
		chain.mine(10);
		expect(
			(await e.receiver.repairProofs()).map((r) => [r.id, r.error])
		).deep.equal([[id, undefined]]);
		await verifyStored(e.receiver, [got]);
		chain.reorgOut(sentTx(p));
		const locator = {
			assetId: got.assetId,
			scriptKey: got.scriptKey,
			anchorOutPoint: got.anchorOutPoint
		};
		expect(
			(await e.receiver.repairProof(locator)).map((r) => [r.id, r.error])
		).deep.equal([[id, undefined]]);
		await verifyStored(e.receiver, [got]);
		const back = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(got.asset, 'hex')).genesis,
			amount: 100n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const sent = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(sent.id);
		await e.freighter.receive(back);
		expect((await e.receiver.listBalances())[0].balance).equal(300n);
	});

	it('imports a receive stopped at Verified after its block was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		await e.receiver.receive(addr, ReceiveState.Verified);
		chain.reorgOut(sentTx(p));
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		const [got] = await spendable(e.receiver);
		await verifyStored(e.receiver, [got]);
	});

	it('imports a grouped receive stopped at Verified after the group anchor was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const minter = new Minter({ ...e.cfg, wallet: e.wallet });
		await minter.queue({
			name: 'grouped',
			type: AssetType.Normal,
			amount: 50n,
			newGroup: true
		});
		const m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const mint = await minter.getBatch(m.batchId);
		const minted = (await spendable(e.freighter)).find(
			(a) => a.name === 'grouped'
		)!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(minted.asset, 'hex')).genesis,
			groupKey: Buffer.from(minted.groupKey!, 'hex'),
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		await e.receiver.receive(addr, ReceiveState.Verified);
		chain.reorgOut(
			decodeTx(Buffer.from(mint.genesis!.signedTx!, 'hex')),
			sentTx(p)
		);
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		await verifyStored(e.receiver, await spendable(e.receiver));
	});

	it('receives a reissued group asset after the group anchor was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: courier
		});
		const mint = async (name: string, groupKey?: string): Promise<MsgTx> => {
			await minter.queue({
				name,
				type: AssetType.Normal,
				amount: 50n,
				...(groupKey
					? { groupKey: Buffer.from(groupKey, 'hex') }
					: { newGroup: true })
			});
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			const b = await minter.getBatch(m.batchId);
			return decodeTx(Buffer.from(b.genesis!.signedTx!, 'hex'));
		};
		const anchorTx = await mint('anchor');
		const anchor = (await spendable(e.freighter)).find(
			(a) => a.name === 'anchor'
		)!;
		const reissueTx = await mint('reissue', anchor.groupKey);
		const reissued = (await spendable(e.freighter)).find(
			(a) => a.name === 'reissue'
		)!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(reissued.asset, 'hex')).genesis,
			groupKey: Buffer.from(reissued.groupKey!, 'hex'),
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		chain.reorgOut(anchorTx, reissueTx, sentTx(p));
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		await verifyStored(e.receiver, await spendable(e.receiver));
	});
});

describe('tapfreighter store scale', () => {
	const COURIER = 'universerpc://localhost:10029';

	/** Counts the records each lookup returns, and listings with no filter. */
	const counting = (
		inner: FreighterStores
	): {
		stores: FreighterStores;
		counts: { read: number; unfiltered: string[] };
	} => {
		const counts = { read: 0, unfiltered: [] as string[] };
		const seen = <T>(name: string, filter: unknown, rows: T[]): T[] => {
			if (!filter) counts.unfiltered.push(name);
			counts.read += rows.length;
			return rows;
		};
		const { assets, parcels, receives } = inner;
		const stores: FreighterStores = {
			...inner,
			assets: {
				putGroup: (g) => assets.putGroup(g),
				getGroup: (k) => assets.getGroup(k),
				putAsset: (a) => assets.putAsset(a),
				getAsset: async (id, key, op) => {
					const a = await assets.getAsset!(id, key, op);
					if (a) counts.read++;
					return a;
				},
				listAssets: async (f) =>
					seen('listAssets', f, await assets.listAssets(f)),
				reserveAssets: (id, expected) => assets.reserveAssets!(id, expected),
				releaseAssets: (id) => assets.releaseAssets!(id)
			},
			parcels: {
				putParcel: (p) => parcels.putParcel(p),
				getParcel: (id) => parcels.getParcel(id),
				listParcels: async (f) =>
					seen('listParcels', f, await parcels.listParcels(f))
			},
			receives: {
				putReceive: (r) => receives.putReceive(r),
				getReceive: (id) => receives.getReceive(id),
				listReceives: async (f) =>
					seen('listReceives', f, await receives.listReceives(f))
			}
		};
		return { stores, counts };
	};

	it('sends from 10,000 asset records and 10,000 completed parcels without reading them', async () => {
		const e = await env();
		const [minted] = await e.minter.listAssets();
		for (let i = 0; i < 10_000; i++) {
			const n = i.toString(16).padStart(64, '0');
			await e.cfg.stores.assets.putAsset({
				...minted,
				assetId: n,
				anchorOutPoint: `${n}:0`,
				spent: i % 2 === 0
			});
			await e.cfg.stores.parcels.putParcel({
				id: `old${i}`,
				state: SendState.Complete,
				addresses: [],
				feeRate: 1,
				buried: true
			});
		}
		const c = counting(e.cfg.stores);
		const f = new Freighter({ ...e.cfg, stores: c.stores });
		const addr = await address(e, 400n);
		const p = await f.waitForConfirmation(
			(await f.send({ addresses: [addr], feeRate: 1 })).id
		);
		expect(p.state).equal(SendState.Complete);
		expect(c.counts.unfiltered).deep.equal([]);
		expect(c.counts.read).to.be.lessThan(20);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	it('prunes a completed send without changing balances, listings or resume, and still repairs it after a reorg', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		// Completion drops what only an unfinished send needs.
		for (const field of [
			'packets',
			'unsignedPackets',
			'inputs',
			'prunedAssets',
			'template',
			'psbt'
		] as const)
			expect(p[field], field).equal(undefined);
		expect(p.inputLocators).to.have.length(1);
		expect(p.proofs!.every((f) => f.file)).equal(true);
		await e.receiver.receive(addr);

		const balances = await e.freighter.listBalances();
		const listed = await e.cfg.stores.parcels.listParcels();
		expect(await e.freighter.pruneCompleted()).deep.equal([p.id]);
		expect(await e.freighter.pruneCompleted()).deep.equal([]);
		const pruned = await e.freighter.getParcel(p.id);
		expect(pruned.proofs!.some((f) => f.file)).equal(false);
		expect(pruned.proofs!.map((f) => f.locator)).deep.equal(
			p.proofs!.map((f) => f.locator)
		);
		expect(await e.freighter.listBalances()).deep.equal(balances);
		expect(await e.freighter.resume()).deep.equal([]);
		expect(
			(await e.cfg.stores.parcels.listParcels()).map((x) => [
				x.id,
				x.state,
				x.signedTx,
				x.block
			])
		).deep.equal(listed.map((x) => [x.id, x.state, x.signedTx, x.block]));

		// The files are read back from the proof store and delivered again.
		const delivered = p.proofs!.find((f) => f.address)!;
		const before = await courier.receiveProof(delivered.locator);
		chain.reorgOut(decodeTx(Buffer.from(p.signedTx!, 'hex')));
		const repaired = await e.freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		expect(repaired.filter((r) => r.parcel)).deep.equal([
			{ id: p.id, parcel: true }
		]);
		const after = await e.freighter.getParcel(p.id);
		const redelivered = await courier.receiveProof(delivered.locator);
		expect(redelivered.equals(before)).equal(false);
		expect(redelivered.toString('hex')).equal(
			after.proofs!.find((f) => f.address)!.file
		);

		// Once buried, the send drops its files again.
		chain.mine(10);
		await e.freighter.repairProofs();
		const settled = await e.freighter.getParcel(p.id);
		expect(settled.buried).equal(true);
		expect(settled.proofs!.some((f) => f.file)).equal(false);

		const next = await address(e, 500n);
		const second = await e.freighter.send({ addresses: [next], feeRate: 1 });
		await e.freighter.waitForConfirmation(second.id);
		await e.receiver.receive(next);
		expect((await e.receiver.listBalances())[0].balance).equal(900n);
	});
});

describe('tapfreighter history', () => {
	it('lists batches, transfers, burns, addresses, receives, UTXOs, groups, meta and balances', async function () {
		this.timeout(30_000);
		// Batch one mints 'flow asset' and the 'passive' asset beside it.
		const e = await env(1, true);
		const minter = new Minter({ ...e.cfg, wallet: e.wallet });
		const meta = {
			type: MetaType.Opaque,
			data: Buffer.from('group meta'),
			universeCommitments: false,
			unknownOddTypes: []
		};
		await minter.queue({
			name: 'group anchor',
			type: AssetType.Normal,
			amount: 500n,
			newGroup: true,
			meta
		});
		let m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const anchor = (await minter.listAssets()).find(
			(a) => a.name === 'group anchor'
		)!;
		await minter.queue({
			name: 'group reissue',
			type: AssetType.Normal,
			amount: 250n,
			groupKey: Buffer.from(anchor.groupKey!, 'hex')
		});
		m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const cancelled = await minter.queue({
			name: 'never minted',
			type: AssetType.Normal,
			amount: 1n
		});
		await minter.cancel(cancelled.batchId);

		// A send of 400 out of 1000 leaves 600 in change beside the passive asset.
		const flow = (await e.freighter.listAssets()).find(
			(a) => a.name === 'flow asset'
		)!;
		const genesis = decodeAsset(Buffer.from(flow.asset, 'hex')).genesis;
		const out = await address(e, 400n);
		const sent = await e.freighter.send({ addresses: [out], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(out);
		// The receiver pays 100 back to an address of the sender.
		const back = await e.freighter.createAddress({
			genesis,
			amount: 100n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const returned = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(returned.id);
		await e.freighter.receive(back);
		const burnt = await e.freighter.burn({
			assetId: Buffer.from(anchor.assetId, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(burnt.id);
		const tooMuch = await address(e, 5000n);
		const failed = await e.freighter
			.send({ addresses: [tooMuch], feeRate: 1 })
			.then(
				() => expect.fail('sent more than the balance'),
				(err: unknown) => err as Error
			);

		const batches = await minter.listBatches();
		expect(
			batches.map((b) => [b.state, b.seedlings.map((s) => s.name)])
		).deep.equal([
			[BatchState.Finalized, ['flow asset', 'passive']],
			[BatchState.Finalized, ['group anchor']],
			[BatchState.Finalized, ['group reissue']],
			[BatchState.SeedlingCancelled, ['never minted']]
		]);
		expect(batches[1].seedlings[0].newGroup).equal(true);
		expect(batches[2].seedlings[0].groupKey).equal(anchor.groupKey);
		expect(batches[1].assets).deep.equal([
			{
				assetId: anchor.assetId,
				name: 'group anchor',
				type: AssetType.Normal,
				amount: 500n,
				groupKey: anchor.groupKey
			}
		]);
		expect(batches[1].anchorOutPoint).equal(anchor.anchorOutPoint);
		expect(batches[1].blockHeight).a('number');
		expect(batches[3].assets).deep.equal([]);
		for (const b of batches) {
			expect(b.createdAt).a('number');
			expect(b.updatedAt! >= b.createdAt!).equal(true);
		}
		expect(
			(
				await minter.listBatches({ states: [BatchState.SeedlingCancelled] })
			).map((b) => b.id)
		).deep.equal([cancelled.batchId]);

		const transfers = await e.freighter.listTransfers();
		expect(transfers.map((t) => [t.id, t.kind, t.state])).deep.equal([
			[sent.id, 'send', SendState.Complete],
			[burnt.id, 'burn', SendState.Complete],
			[transfers[2].id, 'send', SendState.Cancelled]
		]);
		const [send, burn, cancelledSend] = transfers;
		expect(send.recipients).deep.equal([
			{
				address: encodeAddress(out),
				assetId: flow.assetId,
				amount: 400n
			}
		]);
		// The passive asset in the same anchor is an input too.
		expect(
			send.inputs.map((i) => i.amount!).sort((x, y) => Number(x - y))
		).deep.equal([123n, 1000n]);
		const recipient = send.outputs.find((o) => o.address)!;
		expect([recipient.amount, recipient.delivered]).deep.equal([400n, true]);
		const change = send.outputs.find(
			(o) => !o.address && o.assetId === flow.assetId
		)!;
		expect(change.amount).equal(600n);
		// The passive asset moved into the change anchor.
		expect(send.outputs.find((o) => o.assetId !== flow.assetId)).to.include({
			anchorOutPoint: change.anchorOutPoint,
			amount: 123n
		});
		expect(send.anchorTxid).equal(change.anchorOutPoint.split(':')[0]);
		expect(send.blockHeight).a('number');
		expect(send.feeRate).equal(1);
		expect(cancelledSend.error).equal(failed.message);
		expect(cancelledSend.inputs).deep.equal([]);
		expect(burn.burn).deep.equal({ assetId: anchor.assetId, amount: 100n });
		expect(
			(await e.freighter.listTransfers({ kind: 'burn' })).map((t) => t.id)
		).deep.equal([burnt.id]);
		expect(
			(await e.freighter.listTransfers({ anchorTxid: send.anchorTxid })).map(
				(t) => t.id
			)
		).deep.equal([sent.id]);
		expect(await e.freighter.listTransfers({ activeOnly: true })).deep.equal(
			[]
		);
		expect(
			(await e.receiver.listTransfers()).map((t) => [
				t.id,
				t.recipients[0].amount
			])
		).deep.equal([[returned.id, 100n]]);

		const burns = await e.freighter.listBurns();
		expect(burns).to.have.length(1);
		expect(burns[0]).to.include({
			id: burnt.id,
			state: SendState.Complete,
			assetId: anchor.assetId,
			amount: 100n,
			anchorTxid: burn.anchorTxid
		});

		const addresses = await e.freighter.listAddresses();
		expect(addresses).to.have.length(1);
		expect(addresses[0]).to.include({
			address: encodeAddress(back),
			version: AddressVersion.V1,
			assetId: flow.assetId,
			amount: 100n,
			state: ReceiveState.Complete
		});
		const receives = await e.freighter.listReceives();
		expect(receives.map((r) => [r.address, r.state])).deep.equal([
			[encodeAddress(back), ReceiveState.Complete]
		]);
		expect(receives[0].outputs.map((o) => [o.assetId, o.amount])).deep.equal([
			[flow.assetId, 100n]
		]);
		expect(
			(
				await e.receiver.listReceives({ address: encodeAddress(out) })
			)[0].outputs.map((o) => o.amount)
		).deep.equal([400n]);
		// The receiver's address for 5000 never received anything.
		expect(
			await e.receiver.listReceives({ address: encodeAddress(tooMuch) })
		).deep.equal([]);
		expect(await e.receiver.listAddresses()).to.have.length(2);

		const balances = await e.freighter.listBalances();
		const byName = new Map(balances.map((b) => [b.name, b.balance]));
		expect(Object.fromEntries(byName)).deep.equal({
			'flow asset': 700n,
			passive: 123n,
			'group anchor': 400n,
			'group reissue': 250n
		});
		const groups = await e.freighter.listBalances({ groupBy: 'groupKey' });
		expect(groups.map((g) => [g.groupKey, g.balance])).deep.equal([
			[anchor.groupKey, 650n]
		]);
		expect(groups[0].balance).equal(
			balances
				.filter((b) => b.groupKey === anchor.groupKey)
				.reduce((sum, b) => sum + b.balance, 0n)
		);
		expect(await minter.listBalances({ groupBy: 'groupKey' })).deep.equal(
			groups
		);

		const utxos = await e.freighter.listUtxos();
		expect(new Set(utxos.map((u) => u.outPoint)).size).equal(utxos.length);
		const held = new Map<string, bigint>();
		for (const u of utxos)
			for (const a of u.assets)
				held.set(a.name, (held.get(a.name) ?? 0n) + a.amount);
		expect(Object.fromEntries(held)).deep.equal(Object.fromEntries(byName));
		expect(
			utxos
				.find((u) => u.outPoint === change.anchorOutPoint)!
				.assets.map((a) => [a.name, a.amount])
				.sort()
		).deep.equal([
			['flow asset', 600n],
			['passive', 123n]
		]);

		const listedGroups = await e.freighter.listGroups();
		expect(listedGroups).to.have.length(1);
		expect(listedGroups[0]).to.include({
			groupKey: anchor.groupKey,
			canIssue: true,
			decimalDisplay: 0,
			balance: 650n
		});
		expect(listedGroups[0].assets.map((a) => a.name).sort()).deep.equal([
			'group anchor',
			'group reissue'
		]);
		// The receiver holds no grouped asset.
		expect(await e.receiver.listGroups()).deep.equal([]);

		expect(
			(await e.freighter.fetchMeta(
				Buffer.from(anchor.assetId, 'hex')
			))!.data.toString()
		).equal('group meta');
		expect(await minter.fetchMeta(Buffer.from(flow.assetId, 'hex'))).equal(
			undefined
		);
		const unknown = await e.freighter
			.fetchMeta(Buffer.alloc(32, 7))
			.catch((err: unknown) => err);
		expect(isTapError(unknown, TapgardenErrorCode.ProofNotFound)).equal(true);
	});

	it('leaves amounts a pending send reserved out of balances when asked', async () => {
		const e = await env(1);
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.advance(p.id, SendState.AnchorSign);
		expect((await e.freighter.listBalances())[0].balance).equal(1000n);
		expect(
			await e.freighter.listBalances({ includeReserved: false })
		).deep.equal([]);
		const [utxo] = await e.freighter.listUtxos();
		expect(utxo.assets[0].reservedBy).equal(p.id);
		await e.freighter.cancel(p.id);
		expect(
			(await e.freighter.listBalances({ includeReserved: false }))[0].balance
		).equal(1000n);
	});
});

describe('tapfreighter packet transfers', () => {
	type E = Awaited<ReturnType<typeof env>>;
	const held = async (f: Freighter, name: string): Promise<OwnedAssetRecord> =>
		(await f.listAssets()).find((r) => r.name === name && !r.spent)!;
	/** A template paying `amount` to a raw BIP 86 script key of the receiver. */
	const toReceiver = async (
		e: E,
		name: string,
		amount: bigint,
		anchorKey?: Awaited<ReturnType<TestKeys['deriveNextKey']>>,
		outputIndex = 0
	): Promise<{
		template: VPacket;
		scriptKey: Awaited<ReturnType<TestKeys['deriveNextKey']>>;
		anchorKey: Awaited<ReturnType<TestKeys['deriveNextKey']>>;
	}> => {
		const a = await held(e.freighter, name);
		const scriptKey = await e.receiverCfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const anchor =
			anchorKey ??
			(await e.receiverCfg.keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY));
		return {
			template: forInteractiveSend(
				Buffer.from(a.assetId, 'hex'),
				amount,
				{ pubKey: bip86ScriptKey(scriptKey.pubKey) },
				0n,
				0n,
				outputIndex,
				toPsbtKeyDescriptor(anchor),
				decodeAsset(Buffer.from(a.asset, 'hex')).version,
				'taprt'
			),
			scriptKey,
			anchorKey: anchor
		};
	};
	/** Imports the receiver's proof from a completed parcel, as an out of band handover. */
	const handOver = async (
		e: E,
		parcel: SendParcel,
		scriptKey: Awaited<ReturnType<TestKeys['deriveNextKey']>>,
		anchorKey: Awaited<ReturnType<TestKeys['deriveNextKey']>>
	): Promise<void> => {
		const key = bip86ScriptKey(scriptKey.pubKey).toString('hex');
		const files = parcel.proofs!.filter((f) => f.locator.scriptKey === key);
		expect(files).to.have.length.greaterThan(0);
		for (const f of files)
			await e.receiver.importProof(Buffer.from(f.file!, 'hex'), {
				scriptKey,
				anchorKey
			});
	};
	const balance = async (f: Freighter, name: string): Promise<bigint> =>
		(await f.listBalances()).find((b) => b.name === name)?.balance ?? 0n;

	it('sends to a raw script key with change and a passive asset, and the receiver spends it', async function () {
		this.timeout(20_000);
		const e = await env(1, true);
		const { template, scriptKey, anchorKey } = await toReceiver(
			e,
			'flow asset',
			400n
		);
		const p = await e.freighter.sendPackets({
			packets: [template],
			feeRate: 1,
			label: 'interactive'
		});
		expect(p.state).equal(SendState.WaitTxConf);
		const done = await e.freighter.waitForConfirmation(p.id);
		// Recipient, change and passive proofs were each verified before storing.
		for (const f of done.proofs!)
			await verifyFile(
				decodeFile(Buffer.from(f.file!, 'hex')),
				e.freighter.verifierContext()
			);
		expect(await balance(e.freighter, 'flow asset')).equal(600n);
		expect(await balance(e.freighter, 'passive')).equal(123n);
		await handOver(e, done, scriptKey, anchorKey);
		expect(await balance(e.receiver, 'flow asset')).equal(400n);
		const [view] = await e.freighter.listTransfers();
		expect(view.label).equal('interactive');

		const back = await e.freighter.createAddress({
			genesis: decodeAsset(
				Buffer.from((await held(e.freighter, 'flow asset')).asset, 'hex')
			).genesis,
			amount: 150n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const sent = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(sent.id);
		await e.freighter.receive(back);
		expect(await balance(e.receiver, 'flow asset')).equal(250n);
		expect(await balance(e.freighter, 'flow asset')).equal(750n);
	});

	it('anchors packets signed outside the library, and refuses ones changed beyond their witnesses', async function () {
		this.timeout(20_000);
		const e = await env(1);
		// This Freighter cannot sign, so every witness must come from outside.
		const freighter = new Freighter({
			...e.cfg,
			signer: {
				signVirtualTx: (): Promise<Buffer> =>
					Promise.reject(new Error('no signer'))
			}
		});
		const { template, scriptKey, anchorKey } = await toReceiver(
			e,
			'flow asset',
			300n
		);
		const { parcel, packets } = await freighter.fundPackets({
			packets: [template],
			feeRate: 1
		});
		expect(parcel.state).equal(SendState.VirtualSign);
		const external = new TestKeys();
		for (const pkt of packets) await signVirtualTransaction(pkt, external);

		const tampered = packets.map((pkt) => decodePacket(encodePacket(pkt)));
		const out = tampered[0].outputs.find((o) => o.amount === 300n)!;
		out.asset = { ...out.asset!, amount: 299n };
		try {
			await freighter.anchorSignedPackets(parcel.id, tampered);
			expect.fail('tampered packet anchored');
		} catch (err) {
			expect(isTapError(err, TapfreighterErrorCode.InvalidRequest)).equal(true);
		}
		expect((await freighter.getParcel(parcel.id)).state).equal(
			SendState.VirtualSign
		);

		const sent = await freighter.anchorSignedPackets(parcel.id, packets);
		expect(sent.state).equal(SendState.WaitTxConf);
		const done = await freighter.waitForConfirmation(parcel.id);
		await handOver(e, done, scriptKey, anchorKey);
		expect(await balance(freighter, 'flow asset')).equal(700n);
		expect(await balance(e.receiver, 'flow asset')).equal(300n);
	});

	it('moves two unrelated asset IDs from different anchors in one anchor transaction', async function () {
		this.timeout(20_000);
		const e = await env(1);
		await e.minter.queue({
			name: 'other',
			type: AssetType.Normal,
			amount: 50n
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const first = await toReceiver(e, 'flow asset', 400n);
		const second = await toReceiver(e, 'other', 20n, first.anchorKey);
		expect((await held(e.freighter, 'flow asset')).anchorOutPoint).not.equal(
			(await held(e.freighter, 'other')).anchorOutPoint
		);
		const p = await e.freighter.sendPackets({
			packets: [first.template, second.template],
			feeRate: 1
		});
		const tx = decodeTx(Buffer.from(p.signedTx!, 'hex'));
		expect(tx.txIn.length).equal(2);
		const done = await e.freighter.waitForConfirmation(p.id);
		const outPoints = new Set(
			done.proofs!.map((f) => f.locator.anchorOutPoint.split(':')[0])
		);
		expect(outPoints.size).equal(1);
		await handOver(e, done, first.scriptKey, first.anchorKey);
		await handOver(e, done, second.scriptKey, second.anchorKey);
		expect(await balance(e.freighter, 'flow asset')).equal(600n);
		expect(await balance(e.freighter, 'other')).equal(30n);
		expect(await balance(e.receiver, 'flow asset')).equal(400n);
		expect(await balance(e.receiver, 'other')).equal(20n);
	});

	it('rejects templates that pay addresses or repeat an asset ID', async () => {
		const e = await env(1);
		const { template } = await toReceiver(e, 'flow asset', 10n);
		for (const packets of [[], [template, template]])
			try {
				await e.freighter.queueTransfer({ packets, feeRate: 1 });
				expect.fail('queued');
			} catch (err) {
				expect(isTapError(err, TapfreighterErrorCode.InvalidRequest)).equal(
					true
				);
			}
	});

	it('burns by group key across two tranches with a note', async function () {
		this.timeout(20_000);
		const e = await env(1);
		await e.minter.queue({
			name: 'tranche a',
			type: AssetType.Normal,
			amount: 100n,
			newGroup: true
		});
		await e.minter.queue({
			name: 'tranche b',
			type: AssetType.Normal,
			amount: 100n,
			groupAnchor: 'tranche a'
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const groupKey = (await held(e.freighter, 'tranche a')).groupKey!;
		const group = async (): Promise<bigint> =>
			(await e.freighter.listBalances({ groupBy: 'groupKey' })).find(
				(g) => g.groupKey === groupKey
			)!.balance;
		expect(await group()).equal(200n);
		const burn = await e.freighter.burn({
			groupKey: Buffer.from(groupKey, 'hex'),
			amount: 150n,
			feeRate: 1,
			note: 'supply cut'
		});
		await e.freighter.waitForConfirmation(burn.id);
		expect(await group()).equal(50n);
		const [view] = await e.freighter.listBurns();
		expect(view).to.include({ groupKey, amount: 150n, note: 'supply cut' });
		const burnt = (await e.freighter.listAssets()).filter(
			(a) =>
				a.groupKey === groupKey &&
				isBurn(decodeAsset(Buffer.from(a.asset, 'hex')))
		);
		expect(new Set(burnt.map((a) => a.assetId)).size).equal(2);
		expect(burnt.reduce((s, a) => s + BigInt(a.amount), 0n)).equal(150n);
	});

	it('burns only the requested amount when selection takes a tranche it does not need', async function () {
		this.timeout(30_000);
		const e = await env(1);
		await e.minter.queue({
			name: 'tranche a',
			type: AssetType.Normal,
			amount: 100n,
			newGroup: true
		});
		await e.minter.queue({
			name: 'tranche b',
			type: AssetType.Normal,
			amount: 100n,
			groupAnchor: 'tranche a'
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const groupKey = (await held(e.freighter, 'tranche a')).groupKey!;
		// Received in this order, A40, B20 and A60 are selected together for
		// 100, which A alone covers.
		for (const [name, amount] of [
			['tranche a', 40n],
			['tranche b', 20n],
			['tranche a', 60n]
		] as const) {
			const addr = await e.receiver.createAddress({
				genesis: decodeAsset(
					Buffer.from((await held(e.freighter, name)).asset, 'hex')
				).genesis,
				groupKey: Buffer.from(groupKey, 'hex'),
				amount,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
			const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(sent.id);
			await e.receiver.receive(addr);
		}
		const burn = await e.receiver.burn({
			groupKey: Buffer.from(groupKey, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burn.id);
		const group = (await e.receiver.listBalances({ groupBy: 'groupKey' })).find(
			(g) => g.groupKey === groupKey
		)!;
		expect(group.balance).equal(20n);
		const burnt = (await e.receiver.listAssets()).filter((a) =>
			isBurn(decodeAsset(Buffer.from(a.asset, 'hex')))
		);
		expect(burnt.reduce((s, a) => s + BigInt(a.amount), 0n)).equal(100n);
	});

	it('cancels a transfer whose signed packets fail to save', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const inner = e.cfg.stores.parcels;
		let failing = false;
		const parcels: SendParcelStore = {
			getParcel: (id) => inner.getParcel(id),
			listParcels: () => inner.listParcels(),
			putParcel: async (p: SendParcel): Promise<void> => {
				await inner.putParcel(p);
				if (failing) {
					failing = false;
					throw new Error('disk');
				}
			}
		};
		const freighter = new Freighter({
			...e.cfg,
			stores: { ...e.cfg.stores, parcels }
		});
		const { template } = await toReceiver(e, 'flow asset', 300n);
		const { parcel, packets } = await freighter.fundPackets({
			packets: [template],
			feeRate: 1
		});
		for (const pkt of packets) await signVirtualTransaction(pkt, e.cfg.signer);
		failing = true;
		try {
			await freighter.anchorSignedPackets(parcel.id, packets);
			expect.fail('anchored');
		} catch (err) {
			expect((err as Error).message).equal('disk');
		}
		expect((await freighter.getParcel(parcel.id)).state).equal(
			SendState.Cancelled
		);
		expect(await freighter.resume()).deep.equal([]);
		expect(await balance(freighter, 'flow asset')).equal(1000n);
	});

	it('does not count an output paid to the recipient descriptors as its own', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const a = await held(e.freighter, 'flow asset');
		const scriptKey = await e.receiverCfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const anchorKey = await e.receiverCfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const template = forInteractiveSend(
			Buffer.from(a.assetId, 'hex'),
			400n,
			{
				pubKey: bip86ScriptKey(scriptKey.pubKey),
				tweakedScriptKey: {
					rawKey: toPsbtKeyDescriptor(scriptKey),
					tweak: Buffer.alloc(0)
				}
			},
			0n,
			0n,
			0,
			toPsbtKeyDescriptor(anchorKey),
			decodeAsset(Buffer.from(a.asset, 'hex')).version,
			'taprt'
		);
		const p = await e.freighter.sendPackets({
			packets: [template],
			feeRate: 1
		});
		const done = await e.freighter.waitForConfirmation(p.id);
		expect(await balance(e.freighter, 'flow asset')).equal(600n);
		await handOver(e, done, scriptKey, anchorKey);
		expect(await balance(e.receiver, 'flow asset')).equal(400n);
	});

	it('finishes a send whose recipient anchor uses a BIP 86 derivation path', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const { template } = await toReceiver(e, 'flow asset', 400n);
		const [out] = template.outputs;
		const bip86 = [86, 1, 0].map((i) => i + 0x80000000).concat([0, 0]);
		out.anchorOutputBip32Derivation[0].bip32Path = bip86;
		out.anchorOutputTaprootBip32Derivation[0].bip32Path = [...bip86];
		const p = await e.freighter.sendPackets({
			packets: [template],
			feeRate: 1
		});
		const done = await e.freighter.waitForConfirmation(p.id);
		expect(done.state).equal(SendState.Complete);
		expect(await balance(e.freighter, 'flow asset')).equal(600n);
	});

	it('puts change after every template output when templates pay separate outputs', async function () {
		this.timeout(20_000);
		const e = await env(1);
		await e.minter.queue({
			name: 'other',
			type: AssetType.Normal,
			amount: 50n
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const first = await toReceiver(e, 'flow asset', 400n);
		const second = await toReceiver(e, 'other', 20n, undefined, 1);
		const p = await e.freighter.sendPackets({
			packets: [first.template, second.template],
			feeRate: 1
		});
		const done = await e.freighter.waitForConfirmation(p.id);
		await handOver(e, done, first.scriptKey, first.anchorKey);
		await handOver(e, done, second.scriptKey, second.anchorKey);
		expect(await balance(e.freighter, 'flow asset')).equal(600n);
		expect(await balance(e.freighter, 'other')).equal(30n);
		expect(await balance(e.receiver, 'flow asset')).equal(400n);
		expect(await balance(e.receiver, 'other')).equal(20n);
	});

	it('refuses templates that share an anchor output but differ on its tapscript sibling', async function () {
		this.timeout(20_000);
		const e = await env(1);
		await e.minter.queue({
			name: 'other',
			type: AssetType.Normal,
			amount: 50n
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const first = await toReceiver(e, 'flow asset', 400n);
		const second = await toReceiver(e, 'other', 20n);
		for (const { template } of [first, second]) {
			const [out] = template.outputs;
			out.anchorOutputInternalKey = undefined;
			out.anchorOutputBip32Derivation = [];
			out.anchorOutputTaprootBip32Derivation = [];
		}
		second.template.outputs[0].anchorOutputTapscriptSibling = preimageFromLeaf(
			Buffer.from([0x51])
		);
		try {
			await e.freighter.sendPackets({
				packets: [first.template, second.template],
				feeRate: 1
			});
			expect.fail('sent');
		} catch (err) {
			expect(isTapError(err, TapfreighterErrorCode.InvalidRequest)).equal(true);
		}
		expect(await balance(e.freighter, 'flow asset')).equal(1000n);
	});

	it('refuses a template whose outputs share an anchor output but differ on its tapscript sibling', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const { template } = await toReceiver(e, 'flow asset', 400n);
		const other = await e.receiverCfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		template.outputs.push({
			...template.outputs[0],
			amount: 600n,
			scriptKey: { pubKey: bip86ScriptKey(other.pubKey) },
			anchorOutputTapscriptSibling: preimageFromLeaf(Buffer.from([0x51]))
		});
		for (const out of template.outputs) {
			out.anchorOutputInternalKey = undefined;
			out.anchorOutputBip32Derivation = [];
			out.anchorOutputTaprootBip32Derivation = [];
		}
		try {
			await e.freighter.sendPackets({ packets: [template], feeRate: 1 });
			expect.fail('sent');
		} catch (err) {
			expect(isTapError(err, TapfreighterErrorCode.InvalidRequest)).equal(true);
		}
		expect(await balance(e.freighter, 'flow asset')).equal(1000n);
	});

	it('does not count an output as its own when its local descriptors do not derive its keys', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const a = await held(e.freighter, 'flow asset');
		const foreign = await e.receiverCfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const stale = await e.cfg.keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		const anchorKey = await e.cfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const template = forInteractiveSend(
			Buffer.from(a.assetId, 'hex'),
			400n,
			{
				pubKey: bip86ScriptKey(foreign.pubKey),
				tweakedScriptKey: {
					rawKey: toPsbtKeyDescriptor(stale),
					tweak: Buffer.alloc(0)
				}
			},
			0n,
			0n,
			0,
			toPsbtKeyDescriptor(anchorKey),
			decodeAsset(Buffer.from(a.asset, 'hex')).version,
			'taprt'
		);
		const p = await e.freighter.sendPackets({
			packets: [template],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		expect(await balance(e.freighter, 'flow asset')).equal(600n);
		const out = (await e.freighter.listAssets()).find(
			(r) => r.scriptKey === bip86ScriptKey(foreign.pubKey).toString('hex')
		)!;
		expect(out.watchOnly).equal(true);
	});

	it('does not store a tweak from a descriptor that does not derive the script key', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const a = await held(e.freighter, 'flow asset');
		const raw = a.scriptKeyDescriptor!;
		const anchorKey = await e.cfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const template = forInteractiveSend(
			Buffer.from(a.assetId, 'hex'),
			1000n,
			{
				pubKey: Buffer.from(a.scriptKey, 'hex'),
				tweakedScriptKey: {
					rawKey: {
						pubKey: Buffer.from(raw.pubKey, 'hex'),
						family: raw.family,
						index: raw.index
					},
					tweak: Buffer.alloc(32, 1)
				}
			},
			0n,
			0n,
			0,
			toPsbtKeyDescriptor(anchorKey),
			decodeAsset(Buffer.from(a.asset, 'hex')).version,
			'taprt'
		);
		const p = await e.freighter.sendPackets({
			packets: [template],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		expect((await held(e.freighter, 'flow asset')).scriptKeyTweak).equal(
			undefined
		);
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
			amount: 300n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		expect(await balance(e.freighter, 'flow asset')).equal(700n);
	});

	it('refuses a burn naming both or neither of an asset ID and a group key', async () => {
		const e = await env(1);
		const a = await held(e.freighter, 'flow asset');
		for (const req of [
			{ amount: 1n, feeRate: 1 },
			{
				assetId: Buffer.from(a.assetId, 'hex'),
				groupKey: Buffer.alloc(33, 2),
				amount: 1n,
				feeRate: 1
			}
		])
			try {
				await e.freighter.queueBurn(req);
				expect.fail('queued');
			} catch (err) {
				expect(isTapError(err, TapfreighterErrorCode.InvalidRequest)).equal(
					true
				);
			}
	});
});
