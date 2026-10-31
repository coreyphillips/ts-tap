import * as asset from '../asset';
import { verifyFundingGroups } from './funding-verify';
import * as proof from '../proof';
import * as tappsbt from '../tappsbt';
import * as tapsend from '../tapsend';
import { parseCompressedPubKey } from '../crypto/keys';
import { channelFundingScriptKey } from '../tapchannel/scripts';
import { TAPROOT_NUMS_KEY } from '../crypto/pedersen';
import { toPsbtKeyDescriptor, type KeyDescriptor } from '../keychain';
import type {
	InteractiveAssetContribution as Contribution,
	InteractiveAssetFundingTerms as Terms,
	InteractiveAssetFundingPlan as Plan,
	InteractiveAssetOwner as Owner,
	InteractiveAssetFundingOptions as Options
} from './interactive-funding-types';

const fail = (message: string): never => {
	throw new Error(`Interactive asset funding: ${message}`);
};
const hex = (value: Buffer): string => value.toString('hex');
const amount = (value: bigint, allowZero = false): void => {
	if (
		typeof value !== 'bigint' ||
		value < (allowZero ? 0n : 1n) ||
		value > 0xffffffffffffffffn
	)
		fail('invalid asset amount');
};
const key = (value: Buffer): void => {
	if (!Buffer.isBuffer(value) || value.length !== 33)
		fail('invalid public key');
	parseCompressedPubKey(value);
};
const bytes32 = (value: Buffer | undefined): void => {
	if (!Buffer.isBuffer(value) || value.length !== 32)
		fail('invalid 32-byte field');
};
const outpoint = (p: proof.Proof): string => {
	const op = proof.proofOutPoint(p);
	return `${hex(op.hash)}:${op.index}`;
};
const identity = (p: proof.Proof): string =>
	`${outpoint(p)}:${hex(asset.assetId(p.asset))}:${hex(p.asset.scriptKey)}`;
const normalized = (pubKey: Buffer): Buffer =>
	Buffer.concat([Buffer.from([2]), pubKey.subarray(1)]);
const changeKey = (c: Contribution): tappsbt.VOutputScriptKey => ({
	pubKey: normalized(
		proof.taprootOutputKey(
			c.changeScriptKey.rawKey.pubKey,
			c.changeScriptKey.tweak
		)
	),
	tweakedScriptKey: c.changeScriptKey
});

export function validateInteractiveAssetTerms(t: Terms): void {
	bytes32(t.sessionId);
	key(t.initiator);
	key(t.responder);
	if (t.initiator.equals(t.responder) || !['dual', 'splice'].includes(t.kind))
		fail('invalid participants or kind');
	if (!['tapbc', 'taptb', 'taprt'].includes(t.chainParamsHrp))
		fail('unsupported chain');
	if (
		typeof t.stxo !== 'boolean' ||
		typeof t.spender !== 'boolean' ||
		(t.spender && !t.stxo)
	)
		fail('invalid commitment features');
	if (typeof t.expiresAt !== 'bigint' || t.expiresAt <= 0n)
		fail('invalid expiry');
	if (
		typeof t.fundingSatoshis !== 'bigint' ||
		t.fundingSatoshis < 1000n ||
		t.fundingSatoshis > 2100000000000000n
	)
		fail('invalid Bitcoin funding capacity');
	if (t.groupKey) key(t.groupKey);
	if (t.kind === 'splice') {
		bytes32(t.sourceStateHash);
		bytes32(t.priorFundingOutpoint?.hash);
		if (
			!Number.isInteger(t.priorFundingOutpoint!.index) ||
			t.priorFundingOutpoint!.index < 0 ||
			t.priorFundingOutpoint!.index > 0xffffffff
		)
			fail('invalid prior output');
		amount(t.priorInitiatorBalance!, true);
		amount(t.priorResponderBalance!, true);
		amount(t.priorHtlcBalance ?? 0n, true);
	} else if (
		t.sourceStateHash ||
		t.priorFundingOutpoint ||
		t.priorInitiatorBalance !== undefined ||
		t.priorResponderBalance !== undefined ||
		t.priorHtlcBalance !== undefined
	)
		fail('dual funding contains splice state');
}

