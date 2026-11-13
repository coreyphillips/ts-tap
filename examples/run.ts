import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	address as tapAddress,
	asset,
	proof,
	store,
	tapgarden,
	tapfreighter
} from 'ts-tap';
import { EAddressType, generateMnemonic } from 'beignet';
import { unwrap } from '@ts-tap/beignet';
import {
	bitcoin,
	bootstrap,
	COURIER_URI,
	connectAdapter,
	configureTapd,
	makeWallet,
	mine,
	tapd
} from './helpers';
import { broadcastInChild, openDurable } from './restart';

type Adapter = ReturnType<typeof connectAdapter>;
const balance = async (adapter: Adapter, id: string): Promise<bigint> =>
	(await adapter.freighter.listBalances()).find((b) => b.assetId === id)
		?.balance ?? 0n;
const confirmMint = async (adapter: Adapter): Promise<tapgarden.MintResult> => {
	const batch = await adapter.minter.finalize({ feeRate: 1 });
	await mine();
	const result = await adapter.minter.waitForConfirmation(batch.batchId);
	assert.equal(result.state, tapgarden.BatchState.Finalized);
	return result;
};
const confirmSend = async (
	adapter: Adapter,
	parcel: tapfreighter.SendParcel
): Promise<tapfreighter.SendParcel> => {
	await mine();
	const result = await adapter.freighter.advance(parcel.id);
	assert.equal(result.state, tapfreighter.SendState.Complete);
	return result;
};

