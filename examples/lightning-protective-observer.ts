// Drives one already-confirmed synthetic beneficiary output through the deployed watcher.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { chain } from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { createBeignetAdapter, unwrap } from '@ts-tap/beignet';
import { restoreAssetLightningBackup } from '@ts-tap/beignet/lightning';
import {
	asset,
	courier,
	encoding,
	lightning,
	proof,
	tapchannelmsg,
	tapfreighter,
	tapgarden
} from 'ts-tap';
import { DualFundingWallet } from '../packages/beignet/src/lightning-dual-funding';
import { encodeFundingEvidence } from '../packages/beignet/src/lightning-dual-funding-data';
import type { AssetPayoutScope } from '../packages/beignet/src/lightning-engine';
import { bitcoin, makeWallet, mine, waitForElectrum } from './helpers';

interface FixtureOutput {
	branch: 'parent' | 'candidate';
	opening: Transaction;
	funding: Transaction;
	fundingProof: proof.File;
	protectedTx: Transaction;
	protectedProof: proof.File;
	protectedHeight: number;
	ownerKey: Buffer;
	scope: AssetPayoutScope;
	signAsset(digest: Buffer): Buffer;
	signBitcoin(tx: Transaction): Buffer[];
}

const forbidden = (): never => {
	throw Error('Unexpected fixture operation');
};
const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
const suffix = (tx: Transaction, n = 0): string => tx.getId() + ':' + n;
const txidOf = (p: proof.Proof): string => display(proof.txid(p.anchorTx));

/** Accept only the exact confirmed synthetic exposure pinned before the watcher started. */
export function checkFixtureObservation(
	expected: {
		channelId: string;
		funding: Transaction;
		protectedTx: Transaction;
		protectedHeight: number;
	},
	watched: Buffer,
	observed: Transaction,
	height: number,
	spent?: { txid: string; outputIndex: number }
): void {
	assert(expected.protectedHeight > 0);
	assert.equal(watched.toString('hex'), expected.channelId);
	assert.deepEqual(spent, { txid: expected.funding.getId(), outputIndex: 0 });
	assert.equal(observed.ins.length, 1);
	assert.deepEqual(observed.ins[0].hash, expected.funding.getHash());
	assert.equal(observed.ins[0].index, 0);
	assert(observed.hasWitnesses());
	assert.equal(observed.toHex(), expected.protectedTx.toHex());
	assert.equal(height, expected.protectedHeight);
}

async function minedTransaction(tx: Transaction): Promise<number> {
	const raw = await bitcoin<{
		hex: string;
		blockhash: string;
		confirmations: number;
	}>('getrawtransaction', [tx.getId(), true], '');
	assert.equal(raw.hex, tx.toHex());
	assert(raw.confirmations > 0);
	const block = await bitcoin<{ height: number; confirmations: number }>(
		'getblockheader',
		[raw.blockhash],
		''
	);
	assert(block.confirmations > 0);
	assert.equal(
		await bitcoin('getblockhash', [block.height], ''),
		raw.blockhash
	);
	return block.height;
}

async function credited(
	adapter: ReturnType<typeof createBeignetAdapter>,
	assetId: Buffer,
	tx: Transaction,
	units: bigint
): Promise<{ file: proof.File; index: number }> {
	const matches = (await adapter.freighter.listAssets()).filter(
		(a) =>
			a.assetId === assetId.toString('hex') &&
			a.anchorOutPoint.startsWith(tx.getId() + ':') &&
			!a.watchOnly &&
			!a.spent &&
			!a.spentExternally &&
			BigInt(a.amount) === units
	);
	assert.equal(matches.length, 1);
	const row = matches[0];
	const file = proof.decodeFile(
		await adapter.freighter.exportProof(
			assetId,
			Buffer.from(row.scriptKey, 'hex'),
			row.anchorOutPoint
		)
	);
	const verified = await proof.verifyFile(
		file,
		adapter.freighter.verifierContext()
	);
	assert.equal(verified.asset.amount, units);
	assert.equal(display(verified.outPoint.hash), tx.getId());
	assert.equal(suffix(tx, verified.outPoint.index), row.anchorOutPoint);
	return { file, index: verified.outPoint.index };
}