/** Full histories and current Bitcoin ownership are checked before releasing signatures. */
export async function verifyInteractiveAssetContribution(
	t: Terms,
	c: Contribution,
	options: Pick<
		Options,
		'verification' | 'isAnchorUnspent' | 'resolveGroupProof' | 'groupProofs'
	>
): Promise<proof.File[]> {
	if (
		!['initiator', 'responder', 'shared'].includes(c.owner) ||
		!Array.isArray(c.inputs) ||
		c.inputs.length > 256 ||
		!Array.isArray(c.assets) ||
		c.assets.length > 3 ||
		(c.withdrawals?.length ?? 0) > 64
	)
		fail('invalid contribution bounds');
	key(c.changeScriptKey.rawKey.pubKey);
	key(c.changeAnchorKey.pubKey);
	if (![0, 32].includes(c.changeScriptKey.tweak.length))
		fail('invalid change tweak');
	if (
		c.owner === 'shared' &&
		(t.kind !== 'splice' ||
			c.assets.length ||
			c.withdrawals?.length ||
			!c.inputs.length)
	)
		fail('invalid shared contribution');
	const seen = new Set<string>(),
		anchors = new Set<string>(),
		balances = new Set<string>();
	for (const a of c.assets) {
		bytes32(a.assetId);
		amount(a.amount);
		if (balances.has(hex(a.assetId))) fail('duplicate deposit asset');
		balances.add(hex(a.assetId));
	}
	for (const w of c.withdrawals ?? []) {
		if (t.kind !== 'splice' || c.owner === 'shared')
			fail('withdrawal requires a participant splice');
		bytes32(w.assetId);
		amount(w.amount);
		key(w.scriptKey);
		key(w.anchorInternalKey);
		if (w.scriptKeyDerivation) {
			key(w.scriptKeyDerivation.rawKey.pubKey);
			if (
				![0, 32].includes(w.scriptKeyDerivation.tweak.length) ||
				!proof
					.taprootOutputKey(
						w.scriptKeyDerivation.rawKey.pubKey,
						w.scriptKeyDerivation.tweak
					)
					.equals(w.scriptKey)
			)
				fail('withdrawal script derivation differs from destination');
		}
		if (w.anchorKey) {
			key(w.anchorKey.pubKey);
			if (
				!w.anchorKey.pubKey.subarray(1).equals(w.anchorInternalKey.subarray(1))
			)
				fail('withdrawal anchor derivation differs from destination');
		}
		if (
			typeof w.bitcoinValue !== 'bigint' ||
			w.bitcoinValue < 1000n ||
			w.bitcoinValue > 2100000000000000n
		)
			fail('invalid withdrawal Bitcoin value');
	}
	if (
		c.changeBitcoinValue !== undefined &&
		(typeof c.changeBitcoinValue !== 'bigint' ||
			c.changeBitcoinValue < 1000n ||
			c.changeBitcoinValue > 2100000000000000n)
	)
		fail('invalid change Bitcoin value');
	for (const item of c.inputs) {
		const p = item.input.proof;
		if (seen.has(identity(p))) fail('duplicate asset input');
		seen.add(identity(p));
		const tip = item.provenance.proofs[item.provenance.proofs.length - 1];
		if (!tip || !tip.proofBytes.equals(proof.encodeProof(p)))
			fail('provenance tip differs from input');
		const op = proof.proofOutPoint(p);
		if (c.owner === 'shared') {
			if (
				!op.hash.equals(t.priorFundingOutpoint!.hash) ||
				op.index !== t.priorFundingOutpoint!.index
			)
				fail('shared asset is not in prior funding');
			if (
				!p.asset.scriptKey.equals(channelFundingScriptKey()) &&
				!p.asset.scriptKey.equals(
					channelFundingScriptKey(asset.assetId(p.asset))
				)
			)
				fail('shared input has an unknown funding script');
		} else {
			const scriptKey =
				item.input.scriptKey ??
				fail('owned asset input lacks its script derivation');
			key(scriptKey.rawKey.pubKey);
			if (![0, 32].includes(scriptKey.tweak.length))
				fail('invalid input script tweak');
			const pub = normalized(
				proof.taprootOutputKey(scriptKey.rawKey.pubKey, scriptKey.tweak)
			);
			if (!pub.equals(p.asset.scriptKey))
				fail('input derivation differs from proven script');
		}
		if (!anchors.has(outpoint(p))) {
			if (
				!(await options.isAnchorUnspent(
					op,
					p.anchorTx.txOut[op.index].pkScript
				))
			)
				fail('selected anchor is spent');
			anchors.add(outpoint(p));
		}
	}
	if ((c.pruned?.length ?? 0) > 256) fail('too many pruned co-anchor leaves');
	for (const item of c.pruned ?? []) {
		if (
			!tapsend.isPrunable(item.proof.asset) ||
			!anchors.has(outpoint(item.proof)) ||
			seen.has(identity(item.proof))
		)
			fail('invalid pruned co-anchor asset');
		seen.add(identity(item.proof));
		const tip = item.provenance.proofs[item.provenance.proofs.length - 1];
		if (!tip || !tip.proofBytes.equals(proof.encodeProof(item.proof)))
			fail('pruned provenance differs from input');
	}
	// Bind public ownership derivations and current Bitcoin outpoints before any
	// optional group lookup. Actual ownership signatures are checked when the
	// participants complete the virtual transaction.
	const histories = [...c.inputs, ...(c.pruned ?? [])].map(
		(item) => item.provenance
	);
	const groups = await verifyFundingGroups(
		{
			context: options.verification,
			resolveGroupProof: options.resolveGroupProof,
			groupProofs: options.groupProofs
		},
		histories.filter(
			(file) => proof.fileProofAt(file, 0).groupKeyReveal !== undefined
		),
		histories.flatMap((file) => {
			const groupKey = proof.fileLastProof(file).asset.groupKey?.groupPubKey;
			return groupKey ? [groupKey] : [];
		})
	);
	for (const history of histories)
		await proof.verifyFile(history, groups.context);
	return groups.groupProofs;
}

