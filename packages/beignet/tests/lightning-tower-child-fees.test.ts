import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { keys, lightning, tapchannelmsg } from 'ts-tap';
import {
	AssetTowerSponsor,
	type NativeAssetTowerFeeSponsorship
} from '../src/lightning-tower-sponsor';
import { BeignetLightningStore } from '../src/lightning-store';
import { prepareNativeAssetChildRemedy } from '../src/lightning-recovery';
import { childCustodyFixture } from './native-child-custody-fixture';
import { hash, publicKey, keySet } from './native-channel-fixture';

const coin = (
	label: string,
	amount = 1000
): native.channel.ISpliceWalletInput => {
	const secret = hash(label),
		pubkey = publicKey(secret);
	const previous = new bitcoin.Transaction();
	previous.addInput(hash('coin:' + label), 0);
	previous.addOutput(bitcoin.payments.p2wpkh({ pubkey }).output!, amount);
	return {
		prevTx: previous.toBuffer(),
		prevOutputIndex: 0,
		value: BigInt(amount),
		sequence: 0xfffffffd,
		confirmed: true,
		signWitness: (tx, index) => [
			bitcoin.script.signature.encode(
				Buffer.from(
					keys.ecc.sign(
						tx.hashForWitnessV0(
							index,
							bitcoin.payments.p2pkh({ pubkey }).output!,
							amount,
							bitcoin.Transaction.SIGHASH_ALL
						),
						secret
					)
				),
				bitcoin.Transaction.SIGHASH_ALL
			),
			pubkey
		]
	};
};
const childVariant = (
	fixture: Awaited<ReturnType<typeof childCustodyFixture>>,
	label: string
) => {
	const parent = bitcoin.Transaction.fromBuffer(fixture.child.toBuffer()),
		fee = coin(label);
	const feeTx = bitcoin.Transaction.fromBuffer(fee.prevTx);
	parent.addInput(feeTx.getHash(), 0, 0xfffffffd);
	parent.ins.reverse();
	parent.setWitness(0, fee.signWitness(parent, 0, fee.value));
	const ancestry = {
		commitmentTransaction: fixture.parent,
		authority: fixture.authority,
		prevoutScripts: [
			feeTx.outs[0].script,
			fixture.parent.outs[fixture.authority.sourceOutputIndex].script
		],
		prevoutValues: [1000, fixture.child.outs[0].value]
	};
	const sweep = native.watchtower.buildAuxiliaryChildRemedy(
		fixture.parent,
		fixture.authority,
		parent,
		ancestry.prevoutScripts,
		prepareNativeAssetChildRemedy,
		ancestry.prevoutValues
	);
	return { parent, ancestry, sweep };
};

