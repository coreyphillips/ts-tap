import { Transaction } from 'bitcoinjs-lib';
import { delayedAssetPayout } from './lightning-dual-revocation';
import { proof, tapchannel, tapchannelmsg, tapsend, tapscript } from 'ts-tap';
import {
	native,
	openingScripts,
	scripts,
	type ITaprootLeafSpend
} from './lightning-engine';
import {
	fundingFiles,
	payoutValue,
	hex,
	normalized,
	unhex
} from './lightning-dual-funding-data';
import {
	htlcRow,
	type FundingInventory,
	type UpdateLedger
} from './lightning-dual-update-state';
import type {
	Device,
	UpdateHolder,
	UpdateMember,
	UpdateRound,
	HolderEvidence
} from './lightning-dual-update-types';
type Side = 'local' | 'remote';
type Tree = { output: Buffer };
type HtlcTree = Tree & {
	success: ITaprootLeafSpend;
	timeout: ITaprootLeafSpend;
};
type Format = 'final' | { finalLeaf: { script: Buffer; leafVersion?: number } };
export interface UpdateScripts {
	buildTaprootOfferedHtlcOutput(
		r: Buffer,
		l: Buffer,
		p: Buffer,
		h: Buffer,
		n: undefined,
		f: Format
	): HtlcTree;
	buildTaprootReceivedHtlcOutput(
		r: Buffer,
		l: Buffer,
		p: Buffer,
		h: Buffer,
		cltv: number,
		n: undefined,
		f: Format
	): HtlcTree;
	buildTaprootSecondLevelOutput(
		r: Buffer,
		l: Buffer,
		csv: number,
		n: undefined,
		f: Format
	): Tree & { delay: ITaprootLeafSpend };
}
function stableHtlcs(h: UpdateHolder['htlcs']) {
	return h
		.map(htlcRow)
		.sort(
			(a, b) =>
				a.offeredBy.localeCompare(b.offeredBy) ||
				Number(BigInt(a.id) - BigInt(b.id))
		);
}
/**
 * Side `s`'s view of round `r` over member `m`, as the members sign it.
 * `sponsored` is the host's payments opt-in. With it, the engine pays from
 * a wallet coin each claim of the channel's asset HTLCs that the carrier
 * cannot, and keeps the carrier whole in the claim's output (#2187,
 * decision 6), so an HTLC output need only be P2TR dust. A profile HTLC
 * carries just above the dust limit, which no claim of its own could pay.
 */
