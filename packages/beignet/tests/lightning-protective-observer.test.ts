import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { checkFixtureObservation } from '../../../examples/lightning-protective-observer';

describe('confirmed protective fixture observation', () => {
	const id = Buffer.alloc(32, 12);
	const tx = (previous: Buffer): Transaction => {
		const t = new Transaction();
		t.version = 2;
		t.addInput(previous, 0);
		t.addOutput(Buffer.from('51', 'hex'), 1000);
		t.setWitness(0, [Buffer.alloc(64, 1)]);
		return t;
	};
	const opening = tx(Buffer.alloc(32, 2));
	const candidate = tx(opening.getHash());
	for (const [label, funding] of [
		['opening', opening],
		['successor', candidate]
	] as const) {
		it(
			'pins both identities, the witnessed exposure and confirmed height for the ' +
				label +
				' funding',
			() => {
				const exposure = tx(funding.getHash());
				const expected = {
					channelId: id.toString('hex'),
					funding,
					protectedTx: exposure,
					protectedHeight: 17
				};
				const point = { txid: funding.getId(), outputIndex: 0 };
				const observed = Transaction.fromBuffer(exposure.toBuffer());
				checkFixtureObservation(expected, id, observed, 17, point);
				const changed = Transaction.fromBuffer(observed.toBuffer());
				changed.setWitness(0, [Buffer.alloc(64, 22)]);
				assert.equal(changed.getId(), observed.getId());
				assert.throws(() =>
					checkFixtureObservation(expected, id, changed, 17, point)
				);
				assert.throws(() =>
					checkFixtureObservation(
						expected,
						Buffer.alloc(32, 13),
						observed,
						17,
						point
					)
				);
				assert.throws(() =>
					checkFixtureObservation(expected, id, observed, 0, point)
				);
				assert.throws(() =>
					checkFixtureObservation(expected, id, observed, 17, {
						...point,
						outputIndex: 1
					})
				);
				const other = label === 'opening' ? candidate : opening;
				assert.throws(() =>
					checkFixtureObservation(expected, id, observed, 17, {
						txid: other.getId(),
						outputIndex: 0
					})
				);
				assert.throws(() =>
					checkFixtureObservation(
						{ ...expected, funding: other },
						id,
						observed,
						17,
						{ txid: other.getId(), outputIndex: 0 }
					)
				);
			}
		);
	}
});