/** Canonical ordering gives both participants exactly the same asset transactions. */
export function prepareInteractiveAssetFunding(
	t: Terms,
	contributions: readonly Contribution[]
): Plan {
	validateInteractiveAssetTerms(t);
	const ordered = [
		'initiator',
		'responder',
		...(t.kind === 'splice' ? ['shared'] : [])
	].map((owner) => contributions.find((c) => c.owner === owner));
	if (ordered.some((c) => !c) || contributions.length !== ordered.length)
		fail('missing or repeated participant');
	const coins = ordered
		.flatMap((c) => c!.inputs.map((item) => ({ ...item, owner: c!.owner })))
		.sort((a, b) =>
			identity(a.input.proof).localeCompare(identity(b.input.proof))
		);
	if (
		!coins.length ||
		new Set(coins.map((c) => identity(c.input.proof))).size !== coins.length
	)
		fail('empty or repeated inputs');
	const byId = new Map<string, typeof coins>();
	for (const coin of coins) {
		const id = hex(asset.assetId(coin.input.proof.asset));
		byId.set(id, [...(byId.get(id) ?? []), coin]);
	}
	const deposits = (owner: Owner, id?: string): bigint =>
		ordered
			.find((c) => c!.owner === owner)!
			.assets.filter((a) => !id || hex(a.assetId) === id)
			.reduce((n, a) => n + a.amount, 0n);
	const withdrawals = (owner: Owner, id?: string): bigint =>
		(ordered.find((c) => c!.owner === owner)!.withdrawals ?? [])
			.filter((a) => !id || hex(a.assetId) === id)
			.reduce((n, a) => n + a.amount, 0n);
	const available = (owner: Owner, id: string): bigint =>
		(byId.get(id) ?? [])
			.filter((c) => c.owner === owner)
			.reduce((n, c) => n + c.input.proof.asset.amount, 0n);
	const sharedTotal = coins
		.filter((c) => c.owner === 'shared')
		.reduce((n, c) => n + c.input.proof.asset.amount, 0n);
	if (
		sharedTotal !==
		(t.priorInitiatorBalance ?? 0n) +
			(t.priorResponderBalance ?? 0n) +
			(t.priorHtlcBalance ?? 0n)
	)
		fail('shared assets differ from source balances');
	const initiatorAssetBalance =
		(t.priorInitiatorBalance ?? 0n) +
		deposits('initiator') -
		withdrawals('initiator');
	const responderAssetBalance =
		(t.priorResponderBalance ?? 0n) +
		deposits('responder') -
		withdrawals('responder');
	amount(initiatorAssetBalance, true);
	amount(responderAssetBalance, true);
	const fund = new Map<string, bigint>();
	for (const c of ordered)
		for (const a of [...c!.assets, ...(c!.withdrawals ?? [])])
			if (!byId.has(hex(a.assetId))) fail('requested asset has no input');
	for (const [id, inputs] of byId) {
		for (const owner of ['initiator', 'responder'] as const)
			if (deposits(owner, id) > available(owner, id))
				fail('deposit exceeds owner inputs');
		const n =
			available('shared', id) +
			deposits('initiator', id) +
			deposits('responder', id) -
			withdrawals('initiator', id) -
			withdrawals('responder', id);
		amount(n, true);
		if (!n) continue;
		for (const coin of inputs) {
			const g = coin.input.proof.asset.groupKey?.groupPubKey;
			if (t.groupKey ? !g?.equals(t.groupKey) : !!g)
				fail('funded asset group differs from agreed group');
		}
		fund.set(id, n);
	}
	if (!fund.size || fund.size > 3 || (!t.groupKey && fund.size !== 1))
		fail('unsupported funding asset set');
	const specs: {
		owner: Owner;
		role: Plan['outputs'][number]['role'];
		value: bigint;
		internal: Buffer;
		anchorKey?: KeyDescriptor;
		allocations: Map<string, tappsbt.VOutputScriptKey>;
		amounts: Map<string, bigint>;
	}[] = [
		{
			owner: 'shared',
			role: 'funding',
			value: t.fundingSatoshis,
			internal: TAPROOT_NUMS_KEY,
			amounts: fund,
			allocations: new Map(
				[...fund.keys()].map((id) => [
					id,
					{
						pubKey: channelFundingScriptKey(
							fund.size > 1 ? Buffer.from(id, 'hex') : undefined
						)
					}
				])
			)
		}
	];
	for (const c of ordered.filter(
		(candidate) => candidate!.owner !== 'shared'
	) as Contribution[]) {
		const changes = new Map(
			[...byId.keys()]
				.map(
					(id) => [id, available(c.owner, id) - deposits(c.owner, id)] as const
				)
				.filter(([, n]) => n > 0n)
		);
		if (changes.size)
			specs.push({
				owner: c.owner,
				role: 'asset-change',
				value: c.changeBitcoinValue ?? 1000n,
				internal: c.changeAnchorKey.pubKey,
				amounts: changes,
				allocations: new Map(
					[...changes.keys()].map((id) => [id, changeKey(c)])
				)
			});
		for (const w of [...(c.withdrawals ?? [])].sort(
			(a, b) =>
				hex(a.assetId).localeCompare(hex(b.assetId)) ||
				hex(a.scriptKey).localeCompare(hex(b.scriptKey))
		))
			specs.push({
				owner: c.owner,
				role: 'asset-withdrawal',
				value: w.bitcoinValue,
				internal: w.anchorInternalKey,
				amounts: new Map([[hex(w.assetId), w.amount]]),
				allocations: new Map([
					[
						hex(w.assetId),
						{
							pubKey: w.scriptKey,
							...(w.scriptKeyDerivation
								? { tweakedScriptKey: w.scriptKeyDerivation }
								: {})
						}
					]
				]),
				anchorKey: w.anchorKey
			});
	}
	const packets: tappsbt.VPacket[] = [],
		allocations: tapsend.Allocation[] = [],
		inputOwners: Owner[][] = [];
	for (const [id, inputs] of [...byId.entries()].sort(([a], [b]) =>
		a.localeCompare(b)
	)) {
		const a = specs.flatMap((s, outputIndex) =>
			!s.amounts.has(id)
				? []
				: [
						{
							type: tapsend.AllocationType.ToLocal,
							amount: s.amounts.get(id)!,
							outputIndex,
							assetVersion: 1,
							internalKey: s.internal,
							genScriptKey: tapsend.staticScriptKeyGen(s.allocations.get(id)!),
							btcAmount: s.value
						}
				  ]
		);
		const packet = tapsend.distributeCoins(
			inputs.map((c) => c.input.proof),
			a,
			t.chainParamsHrp,
			true,
			tappsbt.VPacketVersion.V1
		)[0];
		const owners = packet.inputs.map((v, i) => {
			const coin = inputs.find((c) => {
				const p = c.input.proof,
					op = proof.proofOutPoint(p);
				return (
					v.prevId.outPoint.hash.equals(op.hash) &&
					v.prevId.outPoint.index === op.index &&
					v.prevId.scriptKey.equals(p.asset.scriptKey)
				);
			})!;
			tappsbt.setInputAsset(
				packet,
				i,
				coin.input.proof.asset,
				coin.owner === 'shared' ? undefined : coin.input.scriptKey
			);
			if (coin.owner !== 'shared' && coin.input.anchorKey) {
				const descriptor = coin.input.anchorKey;
				if (
					!v.anchor.internalKey
						?.subarray(1)
						.equals(descriptor.pubKey.subarray(1))
				)
					fail('anchor key differs from proven input');
				v.anchor.internalKey = Buffer.from(descriptor.pubKey);
				const [bip32, taproot] = tappsbt.bip32DerivationFromKeyDesc(
					toPsbtKeyDescriptor(descriptor),
					tappsbt.hdCoinType(t.chainParamsHrp)
				);
				v.anchor.bip32Derivation = [bip32];
				v.anchor.trBip32Derivation = [taproot];
			}
			return coin.owner;
		});
		for (const output of packet.outputs) {
			const spec = specs[output.anchorOutputIndex];
			if (spec.role === 'asset-change') {
				const owner = ordered.find((c) => c!.owner === spec.owner)!;
				tappsbt.setAnchorInternalKey(
					output,
					toPsbtKeyDescriptor(owner!.changeAnchorKey),
					tappsbt.hdCoinType(t.chainParamsHrp)
				);
			} else if (spec.role === 'asset-withdrawal' && spec.anchorKey) {
				tappsbt.setAnchorInternalKey(
					output,
					toPsbtKeyDescriptor(spec.anchorKey),
					tappsbt.hdCoinType(t.chainParamsHrp)
				);
			}
		}
		tapsend.prepareOutputAssets(packet);
		packets.push(packet);
		inputOwners.push(owners);
		allocations.push(...a);
	}
	const inputs: Plan['inputs'] = [];
	for (const c of coins) {
		const p = c.input.proof,
			op = proof.proofOutPoint(p),
			existing = inputs.find(
				(i) =>
					proof.txid(i.prevTx).equals(op.hash) && i.outputIndex === op.index
			);
		if (existing && existing.owner !== c.owner)
			fail('Bitcoin anchor has conflicting owners');
		if (!existing)
			inputs.push({
				owner: c.owner,
				prevTx: p.anchorTx,
				outputIndex: op.index,
				assetOwned: true
			});
	}
	return {
		terms: t,
		packets,
		inputOwners,
		pruned: ordered.flatMap((c) => (c!.pruned ?? []).map((p) => p.proof)),
		allocations,
		fundingRoot: Buffer.alloc(0),
		initiatorAssetBalance,
		responderAssetBalance,
		inputs,
		outputs: specs.map((s, anchorOutputIndex) => ({
			owner: s.owner,
			anchorOutputIndex,
			value: s.value,
			script: Buffer.alloc(0),
			role: s.role
		})),
		provenance: coins.map((c) => c.provenance)
	};
}