describe('Revoked child tower fee families', () => {
	it('recovers a canonical winner beyond 32 variants while retaining fee exposure and equivalent witness evidence', async function () {
		this.timeout(120000);
		const fixture = await childCustodyFixture(true),
			store = new lightning.MemoryLightningStore();
		const input = coin('bounded rolling family fee'),
			other = coin('forbidden extra rolling fee');
		let interrupted = true,
			extra = false,
			signed = 0;
		const released: string[] = [],
			pledged: string[] = [];
		const policy: NativeAssetTowerFeeSponsorship = {
			feeRatePerVbyte: 1,
			maxFeeSatoshis: 1000n,
			maxTotalFeeSatoshis: 1000n,
			fundingProvider: {
				supportsFixedOutputFees: () => true,
				retireFixedOutputFeeAction: async () => undefined,
				pledgeTransactionInputs: async (raw) => {
					pledged.push(raw);
				},
				restoreFeeBumpInputs: async () => [input],
				releaseInputPledges: async (points) => {
					released.push(...points.map((point) => point.txid));
				},
				selectFeeBumpInputs: async (_amount, _rate, options) => {
					if (signed)
						expect(options!.replacementInputs).deep.equal([
							{
								txid: bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
								vout: 0,
								sequence: input.sequence
							}
						]);
					const chosen = extra ? other : input;
					return {
						inputs: [
							{
								...chosen,
								signWitness: (...args) => {
									signed++;
									if (interrupted) {
										interrupted = false;
										throw new Error('interrupted signing');
									}
									return chosen.signWitness(...args);
								}
							}
						],
						changeScript: bitcoin.Transaction.fromBuffer(chosen.prevTx).outs[0]
							.script,
						maxFeeSatoshis: 1000n
					};
				}
			}
		};
		let sponsor = new AssetTowerSponsor(policy, store, 'rolling/', () => false);
		const variants = Array.from({ length: 36 }, (_, index) =>
			childVariant(fixture, 'rolling child ' + index)
		);
		const signedBytes = new Map<string, Buffer>();
		for (let index = 0; index < 32; index++) {
			const value = variants[index];
			try {
				const result = await sponsor.prepare(
					value.parent,
					value.sweep,
					async () => true,
					value.ancestry
				);
				signedBytes.set(value.parent.getId(), result!);
			} catch (error) {
				if (index !== 0) throw error;
				expect(String(error)).include('interrupted signing');
			}
		}
		const canonical = {
			height: 5,
			blockHash: hash('canonical rolling').toString('hex'),
			isCurrent: async () => true
		};
		const winner = variants[32];
		const funded = await sponsor.prepare(
			winner.parent,
			winner.sweep,
			async () => true,
			{ ...winner.ancestry, confirmation: canonical }
		);
		expect(funded).instanceOf(Buffer);
		signedBytes.set(winner.parent.getId(), funded!);
		for (const value of variants.slice(33))
			await sponsor.prepare(
				value.parent,
				value.sweep,
				async () => true,
				value.ancestry
			);
		const recordKeys = () =>
			store.transaction((tx) => tx.keys('rolling/child/'));
		expect(recordKeys()).length(32);
		expect(
			recordKeys().some((key) => key.includes(winner.parent.getId()))
		).equal(true);
		const action = () =>
			store.transaction((tx) =>
				JSON.parse(tx.get(tx.keys('rolling/action/child/')[0])!)
			);
		expect(action().child.parents).length(32);
		expect(action().child.feeInputs).length(1);
		expect(
			action().child.parents.filter(
				(entry: { confirmation?: unknown }) => entry.confirmation
			)
		).length(1);
		expect(
			store.transaction((tx) => tx.keys('rolling/funding/')).length
		).at.most(34);
		const changed = bitcoin.Transaction.fromBuffer(winner.parent.toBuffer());
		const owner = native.keys.derivePrivateKey(
			keySet(1)[4],
			Buffer.from(fixture.authority.perCommitmentPoint, 'hex'),
			publicKey(keySet(1)[4])
		);
		changed.ins[1].witness[1] = Buffer.concat([
			Buffer.from(
				keys.ecc.signSchnorr(
					changed.hashForWitnessV1(
						1,
						winner.ancestry.prevoutScripts,
						winner.ancestry.prevoutValues,
						0x81,
						native.script.tapleafHash(
							Buffer.from(fixture.authority.htlcLeafScript, 'hex')
						)
					),
					owner,
					hash('different valid child witness')
				)
			),
			Buffer.from([0x81])
		]);
		expect(changed.getId()).equal(winner.parent.getId());
		expect(changed.toHex()).not.equal(winner.parent.toHex());
		const changedSweep = native.watchtower.buildAuxiliaryChildRemedy(
			fixture.parent,
			fixture.authority,
			changed,
			winner.ancestry.prevoutScripts,
			prepareNativeAssetChildRemedy,
			winner.ancestry.prevoutValues
		);
		const signaturesBeforeReplay = signed;
		expect(
			(await sponsor.prepare(
				changed,
				changedSweep,
				async () => true,
				winner.ancestry
			))!.equals(funded!)
		).equal(true);
		expect(signed).equal(signaturesBeforeReplay);
		const changedAssetWitness = tapchannelmsg.decodeContractResolution(
			Buffer.from(changedSweep.auxiliaryData!, 'hex')
		);
		changedAssetWitness.secondLevelSweepPackets![0].outputs[0].asset!.prevWitnesses[0].txWitness[0][0] ^= 1;
		let changedWitnessFailure: unknown;
		try {
			await sponsor.prepare(
				changed,
				{
					...changedSweep,
					auxiliaryData: tapchannelmsg
						.encodeContractResolution(changedAssetWitness)
						.toString('hex')
				},
				async () => true,
				winner.ancestry
			);
		} catch (error) {
			changedWitnessFailure = error;
		}
		expect(String(changedWitnessFailure)).include(
			'Conflicting sponsored tower remedy'
		);
		expect(signed).equal(signaturesBeforeReplay);
		expect(
			action().child.parents.find(
				(entry: { transaction: string }) =>
					bitcoin.Transaction.fromHex(entry.transaction).getId() ===
					changed.getId()
			).transaction
		).equal(changed.toHex());
		sponsor = new AssetTowerSponsor(policy, store, 'rolling/', () => false);
		await sponsor.renew();
		expect(
			pledged.some((raw) =>
				bitcoin.Transaction.fromHex(raw).ins.some((entry) =>
					entry.hash.equals(
						bitcoin.Transaction.fromBuffer(input.prevTx).getHash()
					)
				)
			)
		).equal(true);
		const evicted = variants.find(
			(value) =>
				signedBytes.has(value.parent.getId()) &&
				!recordKeys().some((key) => key.includes(value.parent.getId()))
		)!;
		expect(evicted).not.equal(undefined);
		const reconstructed = await sponsor.prepare(
			evicted.parent,
			evicted.sweep,
			async () => true,
			{ ...evicted.ancestry, confirmation: { ...canonical, height: 6 } }
		);
		expect(
			reconstructed!.equals(signedBytes.get(evicted.parent.getId())!)
		).equal(true);
		extra = true;
		const rejected = childVariant(fixture, 'exposure cannot be erased');
		let failure: unknown;
		try {
			await sponsor.prepare(
				rejected.parent,
				rejected.sweep,
				async () => true,
				rejected.ancestry
			);
		} catch (error) {
			failure = error;
		}
		expect(String(failure)).include('shared fee budget');
		expect(released).deep.equal([
			bitcoin.Transaction.fromBuffer(other.prevTx).getId()
		]);
	});

	it('shares a bounded fee action across reordered variants and retires only a final child spend through SQLite restart', async () => {
		const fixture = await childCustodyFixture(true),
			first = childVariant(fixture, 'first child fees'),
			second = childVariant(fixture, 'second child fees');
		const directory = fs.mkdtempSync(
				path.join(os.tmpdir(), 'child-fee-family-')
			),
			file = path.join(directory, 'tower.sqlite');
		let database = new native.storage.SqliteStorage(file);
		database.open();
		let backend = new BeignetLightningStore(database);
		const store: lightning.LightningStore = {
			transaction: (operation) => backend.transaction(operation)
		};
		const input = coin('shared tower fee'),
			actionIds: string[] = [],
			retirements: string[] = [];
		let cleanupFails = true,
			signatureCalls = 0;
		const policy: NativeAssetTowerFeeSponsorship = {
			feeRatePerVbyte: 1,
			maxFeeSatoshis: 1000n,
			maxTotalFeeSatoshis: 1000n,
			fundingProvider: {
				supportsFixedOutputFees: () => true,
				pledgeTransactionInputs: async () => undefined,
				selectFeeBumpInputs: async (_amount, _rate, opts) => {
					actionIds.push(opts!.feeActionId!);
					if (actionIds.length > 1)
						expect(opts!.replacementInputs).deep.equal([
							{
								txid: bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
								vout: 0,
								sequence: input.sequence
							}
						]);
					return {
						changeScript: bitcoin.Transaction.fromBuffer(input.prevTx).outs[0]
							.script,
						maxFeeSatoshis: 1000n,
						inputs: [
							{
								...input,
								signWitness: (...args) => {
									signatureCalls++;
									return input.signWitness(...args);
								}
							}
						]
					};
				},
				restoreFeeBumpInputs: async () => [input],
				retireFixedOutputFeeAction: async (id) => {
					retirements.push(id);
					if (cleanupFails) throw new Error('cleanup interrupted');
				}
			}
		};
		let sponsor = new AssetTowerSponsor(policy, store, 'fees/', () => false);
		try {
			const one = await sponsor.prepare(
				first.parent,
				first.sweep,
				async () => true,
				first.ancestry
			);
			const two = await sponsor.prepare(
				second.parent,
				second.sweep,
				async () => true,
				second.ancestry
			);
			expect(one).instanceOf(Buffer);
			expect(two).instanceOf(Buffer);
			expect(one!.equals(two!)).equal(false);
			expect(actionIds).length(2);
			expect(actionIds[0]).equal(actionIds[1]);
			expect(signatureCalls).equal(2);
			database.close();
			database = new native.storage.SqliteStorage(file);
			database.open();
			backend = new BeignetLightningStore(database);
			sponsor = new AssetTowerSponsor(policy, store, 'fees/', () => false);
			expect(
				(await sponsor.prepare(
					first.parent,
					first.sweep,
					async () => true,
					first.ancestry
				))!.equals(one!)
			).equal(true);
			expect(actionIds).length(2);
			expect(signatureCalls).equal(2);
			for (const movement of [fixture.parent, first.parent, second.parent]) {
				sponsor.noteConfirmedSpend(
					movement,
					1,
					hash('canonical').toString('hex')
				);
				await sponsor.retireFinalized(async () => true);
			}
			expect(retirements).length(0);
			const third = childVariant(fixture, 'already resolved child');
			await sponsor.observeChildParent(third.parent, third.ancestry);
			const terminal = bitcoin.Transaction.fromHex(third.sweep.transaction);
			sponsor.noteConfirmedSpend(
				terminal,
				3,
				hash('canonical').toString('hex')
			);
			await sponsor.retireFinalized(async () => false);
			expect(retirements).length(0);
			let failure: unknown;
			try {
				await sponsor.retireFinalized(async () => true);
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).include('cleanup interrupted');
			expect(retirements).deep.equal([actionIds[0]]);
			database.close();
			database = new native.storage.SqliteStorage(file);
			database.open();
			backend = new BeignetLightningStore(database);
			cleanupFails = false;
			sponsor = new AssetTowerSponsor(policy, store, 'fees/', () => false);
			await sponsor.retireFinalized(async () => true);
			expect(retirements).deep.equal([actionIds[0], actionIds[0]]);
			expect(
				await sponsor.prepare(
					second.parent,
					second.sweep,
					async () => true,
					second.ancestry
				)
			).equal(undefined);
			expect(actionIds).length(2);
		} finally {
			database.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});
	it('refuses a different fee coin that exceeds the shared cap before any replacement signature', async () => {
		const fixture = await childCustodyFixture(false),
			first = childVariant(fixture, 'cap child one'),
			second = childVariant(fixture, 'cap child two');
		let calls = 0,
			signed = 0;
		const selected = [coin('cap one'), coin('cap two')];
		const ids: string[] = [],
			released: string[] = [];
		const sponsor = new AssetTowerSponsor(
			{
				feeRatePerVbyte: 1,
				maxFeeSatoshis: 1000n,
				maxTotalFeeSatoshis: 1000n,
				fundingProvider: {
					supportsFixedOutputFees: () => true,
					selectFeeBumpInputs: async (_a, _r, opts) => {
						ids.push(opts!.feeActionId!);
						const input = selected[calls++];
						return {
							changeScript: bitcoin.Transaction.fromBuffer(input.prevTx).outs[0]
								.script,
							inputs: [
								{
									...input,
									signWitness: (...args) => {
										signed++;
										return input.signWitness(...args);
									}
								}
							],
							maxFeeSatoshis: 1000n
						};
					},
					restoreFeeBumpInputs: async () => [],
					pledgeTransactionInputs: async () => undefined,
					retireFixedOutputFeeAction: async () => undefined,
					releaseInputPledges: async (inputs) => {
						released.push(...inputs.map((input) => input.txid));
					}
				}
			},
			new lightning.MemoryLightningStore(),
			'cap/',
			() => false
		);
		await sponsor.prepare(
			first.parent,
			first.sweep,
			async () => true,
			first.ancestry
		);
		let error: unknown;
		try {
			await sponsor.prepare(
				second.parent,
				second.sweep,
				async () => true,
				second.ancestry
			);
		} catch (value) {
			error = value;
		}
		expect(String(error)).include('shared fee budget');
		expect(signed).equal(1);
		expect(ids[0]).equal(ids[1]);
		expect(released).deep.equal([
			bitcoin.Transaction.fromBuffer(selected[1].prevTx).getId()
		]);
	});
	it('retires abandoned families after a conflicting ancestor and preserves asynchronous finality races', async () => {
		const fixture = await childCustodyFixture(true),
			first = childVariant(fixture, 'orphaned child'),
			second = childVariant(fixture, 'reconfirmed child');
		for (const fundingConflict of [false, true]) {
			const retired: string[] = [],
				store = new lightning.MemoryLightningStore();
			const sponsor = new AssetTowerSponsor(
				{
					feeRatePerVbyte: 1,
					maxFeeSatoshis: 1000n,
					maxTotalFeeSatoshis: 1000n,
					fundingProvider: {
						supportsFixedOutputFees: () => true,
						pledgeTransactionInputs: async () => undefined,
						restoreFeeBumpInputs: async () => [],
						selectFeeBumpInputs: async () => {
							throw new Error('pending preparation');
						},
						retireFixedOutputFeeAction: async (id) => {
							retired.push(id);
						}
					}
				},
				store,
				'abandoned/',
				() => false
			);
			let pending: unknown;
			try {
				await sponsor.prepare(
					first.parent,
					first.sweep,
					async () => true,
					first.ancestry
				);
			} catch (error) {
				pending = error;
			}
			expect(String(pending)).include('pending preparation');
			sponsor.noteConfirmedSpend(
				first.parent,
				2,
				hash('intermediate').toString('hex')
			);
			await sponsor.retireFinalized(async () => true);
			expect(retired).length(0);
			const conflict = new bitcoin.Transaction();
			const source = fundingConflict
				? fixture.parent.ins[0]
				: {
						hash: fixture.parent.getHash(),
						index: fixture.authority.sourceOutputIndex
				  };
			conflict.addInput(source.hash, source.index);
			conflict.addOutput(Buffer.from([0x6a]), 1);
			sponsor.noteConfirmedSpend(conflict, 3, hash('ancestor').toString('hex'));
			let finish!: (value: boolean) => void;
			const gate = new Promise<boolean>((resolve) => {
				finish = resolve;
			});
			const retiring = sponsor.retireFinalized(async () => gate);
			await sponsor.observeChildParent(second.parent, second.ancestry);
			finish(true);
			await retiring;
			expect(retired).length(0);
			await sponsor.retireFinalized(async () => false);
			expect(retired).length(0);
			await sponsor.retireFinalized(async () => true);
			expect(retired).length(1);
			const rows = store.transaction((tx) =>
				tx
					.keys('abandoned/')
					.filter((key) => key.includes('/action/'))
					.map((key) => JSON.parse(tx.get(key)!))
			);
			expect(rows).length(1);
			expect(rows[0].complete).equal(true);
			expect(rows[0].child.budget).equal('1000');
		}
	});
});