export const runExamples = async (): Promise<void> => {
	const mnemonicA = generateMnemonic();
	const mnemonicB = generateMnemonic();
	// A uses legacy P2PKH fee inputs; B uses wrapped SegWit. Both finalize a
	// scriptSig that changes the unsigned transaction ID before broadcasting.
	const wallets = [
		await makeWallet('example-A', mnemonicA, true, EAddressType.p2pkh),
		await makeWallet('example-B', mnemonicB, true, EAddressType.p2sh)
	];
	// B keeps its stores in a SQLite file, which example 7 reopens after
	// another process has written to it.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tap-example-'));
	const fileB = path.join(dir, 'example-B.sqlite');
	let durableB = openDurable(fileB);
	let a = connectAdapter(wallets[0]);
	let b = connectAdapter(wallets[1], durableB.stores, durableB.keyIndexes);
	try {
		// 1. Normal asset with metadata and decimal display, plus collectible.
		await b.minter.queue({
			name: 'Example credits',
			type: asset.AssetType.Normal,
			amount: 1000n,
			meta: {
				type: proof.MetaType.Json,
				data: Buffer.from(
					'{"description":"Regtest credits","decimal_display":2}'
				),
				decimalDisplay: 2,
				universeCommitments: false,
				unknownOddTypes: []
			}
		});
		await b.minter.queue({
			name: 'Example collectible',
			type: asset.AssetType.Collectible,
			amount: 1n
		});
		await confirmMint(b);
		const minted = await b.minter.listAssets();
		const coin = minted.find((item) => item.name === 'Example credits')!;
		const genesis = asset.decodeAsset(Buffer.from(coin.asset, 'hex')).genesis;
		assert.equal(await balance(b, coin.assetId), 1000n);
		assert.equal(
			await balance(
				b,
				minted.find((item) => item.type === asset.AssetType.Collectible)!
					.assetId
			),
			1n
		);
		const mintFile = await b.freighter.exportProof(
			Buffer.from(coin.assetId, 'hex'),
			Buffer.from(coin.scriptKey, 'hex'),
			coin.anchorOutPoint
		);
		assert.equal(
			(
				await tapd<{ valid: boolean }>('/v1/taproot-assets/proofs/verify', {
					raw_proof_file: mintFile.toString('hex')
				})
			).valid,
			true
		);
		console.log(
			'1. Mint and balances passed, including tapd proof verification.'
		);

		// 2. Start a group and reissue into it.
		unwrap(await wallets[1].refreshWallet({}));
		await b.minter.queue({
			name: 'Grouped credits',
			type: asset.AssetType.Normal,
			amount: 500n,
			newGroup: true
		});
		await confirmMint(b);
		const grouped = (await b.minter.listAssets()).find(
			(item) => item.name === 'Grouped credits'
		)!;
		unwrap(await wallets[1].refreshWallet({}));
		await b.minter.queue({
			name: 'Grouped credits reissue',
			type: asset.AssetType.Normal,
			amount: 250n,
			groupKey: Buffer.from(grouped.groupKey!, 'hex')
		});
		await confirmMint(b);
		assert.equal(
			(await b.minter.listAssets())
				.filter((item) => item.groupKey === grouped.groupKey)
				.reduce((sum, item) => sum + BigInt(item.amount), 0n),
			750n
		);
		console.log('2. Group issuance and reissuance passed.');

		// 3. A creates an address, B sends, A fetches and verifies its proof.
		unwrap(await wallets[1].refreshWallet({}));
		const receive = await a.freighter.createAddress({
			genesis,
			amount: 1000n,
			version: 1,
			proofCourierAddr: COURIER_URI
		});
		await confirmSend(
			b,
			await b.freighter.send({ addresses: [receive], feeRate: 1 })
		);
		await a.freighter.receive(receive);
		assert.equal(await balance(a, coin.assetId), 1000n);
		assert.equal(await balance(b, coin.assetId), 0n);
		console.log('3. Address send, receive and proof verification passed.');

		// 4. Partial send with change, then spend that change.
		for (const amount of [300n, 200n]) {
			unwrap(await wallets[0].refreshWallet({}));
			const address = await b.freighter.createAddress({
				genesis,
				amount,
				version: 1,
				proofCourierAddr: COURIER_URI
			});
			await confirmSend(
				a,
				await a.freighter.send({ addresses: [address], feeRate: 1 })
			);
			await b.freighter.receive(address);
		}
		assert.equal(await balance(a, coin.assetId), 500n);
		assert.equal(await balance(b, coin.assetId), 500n);
		console.log('4. Partial send and spending its change passed.');

		// 5. A burn removes the amount from the spendable balance.
		unwrap(await wallets[0].refreshWallet({}));
		const burned = await confirmSend(
			a,
			await a.freighter.burn({
				assetId: Buffer.from(coin.assetId, 'hex'),
				amount: 50n,
				feeRate: 1
			})
		);
		assert.equal(await balance(a, coin.assetId), 450n);
		for (const item of burned.proofs ?? [])
			assert.equal(
				(
					await tapd<{ valid: boolean }>('/v1/taproot-assets/proofs/verify', {
						raw_proof_file: item.file
					})
				).valid,
				true
			);
		console.log('5. Burn and tapd proof verification passed.');

		// 6. Import a proof into a fresh wallet instance of the same seed.
		const held = (await a.freighter.listAssets()).find(
			(item) =>
				item.assetId === coin.assetId &&
				!item.spent &&
				!item.watchOnly &&
				BigInt(item.amount) > 0n
		)!;
		const exported = await a.freighter.exportProof(
			Buffer.from(held.assetId, 'hex'),
			Buffer.from(held.scriptKey, 'hex'),
			held.anchorOutPoint
		);
		const recoveredWallet = await makeWallet(
			'example-recovered',
			mnemonicA,
			false,
			EAddressType.p2pkh
		);
		wallets.push(recoveredWallet);
		const recovered = connectAdapter(recoveredWallet, undefined, a.keyIndexes);
		const descriptor = (key: tapgarden.KeyRecord): tapgarden.KeyDescriptor => ({
			pubKey: Buffer.from(key.pubKey, 'hex'),
			locator: { family: key.family, index: key.index }
		});
		await recovered.freighter.importProof(exported, {
			scriptKey: descriptor(held.scriptKeyDescriptor!),
			anchorKey: descriptor(held.anchorKeyDescriptor!)
		});
		assert.equal(await balance(recovered, coin.assetId), 450n);
		console.log('6. Proof export and fresh-wallet import passed.');

		// 7. A separate process broadcasts B's mint, then B's send, and exits
		// before either confirms. Stores reopened from the SQLite file it
		// wrote complete the same transactions here.
		unwrap(await wallets[1].refreshWallet({}));
		durableB.close();
		const pendingMint = await broadcastInChild('mint', fileB, mnemonicB);
		durableB = openDurable(fileB);
		b = connectAdapter(wallets[1], durableB.stores, durableB.keyIndexes);
		await mine();
		for (const o of await b.minter.resume()) if (o.error) throw o.error;
		const restartBatch = (await b.stores.batches.getBatch(pendingMint.id))!;
		assert.equal(restartBatch.state, tapgarden.BatchState.Finalized);
		assert.equal(restartBatch.genesis!.signedTx, pendingMint.signedTx);
		const restart = (await b.minter.listAssets()).find(
			(item) => item.name === 'Restart asset'
		)!;
		const restartAddress = await a.freighter.createAddress({
			genesis: asset.decodeAsset(Buffer.from(restart.asset, 'hex')).genesis,
			amount: 10n,
			version: 1,
			proofCourierAddr: COURIER_URI
		});
		unwrap(await wallets[1].refreshWallet({}));
		durableB.close();
		const pendingSend = await broadcastInChild(
			'send',
			fileB,
			mnemonicB,
			tapAddress.encodeAddress(restartAddress)
		);
		durableB = openDurable(fileB);
		b = connectAdapter(wallets[1], durableB.stores, durableB.keyIndexes);
		await mine();
		for (const o of await b.freighter.resume()) if (o.error) throw o.error;
		assert.equal(
			(await b.freighter.getParcel(pendingSend.id)).signedTx,
			pendingSend.signedTx
		);
		a = connectAdapter(wallets[0], a.stores, a.keyIndexes);
		await a.freighter.receive(restartAddress);
		assert.equal(await balance(a, restart.assetId), 10n);
		console.log('7. Mint and send restart after broadcast passed.');

		// 8. Reorg after a transfer: the block holding it is invalidated, the
		// same transaction confirms in a replacement block, and the repair
		// pass moves the stored and delivered proofs to it.
		const restartGenesis = asset.decodeAsset(
			Buffer.from(restart.asset, 'hex')
		).genesis;
		unwrap(await wallets[0].refreshWallet({}));
		const reorgAddress = await b.freighter.createAddress({
			genesis: restartGenesis,
			amount: 5n,
			version: 1,
			proofCourierAddr: COURIER_URI
		});
		const reorged = await confirmSend(
			a,
			await a.freighter.send({ addresses: [reorgAddress], feeRate: 1 })
		);
		await bitcoin(
			'invalidateblock',
			[await bitcoin<string>('getbestblockhash')],
			''
		);
		// Two blocks, so the new tip is above the orphaned one. mine() waits
		// for Electrum by height only, which the orphaned tip would satisfy.
		await mine(2);
		const repairs = await a.freighter.repairProofs();
		for (const r of repairs) if (r.error) throw r.error;
		assert.ok(repairs.some((r) => r.id === reorged.id && r.parcel));
		assert.notEqual(
			(await a.freighter.getParcel(reorged.id)).block!.header,
			reorged.block!.header
		);
		await b.freighter.receive(reorgAddress);
		assert.equal(await balance(b, restart.assetId), 5n);
		unwrap(await wallets[0].refreshWallet({}));
		const after = await a.freighter.send({
			addresses: [
				await b.freighter.createAddress({
					genesis: restartGenesis,
					amount: 1n,
					version: 1,
					proofCourierAddr: COURIER_URI
				})
			],
			feeRate: 1
		});
		await confirmSend(a, after);
		console.log('8. Reorg after a transfer repaired and spent passed.');

		// 9. Back up B, wipe its stores, restore into a fresh wallet of the
		// same seed, and spend from the restored copy.
		unwrap(await wallets[1].refreshWallet({}));
		const blob = await b.exportBackup();
		const before = await b.freighter.listBalances();
		const restoredWallet = await makeWallet(
			'example-restored',
			mnemonicB,
			false,
			EAddressType.p2sh
		);
		wallets.push(restoredWallet);
		const restoredIndexes = new store.MemoryKeyIndexStore();
		const restored = connectAdapter(
			restoredWallet,
			tapfreighter.memoryFreighterStores(),
			restoredIndexes
		);
		await restored.importBackup(blob);
		assert.deepEqual(await restored.freighter.listBalances(), before);
		await confirmSend(
			restored,
			await restored.freighter.send({
				addresses: [
					await a.freighter.createAddress({
						genesis: restartGenesis,
						amount: 1n,
						version: 1,
						proofCourierAddr: COURIER_URI
					})
				],
				feeRate: 1
			})
		);
		console.log('9. Backup export, wipe, import and spend passed.');

		// 10. From the seed alone: the grouped asset B minted in step 2 was
		// published to the universe at issuance, and is found again.
		const seedOnly = connectAdapter(
			restoredWallet,
			tapfreighter.memoryFreighterStores(),
			new store.MemoryKeyIndexStore()
		);
		const found = await seedOnly.recoverFromUniverse(
			seedOnly.courier(COURIER_URI)
		);
		assert.ok(
			found.assets.some(
				(item) => item.assetId === grouped.assetId && !item.spent
			)
		);
		assert.equal(await balance(seedOnly, grouped.assetId), 500n);
		console.log('10. Seed-only recovery from the universe passed.');
		assert.ok((await bitcoin<number>('getblockcount')) > 101);
	} finally {
		for (const wallet of wallets) await wallet.stop();
		durableB.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
};

if (require.main === module) {
	(process.argv.includes('--bootstrap')
		? bootstrap()
		: process.argv.includes('--configure-universe')
		? configureTapd()
		: runExamples()
	)
		.then(() => process.exit(0))
		.catch((error) => {
			console.error(error);
			process.exit(1);
		});
}