/** Complete VM checks precede deriving any Bitcoin script or exposing a ready plan. */
export function completeInteractiveAssetFunding(
	plan: Plan,
	witnesses: readonly (readonly (readonly Buffer[])[])[]
): Plan {
	if (witnesses.length !== plan.packets.length)
		fail('wrong virtual transaction witness count');
	plan.packets.forEach((p, i) =>
		tapsend.completeVirtualTransaction(p, witnesses[i])
	);
	const commitments = tapsend.createOutputCommitments(plan.packets, {
		noSTXOProofs: !plan.terms.stxo,
		spenderLeaves: plan.terms.spender
	});
	const template = tapsend.prepareAnchoringTemplate(plan.packets);
	for (const p of plan.packets)
		tapsend.updateTaprootOutputKeys(template, p, commitments);
	const pruned = new Map<string, asset.Asset[]>();
	for (const p of plan.pruned) {
		const anchorId = tapsend.anchorOutPointKey(proof.proofOutPoint(p));
		pruned.set(anchorId, [...(pruned.get(anchorId) ?? []), p.asset]);
	}
	tapsend.validateAnchorInputs(template, plan.packets, pruned);
	tapsend.validateAnchorOutputs(template, plan.packets);
	plan.fundingRoot = commitments.get(0)!.tapscriptRoot();
	for (const out of plan.outputs)
		out.script = Buffer.from(template.tx.txOut[out.anchorOutputIndex].pkScript);
	return plan;
}