export function updateRequest(
	r: UpdateRound,
	m: UpdateMember,
	s: Side,
	f: FundingInventory,
	l: UpdateLedger,
	sponsored = false
) {
	const h = m[s],
		local = s === 'local',
		k = h.keys,
		opening = openingScripts(),
		port = scripts() as unknown as UpdateScripts;
	const bp = (p: UpdateRound['terms']['localBasepoints']) => ({
		revocationBasepoint: unhex(p.revocationBasepoint, 33),
		htlcBasepoint: unhex(p.htlcBasepoint, 33),
		paymentBasepoint: unhex(p.paymentBasepoint, 33),
		delayedPaymentBasepoint: unhex(p.delayedPaymentBasepoint, 33)
	});
	const derived = native.channel.deriveCommitmentKeys(
		bp(r.terms.localBasepoints),
		bp(r.terms.remoteBasepoints),
		h.point,
		local
	);
	if (
		h.toSelfDelay !==
			(local ? r.terms.remoteToSelfDelay : r.terms.localToSelfDelay) ||
		(Object.keys(derived) as (keyof typeof derived)[]).some(
			(key) => !derived[key].equals(k[key])
		)
	)
		throw Error('Commitment spend keys or delay differ from channel terms');
	const tx = Transaction.fromHex(h.tx.toHex());
	const funding = Transaction.fromHex(m.funding.fundingTxHex);
	const prev = funding.outs[m.funding.fundingOutputIndex];
	if (
		tx.version !== 2 ||
		tx.ins.length !== 1 ||
		!tx.ins[0].hash.equals(funding.getHash()) ||
		tx.ins[0].index !== m.funding.fundingOutputIndex ||
		tx.ins[0].script.length ||
		tx.hasWitnesses() ||
		!prev ||
		tx.outs.reduce((sum, o) => sum + BigInt(o.value), 0n) >
			BigInt(prev.value) ||
		!scripts()
			.createTaprootFundingScript(
				unhex(m.funding.localFundingPubkey, 33),
				unhex(m.funding.remoteFundingPubkey, 33),
				undefined,
				m.fundingRoot
			)
			.p2trOutput.equals(prev.script)
	)
		throw Error('Update commitment spends unexpected funding');
	const want = [...l.htlcs].sort(
		(a, b) =>
			a.offeredBy.localeCompare(b.offeredBy) ||
			Number(BigInt(a.id) - BigInt(b.id))
	);
	if (JSON.stringify(stableHtlcs(h.htlcs)) !== JSON.stringify(want))
		throw Error('Logical HTLC state differs from the authorized update');
	const allocations = new Map<number, tapsend.Allocation>();
	const amounts = (side: Device) =>
		l.balances.reduce((n, b) => n + BigInt(b[side]), 0n);
	const add = (
		i: number | undefined,
		tree: Tree,
		leaves: ITaprootLeafSpend[],
		type: number,
		amount: bigint,
		scriptKey?: Buffer,
		id?: bigint,
		cltv?: number,
		// The output's claim takes a wallet coin, so it keeps dust only.
		coin = false
	): void => {
		if (i === undefined) {
			if (amount) throw Error('Missing asset commitment carrier');
			return;
		}
		const out = tx.outs[i];
		if (
			!Number.isSafeInteger(i) ||
			!out ||
			allocations.has(i) ||
			!tree.output.equals(out.script)
		)
			throw Error('Commitment output differs from its negotiated Bitcoin tree');
		if (
			amount &&
			(coin
				? BigInt(out.value) < tapchannel.TAPROOT_DUST_SATS
				: payoutValue(
						out.value,
						Math.ceil(r.terms.commitmentFeeratePerKw / 250),
						r.walletGeneration === 5 && type === tapsend.AllocationType.ToLocal
					) === null)
		)
			throw Error('Asset output cannot pay the agreed recovery fee and dust');
		allocations.set(i, {
			outputIndex: i,
			amount,
			type: amount ? type : tapsend.AllocationType.NoAssets,
			assetVersion: 1,
			internalKey: normalized(leaves[0].controlBlock.subarray(1, 33)),
			nonAssetLeaves: leaves.map((a) => ({
				script: a.script,
				leafVersion: a.leafVersion
			})),
			btcAmount: BigInt(out.value),
			sortTaprootKeyBytes: Buffer.from(out.script.subarray(2)),
			htlcIndex: id,
			sortCltv: cltv,
			...(scriptKey && {
				genScriptKey: (assetId: Buffer) => ({
					pubKey:
						r.walletGeneration === 5 && type === tapsend.AllocationType.ToLocal
							? delayedAssetPayout(
									{
										channelId: r.channelId,
										fundingTxid: funding.getId(),
										fundingOutputIndex: m.funding.fundingOutputIndex,
										stateNumber: String(r.stateNumber),
										revocationPubkey: k.revocationPubkey
									},
									assetId,
									scriptKey
								).scriptKey
							: scriptKey
				})
			})
		});
	};
	const remotePayment = unhex(
		(local ? r.terms.remoteBasepoints : r.terms.localBasepoints)
			.paymentBasepoint,
		33
	);
	const payout = [local ? 0 : 1, local ? 1 : 0];
	const left = opening.buildTaprootToLocalOutput(
		k.revocationPubkey,
		k.localDelayedPubkey,
		h.toSelfDelay,
		undefined,
		'final'
	);
	const right = opening.buildTaprootToRemoteOutput(
		remotePayment,
		undefined,
		'final'
	);
	add(
		h.outputMap.toLocal,
		left,
		[left.delay, left.revoke],
		tapsend.AllocationType.ToLocal,
		amounts(local ? 'local' : 'peer'),
		unhex(f.payouts[payout[0]], 33)
	);
	add(
		h.outputMap.toRemote,
		right,
		[right.spend],
		tapsend.AllocationType.ToRemote,
		amounts(local ? 'peer' : 'local'),
		unhex(f.payouts[payout[1]], 33)
	);
	for (const [i, key] of [
		[h.outputMap.anchorLocal, k.localDelayedPubkey],
		[h.outputMap.anchorRemote, remotePayment]
	] as const) {
		const t = opening.buildTaprootAnchorOutput(key);
		add(i, t, [t.anyone], 0, 0n);
	}
	const dust = BigInt(
		local ? r.terms.localDustLimitSatoshis : r.terms.remoteDustLimitSatoshis
	);
	const untrimmed = h.htlcs.filter((x) => x.amountMsat / 1000n >= dust);
	// This round's adds without an onion are version 1 adds, which only a
	// peer without the payments pair sends: each still pays its own claim.
	// The round says nothing of an HTLC it carries, so under the opt-in a
	// carried one is judged as the engine claims it, with a wallet coin.
	const paysItsOwn = new Set(
		r.changes.flatMap((c): string[] =>
			c.kind === 'add' && !Buffer.isBuffer(c.onion)
				? [c.htlc.offeredBy + '/' + c.htlc.id]
				: []
		)
	);
	if (
		h.htlcOutputs.length !== h.outputMap.htlcs.length ||
		untrimmed.length !== h.htlcOutputs.length ||
		h.outputMap.htlcOriginalIndices.length !== h.htlcOutputs.length
	)
		throw Error('Mismatched HTLC output map');
	const slots = new Map<string, number>();
	const descriptors = h.htlcOutputs.map((o, order) => {
		const entry = untrimmed[h.outputMap.htlcOriginalIndices[order]];
		if (
			!entry ||
			entry.id !== o.htlc.id ||
			entry.offeredBy !== o.htlc.offeredBy ||
			entry.amountMsat !== o.htlc.amountMsat ||
			!entry.paymentHash.equals(o.htlc.paymentHash) ||
			entry.cltvExpiry !== o.htlc.cltvExpiry ||
			h.outputMap.htlcs[order] !== o.outputIndex
		)
			throw Error('HTLC wire and carrier metadata disagree');
		const offered = local === (entry.offeredBy === 'local'),
			key = entry.offeredBy + '/' + entry.id;
		if (o.offered !== offered || slots.has(key))
			throw Error('Duplicate or reversed HTLC carrier');
		slots.set(key, o.outputIndex);
		const args = [
			k.revocationPubkey,
			k.localHtlcPubkey,
			k.remoteHtlcPubkey,
			entry.paymentHash
		] as const;
		const tree = (format: Format) =>
			offered
				? port.buildTaprootOfferedHtlcOutput(...args, undefined, format)
				: port.buildTaprootReceivedHtlcOutput(
						...args,
						entry.cltvExpiry,
						undefined,
						format
					);
		const base = tree('final');
		const spend = offered ? base.timeout : base.success;
		if (
			!base.output.equals(o.tree.output) ||
			!spend.script.equals(o.leaf.script) ||
			tx.outs[o.outputIndex]?.value !== Number(entry.amountMsat / 1000n)
		)
			throw Error('HTLC spend tree, hash or amount changed');
		const child = o.secondLevelTx,
			btc = tx.outs[o.outputIndex];
		if (
			child.version !== 2 ||
			child.hasWitnesses() ||
			child.ins.length !== 1 ||
			child.ins[0].script.length ||
			child.ins[0].index !== o.outputIndex ||
			!child.ins[0].hash.equals(tx.getHash()) ||
			child.ins[0].sequence !== 1 ||
			child.outs.length !== 1 ||
			child.outs[0].value !== btc.value ||
			child.locktime !== (offered ? entry.cltvExpiry : 0) ||
			!child
				.hashForWitnessV1(
					0,
					[btc.script],
					[btc.value],
					0x83,
					tapscript.tapLeafHash(spend.leafVersion, spend.script)
				)
				.equals(o.digest)
		)
			throw Error(
				'Bitcoin HTLC signature digest differs from its exact second-level spend'
			);
		const t = tapchannel.createScriptTree(k.revocationPubkey, [
			base.success,
			base.timeout
		]);
		const total = entry.allocations.reduce((n, a) => n + a.units, 0n);
		add(
			o.outputIndex,
			base,
			[base.success, base.timeout],
			offered
				? tapsend.AllocationType.HtlcOutgoing
				: tapsend.AllocationType.HtlcIncoming,
			total,
			normalized(tapchannel.tweakHtlcTree(t, entry.id).taprootKey),
			entry.id,
			entry.cltvExpiry,
			sponsored && !paysItsOwn.has(key)
		);
		return {
			entry,
			offered,
			spend,
			tree,
			outputIndex: o.outputIndex,
			child: o.secondLevelTx
		};
	});
	if (allocations.size !== tx.outs.length)
		throw Error('Unknown Bitcoin commitment output');
	const balances = l.balances.map((b) => ({
		assetId: unhex(b.id, 32),
		local: BigInt(b[local ? 'local' : 'peer']),
		remote: BigInt(b[local ? 'peer' : 'local']),
		htlcs: l.htlcs.flatMap((x) => {
			const a = x.allocations.find((allocation) => allocation.assetId === b.id);
			if (!a) return [];
			const i = slots.get(x.offeredBy + '/' + x.id);
			if (i === undefined)
				throw Error('Asset HTLC was trimmed from the Bitcoin commitment');
			return [{ outputIndex: i, amount: BigInt(a.units) }];
		})
	}));
	const req: tapchannel.JointCommitmentRequest = {
		firstKey: unhex(f.keys[0], 32),
		secondKey: unhex(f.keys[1], 32),
		chainParamsHrp: 'taprt',
		stxo: true,
		spender: true,
		fundingProofs: fundingFiles(m.fundingProofs)
			.files.map(proof.fileLastProof)
			.filter(
				(p) => p.inclusionProof.outputIndex === m.funding.fundingOutputIndex
			),
		fundingOutpoint: {
			hash: funding.getHash(),
			index: m.funding.fundingOutputIndex
		},
		balances,
		allocations: [...allocations.values()]
	};
	return { req, view: h, tx, descriptors, port, local };
}
export function updateOutputs(
	c: ReturnType<typeof updateRequest>,
	bundle: tapchannel.BuiltCommitment
) {
	const tx = Transaction.fromHex(c.tx.toHex()),
		commitment = bundle.commitment;
	tx.outs.forEach((o, i) => {
		const ref = bundle.template.tx.txOut[i];
		if (BigInt(o.value) !== ref.value)
			throw Error('Commitment carrier value changed');
		o.script = Buffer.from(ref.pkScript);
	});
	const anchor = proof.decodeTx(tx.toBuffer());
	for (const output of [
		...commitment.localAssets,
		...commitment.remoteAssets,
		...[...commitment.outgoingHtlcAssets.values()].flat(),
		...[...commitment.incomingHtlcAssets.values()].flat()
	])
		output.proof.anchorTx = anchor;
	const leaves = commitment.auxLeaves;
	const htlcs: HolderEvidence['htlcs'][number][] = [];
	const requests = c.descriptors.map((d) => {
		const { entry, offered, outputIndex } = d;
		const assets =
			(offered
				? commitment.outgoingHtlcAssets
				: commitment.incomingHtlcAssets
			).get(entry.id) ?? [];
		if (!entry.allocations.length) {
			if (assets.length) throw Error('Unexpected assets in Bitcoin HTLC');
			return [];
		}
		if (
			assets.length !== entry.allocations.length ||
			assets.some(
				(o) =>
					!entry.allocations.some(
						(a) => a.assetId === hex(o.assetId) && a.units === o.amount
					)
			)
		)
			throw Error('Signed HTLC allocations differ from the approved issuances');
		const edge = (
			offered ? leaves.outgoingHtlcLeaves : leaves.incomingHtlcLeaves
		).get(entry.id);
		if (
			!edge?.auxLeaf ||
			!d
				.tree({ finalLeaf: edge.auxLeaf })
				.output.equals(tx.outs[outputIndex].script)
		)
			throw Error('Signed Bitcoin HTLC tree changed');
		const k = c.view.keys,
			child = c.port.buildTaprootSecondLevelOutput(
				k.revocationPubkey,
				k.localDelayedPubkey,
				c.view.toSelfDelay,
				undefined,
				'final'
			);
		if (
			d.child.ins.length !== 1 ||
			d.child.ins[0].index !== outputIndex ||
			!d.child.ins[0].hash.equals(c.tx.getHash()) ||
			d.child.outs.length !== 1 ||
			d.child.outs[0].value !== tx.outs[outputIndex].value ||
			!d.child.outs[0].script.equals(child.output) ||
			d.child.locktime !== (offered ? entry.cltvExpiry : 0) ||
			d.child.ins[0].sequence !== 1
		)
			throw Error('Second-level spend differs from its committed HTLC');
		const second = tapchannel.prepareSecondLevelHtlc({
			assets,
			commitTx: anchor,
			htlcIndex: entry.id,
			tree: tapchannel.createScriptTree(k.revocationPubkey, [child.delay]),
			bitcoinValue: BigInt(d.child.outs[0].value),
			sequence: d.child.ins[0].sequence,
			lockTime: d.child.locktime,
			chainParamsHrp: 'taprt',
			stxo: true,
			spender: true
		});
		const sl = tapsend.allocationAuxLeaf(second.allocation);
		edge.secondLevelLeaf = {
			script: sl.script,
			leafVersion: sl.leafVersion ?? 0xc0
		};
		if (
			!c.port
				.buildTaprootSecondLevelOutput(
					k.revocationPubkey,
					k.localDelayedPubkey,
					c.view.toSelfDelay,
					undefined,
					{ finalLeaf: sl }
				)
				.output.equals(tapsend.allocationFinalPkScript(second.allocation))
		)
			throw Error('Second-level Bitcoin and asset roots disagree');
		htlcs.push({
			id: entry.id,
			offeredBy: entry.offeredBy,
			output: edge.auxLeaf,
			secondLevel: edge.secondLevelLeaf
		});
		return second.packets.map((packet) => {
			const make = (pub: Buffer) =>
				tapchannel.virtualSigningRequest(
					packet,
					0,
					pub,
					0x83,
					d.spend.script,
					d.spend.leafVersion
				);
			return {
				local: make(c.local ? k.localHtlcPubkey : k.remoteHtlcPubkey),
				peer: make(c.local ? k.remoteHtlcPubkey : k.localHtlcPubkey),
				entry
			};
		});
	});
	return {
		tx,
		requests,
		evidence: {
			toLocal: leaves.localAuxLeaf,
			toRemote: leaves.remoteAuxLeaf,
			htlcs,
			proofs: tapchannelmsg.encodeCommitment(commitment)
		}
	};
}
