import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { tapscript } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { hex } from '../src/lightning-dual-funding-data';
import { openingScripts } from '../src/lightning-engine';
import type {
	UpdateHolder,
	UpdateHtlc
} from '../src/lightning-dual-update-types';
// An independently loaded engine package can have its own bitcoinjs constructor.
export const PeerTransaction = ((): typeof Transaction => {
	const load = createRequire(__filename);
	const path = load.resolve('bitcoinjs-lib/src/transaction');
	const original = load.cache[path];
	assert(original);
	delete load.cache[path];
	try {
		const peer = (load(path) as typeof import('bitcoinjs-lib')).Transaction;
		assert.notEqual(peer, Transaction);
		return peer;
	} finally {
		load.cache[path] = original;
	}
})();
export const bp = (i: number) => ({
	htlcBasepoint: pub(65 + i),
	paymentBasepoint: pub(43 + i),
	revocationBasepoint: pub(55 + i),
	delayedPaymentBasepoint: pub(57 + i)
});
export const base = (i: number) => ({
	htlcBasepoint: hex(pub(65 + i)),
	paymentBasepoint: hex(pub(43 + i)),
	revocationBasepoint: hex(pub(55 + i)),
	delayedPaymentBasepoint: hex(pub(57 + i))
});
export const point = (holder: number, n: number) => pub(70 + holder + 2 * n);
type HtlcPort = {
	buildTaprootOfferedHtlcOutput(
		...args: unknown[]
	): UpdateHolder['htlcOutputs'][number]['tree'];
	buildTaprootReceivedHtlcOutput(
		...args: unknown[]
	): UpdateHolder['htlcOutputs'][number]['tree'];
	buildTaprootSecondLevelOutput(...args: unknown[]): { output: Buffer };
};
/**
 * Device `me`'s view of holder `holder`'s commitment at `state` over
 * `tx`'s output `index` (the opening's 0 when left out; a conversion era's
 * candidate output, #2151 T5b3), with `logical`'s HTLCs and both balance
 * outputs at `payoutValue`.
 */
export function view(
	me: number,
	holder: number,
	state: number,
	tx: Transaction,
	logical: UpdateHtlc[],
	payoutValue = 15000,
	index = 0
): UpdateHolder {
	const p = point(holder, state),
		k = native.channel.deriveCommitmentKeys(
			bp(me),
			bp(1 - me),
			p,
			me === holder
		),
		bare = new PeerTransaction(),
		port = native.script as unknown as HtlcPort;
	bare.version = 2;
	bare.locktime = 0x20000000 + state;
	bare.addInput(tx.getHash(), index, 0x80000000);
	const local = openingScripts().buildTaprootToLocalOutput(
		k.revocationPubkey,
		k.localDelayedPubkey,
		12,
		undefined,
		'final'
	);
	const remote = openingScripts().buildTaprootToRemoteOutput(
		bp(1 - holder).paymentBasepoint,
		undefined,
		'final'
	);
	bare.addOutput(local.output, payoutValue);
	bare.addOutput(remote.output, payoutValue);
	const items = logical.map((h) => {
		const offered = (h.offeredBy === 'local') === (holder === me),
			args = [
				k.revocationPubkey,
				k.localHtlcPubkey,
				k.remoteHtlcPubkey,
				h.paymentHash
			];
		const tree = offered
			? port.buildTaprootOfferedHtlcOutput(...args, undefined, 'final')
			: port.buildTaprootReceivedHtlcOutput(
					...args,
					h.cltvExpiry,
					undefined,
					'final'
				);
		const i = bare.addOutput(tree.output, Number(h.amountMsat / 1000n));
		return {
			htlc: h,
			offered,
			tree,
			leaf: offered ? tree.timeout : tree.success,
			outputIndex: i
		};
	});
	const htlcOutputs = items.map((o) => {
		const secondLevelTx = new PeerTransaction();
		secondLevelTx.version = 2;
		secondLevelTx.locktime = o.offered ? o.htlc.cltvExpiry : 0;
		secondLevelTx.addInput(bare.getHash(), o.outputIndex, 1);
		secondLevelTx.addOutput(
			port.buildTaprootSecondLevelOutput(
				k.revocationPubkey,
				k.localDelayedPubkey,
				12,
				undefined,
				'final'
			).output,
			Number(o.htlc.amountMsat / 1000n)
		);
		return {
			...o,
			secondLevelTx,
			digest: secondLevelTx.hashForWitnessV1(
				0,
				[bare.outs[o.outputIndex].script],
				[bare.outs[o.outputIndex].value],
				0x83,
				tapscript.tapLeafHash(o.leaf.leafVersion, o.leaf.script)
			)
		};
	});
	return {
		point: p,
		keys: k,
		toSelfDelay: 12,
		localBalanceMsat: BigInt(payoutValue) * 1000n,
		remoteBalanceMsat: BigInt(payoutValue) * 1000n,
		tx: bare,
		outputMap: {
			toLocal: 0,
			toRemote: 1,
			htlcs: items.map((o) => o.outputIndex),
			htlcOriginalIndices: items.map((_, i) => i)
		},
		htlcs: logical,
		htlcOutputs
	};
}