export interface InteractiveAssetAnchoringOptions {
	fundingInternalKey: Buffer;
	block?: proof.AnchorBlock;
	noAssetAllocations?: readonly tapsend.Allocation[];
}
export interface InteractiveAssetAnchoringResult {
	/** Verified supporting group anchors for downstream provenance imports. */
	groupProofs: proof.File[];
	fundingOutputs: import('../tapchannelmsg').AssetOutput[];
	outputs: {
		owner: Owner;
		role: Plan['outputs'][number]['role'];
		proof: proof.Proof;
		provenance: proof.File;
	}[];
	packets: tappsbt.VPacket[];
}

/** Bind verified asset transitions to the exact negotiated Bitcoin transaction. */
export function anchorInteractiveAssetFunding(
	plan: Plan,
	finalTx: proof.MsgTx,
	options: InteractiveAssetAnchoringOptions
): InteractiveAssetAnchoringResult {
	key(options.fundingInternalKey);
	if (plan.fundingRoot.length !== 32) fail('asset plan is not fully signed');
	const packets = plan.packets.map((p) =>
		tappsbt.decodePacket(tappsbt.encodePacket(p))
	);
	for (const p of packets)
		for (const o of p.outputs)
			if (o.anchorOutputIndex === 0) {
				o.anchorOutputInternalKey = Buffer.from(options.fundingInternalKey);
				o.anchorOutputBip32Derivation = [];
				o.anchorOutputTaprootBip32Derivation = [];
			}
	// Ready packets already contain the agreed STXO and spender leaves.
	const commitments = tapsend.createOutputCommitments(packets, {
		noSTXOProofs: true
	});
	if (!commitments.get(0)!.tapscriptRoot().equals(plan.fundingRoot))
		fail('funding asset root changed');
	const template = tapsend.prepareAnchoringTemplate(packets);
	for (const p of packets)
		tapsend.updateTaprootOutputKeys(template, p, commitments);
	const seenInputs = new Set<string>();
	for (const vin of finalTx.txIn) {
		const k = `${hex(vin.prevOut.hash)}:${vin.prevOut.index}`;
		if (seenInputs.has(k)) fail('duplicate Bitcoin input');
		seenInputs.add(k);
	}
	for (const i of plan.inputs)
		if (!seenInputs.has(`${hex(proof.txid(i.prevTx))}:${i.outputIndex}`))
			fail('Bitcoin transaction omits asset anchor');
	for (const o of plan.outputs) {
		const actual = finalTx.txOut[o.anchorOutputIndex],
			expected = template.tx.txOut[o.anchorOutputIndex];
		if (
			!actual ||
			actual.value !== o.value ||
			!actual.pkScript.equals(expected.pkScript)
		)
			fail('Bitcoin asset output differs from signed plan');
	}
	const noAssets = options.noAssetAllocations ?? [];
	const noAssetIndexes = new Set<number>();
	for (const allocation of noAssets) {
		if (
			allocation.type !== tapsend.AllocationType.NoAssets ||
			allocation.outputIndex < plan.outputs.length ||
			noAssetIndexes.has(allocation.outputIndex) ||
			!finalTx.txOut[allocation.outputIndex]?.pkScript.equals(
				tapsend.allocationFinalPkScript(allocation)
			)
		)
			fail('invalid Bitcoin-only exclusion allocation');
		key(allocation.internalKey ?? Buffer.alloc(0));
		template.outputs[allocation.outputIndex] = {
			internalKey: Buffer.from(allocation.internalKey!),
			bip32Derivation: [],
			trBip32Derivation: [],
			tapscriptSibling: tapsend.allocationTapscriptSibling(allocation)
		};
		noAssetIndexes.add(allocation.outputIndex);
	}
	for (let i = plan.outputs.length; i < finalTx.txOut.length; i++) {
		const script = finalTx.txOut[i].pkScript;
		if (
			script.length === 34 &&
			script[0] === 0x51 &&
			script[1] === 0x20 &&
			!noAssetIndexes.has(i)
		)
			fail('unknown Taproot fee-change output');
	}
	template.tx = finalTx;
	tapsend.validateAnchorOutputs(template, packets);
	const block = options.block ?? {
		header: {
			version: 0,
			prevBlock: Buffer.alloc(32),
			merkleRoot: proof.txid(finalTx),
			timestamp: 0,
			bits: 0,
			nonce: 0
		},
		height: 0,
		transactions: [finalTx],
		txIndex: 0
	};
	const histories = new Map(
		plan.provenance.map((file) => {
			const p = proof.decodeProof(
				file.proofs[file.proofs.length - 1].proofBytes
			);
			return [identity(p), file] as const;
		})
	);
	const outputs: InteractiveAssetAnchoringResult['outputs'] = [];
	for (const packet of packets) {
		const files = packet.inputs.map(
			(v) =>
				histories.get(
					`${hex(v.prevId.outPoint.hash)}:${v.prevId.outPoint.index}:${hex(
						v.prevId.id
					)}:${hex(v.prevId.scriptKey)}`
				) ?? fail('missing input provenance')
		);
		for (let outIndex = 0; outIndex < packet.outputs.length; outIndex++) {
			const output = packet.outputs[outIndex],
				spec = plan.outputs[output.anchorOutputIndex];
			const p = tapsend.createProofSuffixCustom(
				{
					finalTx,
					template,
					block,
					vPkt: packet,
					outputCommitments: commitments,
					outIndex,
					allPackets: packets,
					additionalInputs: files.slice(1),
					noSTXOProofs: !plan.terms.stxo
				},
				tapsend.nonAssetExclusionProofs(noAssets)
			);
			const file = proof.decodeFile(proof.encodeFile(files[0]));
			proof.appendProof(file, p);
			outputs.push({
				owner: spec.owner,
				role: spec.role,
				proof: p,
				provenance: file
			});
		}
	}
	return {
		groupProofs: (plan.groupProofs ?? []).map((file) =>
			proof.decodeFile(proof.encodeFile(file))
		),
		packets,
		outputs,
		fundingOutputs: outputs
			.filter((o) => o.role === 'funding')
			.map((o) => ({
				assetId: asset.assetId(o.proof.asset),
				amount: o.proof.asset.amount,
				proof: o.proof
			}))
	};
}
