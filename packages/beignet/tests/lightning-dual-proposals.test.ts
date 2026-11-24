import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import * as ecc from '@bitcoinerlab/secp256k1';
import type { IAssetOpenContext } from '../src/lightning-engine';
import {
	checkedPair,
	payoutValue,
	pack,
	type LocalPlan,
	type Proposal
} from '../src/lightning-dual-funding-data';

const xonly = (index: number): string =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, index), true)!)
		.subarray(1)
		.toString('hex');
const opening = {
	attempt: Buffer.alloc(32, 12),
	channelId: Buffer.alloc(32, 11),
	peer: 'peer',
	isInitiator: true
} as IAssetOpenContext;
const make = (i: number): Proposal => ({
	version: 1,
	attempt: opening.attempt.toString('hex'),
	owner: i === 0 ? 'initiator' : 'acceptor',
	jointKey: xonly(1 + i),
	payoutKey: '02' + xonly(3 + i),
	assets: [{ id: 'ab'.repeat(32), units: '410' }],
	inputs: [],
	outputs: []
});
const first = make(0),
	second = make(1);
const local = {
	proposal: first,
	owner: 'initiator',
	peer: 'peer',
	channelId: opening.channelId.toString('hex')
} as LocalPlan;
describe('private asset opening proposals', () => {
	it('loads actual payout and anchor builders through the public SDK for a dual-capable engine', function () {
		const contract = (
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (!contract?.surfaces.includes('dualFunding:v1')) return this.skip();
		const port = native.script as unknown as Record<string, unknown>;
		for (const method of [
			'buildTaprootToLocalOutput',
			'buildTaprootToRemoteOutput',
			'buildTaprootAnchorOutput'
		])
			expect(port[method], method).to.be.a('function');
	});
	it('requires enough carrier satoshis for a full authenticated spend plus a spendable wallet output', () => {
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(Buffer.alloc(32), 0, 144);
		tx.addOutput(Buffer.alloc(34), 330);
		tx.setWitness(0, [Buffer.alloc(64), Buffer.alloc(42), Buffer.alloc(97)]);
		const fee = tx.virtualSize() * 4;
		expect(payoutValue(330 + fee, 4)).equal(330);
		expect(payoutValue(329 + fee, 4)).equal(null);
		expect(payoutValue(329, 1)).equal(null);
	});
	it('requires a distinct canonical payout key and positive asset contribution from each wallet', () => {
		expect(
			checkedPair(opening, [pack(first), pack(second)], local)[1]
		).to.deep.equal(second);
		for (const alternate of [
			{ ...second, payoutKey: first.payoutKey },
			{ ...second, payoutKey: '03' + second.payoutKey.slice(2) },
			{ ...second, payoutKey: '02' + 'ff'.repeat(32) },
			{ ...second, assets: [] }
		]) {
			expect(() =>
				checkedPair(opening, [pack(first), pack(alternate)], local)
			).to.throw();
		}
	});
});