/** This fixture authorizes one known confirmed exposure. It has no Lightning channel or signing journal. */
export async function observeProtectivePayout(
	f: FixtureOutput
): Promise<Record<string, string | number>> {
	const parent = f.protectedTx;
	assert.equal(f.scope.fundingTxid, f.funding.getId());
	assert.equal(f.scope.fundingOutputIndex, 0);
	assert.equal(parent.ins.length, 1);
	assert.deepEqual(parent.ins[0].hash, f.funding.getHash());
	assert.equal(parent.ins[0].index, 0);
	assert.equal(await minedTransaction(parent), f.protectedHeight);
	await minedTransaction(f.opening);
	await minedTransaction(f.funding);
	if (f.branch === 'candidate') {
		assert.equal(f.funding.ins.length, 1);
		assert.deepEqual(f.funding.ins[0].hash, f.opening.getHash());
		assert.equal(f.funding.ins[0].index, 0);
	} else assert.equal(f.funding.toHex(), f.opening.toHex());

	const id = f.scope.channelId;
	const last = proof.fileLastProof(f.protectedProof);
	const assetId = asset.assetId(last.asset),
		assetHex = assetId.toString('hex'),
		units = last.asset.amount;
	assert.equal(txidOf(last), parent.getId());
	assert.equal(last.inclusionProof.outputIndex, 0);
	assert.equal(txidOf(proof.fileLastProof(f.fundingProof)), f.funding.getId());
	const events = new EventEmitter();
	const wallet = await makeWallet('ProtectiveBeneficiary' + f.branch);
	const delivery = new courier.MemoryCourier();
	const opts = {
		courier: (): courier.MemoryCourier => delivery,
		pollIntervalMs: 500,
		timeoutMs: 90000
	};
	const adapter = createBeignetAdapter(wallet, opts);
	const store = new lightning.MemoryLightningStore();
	const key = tapgarden.keyRecord(await adapter.keys.deriveNextKey(212));
	restoreAssetLightningBackup(store, {
		version: 1,
		rows: [
			{
				key: 'tap/recovery/v1/dual-opening/' + id,
				value: JSON.stringify({
					version: 1,
					channelId: id,
					openingOutpoint: suffix(f.opening),
					payout: key,
					walletGeneration: 5,
					peerPayoutKey: '02' + f.ownerKey.subarray(1).toString('hex')
				})
			}
		]
	});
	let failure: unknown;
	const onError = (err: unknown): void => {
		failure ??= err;
	};
	const provider = new DualFundingWallet(
		adapter,
		store,
		{ contribution: forbidden, selectContribution: forbidden },
		{ fetchProvenance: forbidden, onError }
	);
	const outputProof = tapchannelmsg.encodeCommitment({
		localAssets: [{ assetId, amount: units, proof: last }],
		remoteAssets: [],
		stxo: true,
		spender: true,
		outgoingHtlcAssets: new Map(),
		incomingHtlcAssets: new Map(),
		auxLeaves: { outgoingHtlcLeaves: new Map(), incomingHtlcLeaves: new Map() }
	});
	let observedHeight: number | undefined;
	let payout: Transaction | undefined, receipt: Buffer | undefined;
	let broadcastId: string | undefined,
		imported = false,
		settled = false;
	let virtualSignatures = 0,
		bitcoinSignatures = 0;
	const backend = new chain.ElectrumBackend(wallet.electrum);
	const submitPayout = backend.broadcastTransaction.bind(backend);
	backend.broadcastTransaction = async (hex: string): Promise<string> => {
		assert(payout && receipt);
		assert.equal(hex, payout.toHex());
		broadcastId = await submitPayout(hex);
		assert.equal(broadcastId, payout.getId());
		return broadcastId;
	};
	const manager: chain.IChainWatcherChannelManager & {
		observeAssetOpeningPayout(
			id: Buffer,
			parentId: string,
			complete: boolean
		): void;
	} = {
		on: events.on.bind(events),
		off: events.off.bind(events),
		listChannels: () => [],
		handleNewBlock(height) {
			assert(Number.isSafeInteger(height) && height > 0);
		},
		handleFundingConfirmed(watched) {
			assert.equal(watched.toString('hex'), id);
		},
		handleFundingSpendAbsent: () => false,
		handleOutputSpent: forbidden,
		handleOutputUnspent: forbidden,
		handleFundingSpent(
			watched,
			observed,
			height,
			_script,
			_rate,
			_rev,
			_pay,
			_net,
			spent
		) {
			checkFixtureObservation(
				{
					channelId: id,
					funding: f.funding,
					protectedTx: parent,
					protectedHeight: f.protectedHeight
				},
				watched,
				observed,
				height,
				spent
			);
			observedHeight = height;
		},
		observeAssetOpeningPayout(watched, parentId, complete) {
			assert.equal(watched.toString('hex'), id);
			assert.equal(parentId, parent.getId());
			if (complete) {
				assert(imported);
				settled = true;
			}
		}
	};
	const config = {
		backend,
		channelManager: manager,
		getSweepFeeRatePerVbyte: (): number => 1,
		finalOutputClaims(
			watched: Buffer,
			observed: Transaction,
			_destination: Buffer,
			feeRate: number
		): {
			outputIndex: number;
			relativeDelay: number;
			absoluteHeight: number;
			tx: null;
			confirmedOnly: true;
			assetBalanceOutput: true;
			recover(): Promise<Transaction>;
			confirmAssetPayout(spend: Transaction): Promise<boolean>;
		}[] {
			assert.equal(watched.toString('hex'), id);
			assert.equal(observed.toHex(), parent.toHex());
			assert.equal(observedHeight, f.protectedHeight);
			return [
				{
					outputIndex: 0,
					relativeDelay: 0,
					absoluteHeight: 0,
					tx: null,
					confirmedOnly: true,
					assetBalanceOutput: true,
					async recover(): Promise<Transaction> {
						const tx = await provider.recoverOutput({
							candidate: {
								channelId: id,
								fundingTxHex: f.opening.toHex(),
								fundingOutputIndex: 0,
								minimumDepth: 1,
								isInitiator: false,
								inputs: []
							},
							walletGeneration: 5,
							virtualPayout: f.scope,
							holder: 'remote',
							outputIndex: 0,
							delay: 0,
							feeRate,
							parent: observed,
							exitProofs: outputProof,
							fundingProofs: encodeFundingEvidence(id, [f.fundingProof]),
							splice: {
								finalDigest: encoding
									.sha256(f.funding.toBuffer())
									.toString('hex'),
								stateNumber: f.scope.stateNumber,
								generation: f.branch,
								fundingTxid: f.funding.getId(),
								fundingOutputIndex: 0
							},
							revocation: {
								signVirtual(issuance, digest) {
									assert.equal(issuance, assetHex);
									assert.equal(digest.length, 32);
									virtualSignatures++;
									return f.signAsset(digest);
								}
							},
							signSweep(unsigned, prevs) {
								assert.deepEqual(
									prevs.map((p) => p.toHex()),
									[observed.toHex()]
								);
								assert.equal(unsigned.ins.length, 1);
								assert.equal(unsigned.outs.length, 1);
								assert.deepEqual(unsigned.ins[0].hash, observed.getHash());
								assert.equal(unsigned.ins[0].index, 0);
								assert.equal(unsigned.ins[0].sequence, 0);
								bitcoinSignatures++;
								return f.signBitcoin(unsigned);
							}
						});
						assert(tx);
						if (payout) assert.equal(tx.toHex(), payout.toHex());
						payout = tx;
						receipt = provider.outputRecoveryReceipt(
							id,
							observed.getId(),
							0,
							tx
						);
						assert(receipt?.length);
						return tx;
					},
					async confirmAssetPayout(spend: Transaction): Promise<boolean> {
						assert(payout && receipt);
						assert.equal(spend.toHex(), payout.toHex());
						await provider.restoreOutputReceipt(
							id,
							observed.getId(),
							0,
							spend,
							receipt
						);
						imported = true;
						return true;
					}
				}
			];
		}
	};
	const watcher = new chain.ChainWatcher(config) as chain.ChainWatcher & {
		watchFinalFundingOutput(
			id: Buffer,
			txid: string,
			vout: number,
			depth: number,
			script: Buffer,
			value: number
		): Promise<void>;
	};
	assert.equal(
		typeof watcher.watchFinalFundingOutput,
		'function',
		'Requires the signed recovery watcher'
	);
	watcher.on('error', onError);
	const wait = async (label: string, test: () => boolean): Promise<void> => {
		const deadline = Date.now() + 90000;
		while (!test()) {
			if (failure) throw failure;
			assert(Date.now() < deadline, 'Timed out waiting for ' + label);
			await sleep(500);
		}
		if (failure) throw failure;
	};
	try {
		await waitForElectrum();
		await watcher.start();
		await watcher.watchFinalFundingOutput(
			Buffer.from(id, 'hex'),
			f.funding.getId(),
			0,
			1,
			f.funding.outs[0].script,
			f.funding.outs[0].value
		);
		await wait('beneficiary broadcast', () => !!broadcastId);
		const recovered = payout!;
		assert(recovered && receipt && broadcastId === recovered.getId());
		await mine();
		await wait('confirmed proof import', () => settled);
		watcher.stop();
		const proofOfPayout = await credited(adapter, assetId, recovered, units);
		assert.equal(proofOfPayout.index, 0);
		assert.equal(virtualSignatures, 1);
		assert.equal(bitcoinSignatures, 1);
		// Transfer from the recovered wallet to a second wallet through its normal send API.
		const recipient = await makeWallet(
			'ProtectiveRecipient' + f.branch,
			undefined,
			false
		);
		try {
			const to = createBeignetAdapter(recipient, opts);
			unwrap(await wallet.refreshWallet({}));
			const address = await to.freighter.createAddress({
				genesis: last.asset.genesis,
				amount: units,
				version: 1,
				proofCourierAddr: 'universerpc://fixture.invalid:10029'
			});
			const parcel = await adapter.freighter.send({
				addresses: [address],
				feeRate: 1
			});
			assert(parcel.signedTx);
			const later = Transaction.fromHex(parcel.signedTx);
			assert.equal(
				later.ins.filter(
					(i) => i.hash.equals(recovered.getHash()) && i.index === 0
				).length,
				1
			);
			await mine();
			assert.equal(
				(await adapter.freighter.advance(parcel.id)).state,
				tapfreighter.SendState.Complete
			);
			await to.freighter.receive(address);
			const end = await credited(to, assetId, later, units);
			const chainIds = end.file.proofs.map((p) =>
				txidOf(proof.decodeProof(p.proofBytes))
			);
			assert.deepEqual(chainIds, [
				f.opening.getId(),
				...(f.branch === 'candidate' ? [f.funding.getId()] : []),
				parent.getId(),
				recovered.getId(),
				later.getId()
			]);
			assert.deepEqual(end.file.proofs.slice(0, -1), proofOfPayout.file.proofs);
			for (const tx of [f.funding, parent, recovered])
				assert.equal(await bitcoin('gettxout', [tx.getId(), 0], ''), null);
			const laterHeight = await minedTransaction(later);
			const live = await bitcoin<{ confirmations: number }>(
				'gettxout',
				[later.getId(), end.index],
				''
			);
			assert(live.confirmations > 0);
			return {
				watcherFunding: suffix(f.funding),
				watcherObserved: suffix(parent),
				watcherObservedHeight: observedHeight!,
				virtualSignatures,
				bitcoinSignatures,
				receiptSha256: encoding.sha256(receipt).toString('hex'),
				watcherBroadcast: broadcastId,
				importedPayout: suffix(recovered),
				beneficiaryPayout: suffix(recovered),
				payoutHeight: await minedTransaction(recovered),
				payoutSats: recovered.outs[0].value,
				laterSpend: suffix(later, end.index),
				laterHeight,
				verifiedProofEntries: chainIds.length,
				proofFileSha256: encoding
					.sha256(proof.encodeFile(end.file))
					.toString('hex')
			};
		} finally {
			await recipient.stop();
		}
	} finally {
		watcher.stop();
		backend.stopReconnectMonitor();
		provider.close();
		await wallet.stop();
	}
}
