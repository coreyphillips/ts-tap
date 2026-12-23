import { Transaction } from 'bitcoinjs-lib';
import {
	asset,
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tappsbt,
	tapscript,
	tapsend
} from 'ts-tap';
import { scripts, type IAssetOpeningHtlcPayout } from './lightning-engine';
import { type UpdateScripts } from './lightning-dual-update-holder';
import {
	fundingFiles,
	hex,
	isP2wpkh,
	ownedScript,
	point
} from './lightning-dual-funding-data';
import {
	confirmedPayoutHistories,
	lineageFunding
} from './lightning-dual-payout-history';
import { type DualRecoveryLocator } from './lightning-dual-backup';
import { type AssetLightningWallet } from './lightning-service';
import { type PendingPayout } from './lightning-dual-payout';

type Context = IAssetOpeningHtlcPayout;
const coreTx = (tx: Transaction): proof.MsgTx => proof.decodeTx(tx.toBuffer());
const outpointMatches = (
	input: Transaction['ins'][number] | undefined,
	parent: Transaction,
	index: number
): boolean =>
	!!input && input.index === index && input.hash.equals(parent.getHash());

/**
 * A claim the engine's fee wallet pays: its coins follow the HTLC input as
 * named, unsigned (the wallet signs them once the host returns), the carrier
 * stays whole in output 0 and output 1 is the wallet's change. Coins and
 * change are P2WPKH only: a P2TR coin could be one of the wallet's asset
 * anchors, and a P2TR change would owe an exclusion proof this sweep never
 * makes. The engine signs the HTLC input over every prevout's script and
 * value, so a coin that is not as declared only makes the claim invalid.
 */
function sponsoredShape(
	transaction: Transaction,
	feeInputs: NonNullable<Context['feeInputs']>,
	carrier: number
): boolean {
	if (
		!Array.isArray(feeInputs) ||
		!feeInputs.length ||
		transaction.ins.length !== 1 + feeInputs.length ||
		new Set(transaction.ins.map(point)).size !== transaction.ins.length ||
		transaction.outs.length !== 2 ||
		transaction.outs[0].value !== carrier ||
		!isP2wpkh(transaction.outs[1].script)
	)
		return false;
	let coins = 0n;
	for (const [n, coin] of feeInputs.entries()) {
		const input = transaction.ins[n + 1];
		if (
			!input.hash.equals(coin.hash) ||
			input.index !== coin.index ||
			input.sequence !== coin.sequence ||
			input.script.length ||
			input.witness.length ||
			!isP2wpkh(coin.script) ||
			typeof coin.value !== 'bigint' ||
			coin.value <= 0n
		)
			return false;
		coins += coin.value;
	}
	return BigInt(transaction.outs[1].value) < coins;
}

/**
 * A kept payout of two inputs or more answers only the claim it was built
 * for: the same inputs in order, the same outputs but output 0's script,
 * which the host sets.
 */
const sameClaim = (saved: Transaction, given: Transaction): boolean =>
	saved.ins.length === given.ins.length &&
	saved.ins.every(
		(input, n): boolean =>
			point(input) === point(given.ins[n]) &&
			input.sequence === given.ins[n].sequence
	) &&
	saved.outs.length === given.outs.length &&
	saved.outs.every(
		(output, n): boolean =>
			output.value === given.outs[n].value &&
			(n === 0 || output.script.equals(given.outs[n].script))
	);

function witnessSignature(
	ctx: Context,
	stage: 'commitment' | 'second-level',
	packet: tappsbt.VPacket,
	key: Buffer,
	script?: Buffer,
	hashType = 0
): Buffer {
	const vin = packet.inputs[0],
		output = packet.outputs[0]?.asset;
	if (packet.inputs.length !== 1 || packet.outputs.length !== 1 || !output)
		throw Error('Expected a single complete HTLC asset transfer');
	const input = tapsend.inputAsset(vin);
	const { tx, inputTree } = tapscript.virtualTx(
		output,
		tapscript.newInputSet([{ prevId: vin.prevId, asset: input }])
	);
	if (
		inputTree.root().nodeSum() !== input.amount ||
		tx.txOut[0].value !== input.amount
	)
		throw Error('HTLC virtual transfer changes the signed issuance amount');
	const req = tapchannel.virtualSigningRequest(
		packet,
		0,
		key,
		hashType,
		script
	);
	const signature = ctx.signVirtual({
		assetId: hex(req.assetId),
		stage,
		inputRoot: inputTree.root().nodeHash(),
		outputRoot: tx.txOut[0].pkScript.subarray(2),
		lockTime: Number(output.lockTime),
		sequence: Number(output.relativeLockTime)
	});
	return tapchannel.signatureWitness(req, signature);
}

/**
 * The claim's coordinates, each checked against the commitment, the
 * locator and the template. `conversion` (#2151 T5b3): the commitment
 * spends a conversion era's funding, which that era's locator names as its
 * `openingOutpoint`, so the engine's candidate, the channel's opening, is
 * not checked against it here; the funding wallet checked the candidate
 * by the era. Every other check stands, and an opening's claim keeps this
 * one.
 */
function coordinates(
	ctx: Context,
	owner: DualRecoveryLocator,
	conversion = false
): {
	offered: boolean;
	child: boolean;
	spendingChild: boolean;
	second: Transaction;
	pairedIndex: number;
} {
	const {
		commitment,
		htlc,
		keys,
		secondLevelTemplate: template,
		holder,
		kind,
		parent,
		transaction
	} = ctx;
	const opening = Transaction.fromHex(ctx.candidate.fundingTxHex);
	const funding = commitment.ins[0];
	const local = holder === 'local',
		offered = local === (htlc.offeredBy === 'local');
	const child =
		kind === 'htlc_second_level_success' ||
		kind === 'htlc_second_level_timeout';
	const spendingChild =
		kind === 'second_level_delayed' || kind === 'second_level_revocation';
	if (
		ctx.walletGeneration !== 5 ||
		owner.walletGeneration !== 5 ||
		ctx.candidate.channelId !== owner.channelId ||
		ctx.virtualPayout.channelId !== owner.channelId ||
		(!conversion &&
			opening.getId() + ':' + ctx.candidate.fundingOutputIndex !==
				owner.openingOutpoint) ||
		!opening.outs[ctx.candidate.fundingOutputIndex] ||
		commitment.ins.length !== 1 ||
		point(funding) !==
			ctx.virtualPayout.fundingTxid +
				':' +
				ctx.virtualPayout.fundingOutputIndex ||
		!keys.revocationPubkey.equals(ctx.virtualPayout.revocationPubkey) ||
		!commitment.outs[ctx.commitmentOutputIndex] ||
		!parent.outs[ctx.outputIndex] ||
		!outpointMatches(transaction.ins[0], parent, ctx.outputIndex) ||
		template.ins.length !== 1 ||
		!outpointMatches(template.ins[0], commitment, ctx.commitmentOutputIndex) ||
		template.version !== 2 ||
		template.ins[0].sequence !== 1 ||
		template.locktime !== (offered ? htlc.cltvExpiry : 0) ||
		template.outs.length !== 1 ||
		template.outs[0].value !==
			commitment.outs[ctx.commitmentOutputIndex].value ||
		(!spendingChild &&
			(ctx.outputIndex !== ctx.commitmentOutputIndex ||
				parent.getId() !== commitment.getId())) ||
		(spendingChild &&
			!outpointMatches(
				parent.ins[ctx.outputIndex],
				commitment,
				ctx.commitmentOutputIndex
			)) ||
		// The engine pays no child's fee from its wallet through the host.
		(child && ctx.feeInputs !== undefined) ||
		(!child &&
			(ctx.feeInputs === undefined
				? transaction.ins.length !== 1 ||
					transaction.outs.length !== 1 ||
					transaction.outs[0].value < 330 ||
					transaction.outs[0].value > parent.outs[ctx.outputIndex].value
				: !sponsoredShape(
						transaction,
						ctx.feeInputs,
						parent.outs[ctx.outputIndex].value
					)))
	)
		throw Error('Invalid HTLC recovery funding, input or output');
	if (
		(holder !== 'local' && holder !== 'remote') ||
		(htlc.offeredBy !== 'local' && htlc.offeredBy !== 'peer') ||
		!(local
			? kind === 'second_level_delayed' ||
				kind ===
					(offered ? 'htlc_second_level_timeout' : 'htlc_second_level_success')
			: kind === 'htlc_revocation' ||
				kind === 'second_level_revocation' ||
				kind === (offered ? 'htlc_success' : 'htlc_timeout'))
	)
		throw Error('Unrecognized HTLC holder or spend branch');
	const second = child ? transaction : parent;
	const pairedIndex = spendingChild ? ctx.outputIndex : 0;
	if (
		(child || spendingChild) &&
		(second.version !== template.version ||
			second.locktime !== template.locktime ||
			second.ins[pairedIndex].sequence !== template.ins[0].sequence ||
			!second.ins[pairedIndex].witness.length ||
			!second.outs[pairedIndex]?.script.equals(template.outs[0].script) ||
			second.outs[pairedIndex].value !== template.outs[0].value)
	)
		throw Error(
			'Sponsored HTLC transaction differs from its presigned input and output'
		);
	return { offered, child, spendingChild, second, pairedIndex };
}

function paymentPreimage(
	ctx: Context,
	signedChild?: Transaction,
	pairedIndex = 0
): Buffer {
	const candidates = [
		ctx.preimage,
		...(signedChild?.ins[pairedIndex].witness ?? [])
	];
	const value = candidates.find(
		(b) => b?.length === 32 && encoding.sha256(b).equals(ctx.htlc.paymentHash)
	);
	if (!value) throw Error('A valid HTLC payment preimage is required');
	return value;
}

/** Build the virtual transfer to the exact presigned child and validate each peer signature. */
function secondLevel(
	ctx: Context,
	selected: tapchannelmsg.AssetOutput[],
	tree: tapchannel.ScriptTree,
	childTree: tapchannel.ScriptTree,
	offered: boolean,
	second: Transaction,
	pairedIndex: number
): tapchannel.PreparedSecondLevel {
	const { keys, htlc, kind } = ctx,
		prepared = tapchannel.prepareSecondLevelHtlc({
			assets: selected,
			commitTx: coreTx(ctx.commitment),
			htlcIndex: htlc.id,
			tree: childTree,
			bitcoinValue: BigInt(second.outs[pairedIndex].value),
			sequence: second.ins[pairedIndex].sequence,
			lockTime: second.locktime,
			chainParamsHrp: 'taprt',
			stxo: true,
			spender: true
		});
	if (
		!tapsend
			.allocationFinalPkScript(prepared.allocation)
			.equals(second.outs[pairedIndex].script)
	)
		throw Error('Invalid second-level asset carrier');
	const leafIndex = offered ? 1 : 0,
		leaf = tree.leaves[leafIndex];
	const peer =
		ctx.peerHtlcSignatures &&
		tapchannelmsg.decodeHtlcPartialSigs(ctx.peerHtlcSignatures)[
			ctx.childSignatureIndex
		];
	for (const packet of prepared.packets) {
		if (kind === 'second_level_revocation') {
			tapchannel.setPacketWitnesses(packet, [
				[witnessSignature(ctx, 'commitment', packet, tree.taprootKey)]
			]);
			continue;
		}
		const request = tapchannel.virtualSigningRequest(
			packet,
			0,
			keys.remoteHtlcPubkey,
			0x83,
			leaf.script
		);
		const matches = peer?.filter((s) => s.assetId.equals(request.assetId));
		if (!matches || matches.length !== 1)
			throw Error('Missing verified peer signature for the HTLC issuance');
		tapchannel.verifyAssetSignature(request, matches[0]);
		const stack = [
			tapchannel.signatureWitness(request, matches[0].signature),
			witnessSignature(
				ctx,
				'commitment',
				packet,
				keys.localHtlcPubkey,
				leaf.script,
				0x83
			)
		];
		if (!offered) stack.push(paymentPreimage(ctx, second, pairedIndex));
		stack.push(leaf.script, tree.controlBlocks[leafIndex]);
		tapchannel.setPacketWitnesses(packet, [stack]);
	}
	return prepared;
}

export async function recoverHtlcPayout(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: Context,
	owner: DualRecoveryLocator,
	active: () => boolean,
	conversion = false
): Promise<Transaction> {
	const c = coordinates(ctx, owner, conversion);
	if (
		wallet.network !== 'regtest' ||
		!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(owner.payout)))
	)
		throw Error('Unknown original HTLC recovery wallet');
	const { keys, htlc, kind, commitment, parent, transaction } = ctx;
	const port = scripts() as unknown as UpdateScripts;
	const args = [
		keys.revocationPubkey,
		keys.localHtlcPubkey,
		keys.remoteHtlcPubkey,
		htlc.paymentHash
	] as const;
	const base = c.offered
		? port.buildTaprootOfferedHtlcOutput(...args, undefined, 'final')
		: port.buildTaprootReceivedHtlcOutput(
				...args,
				htlc.cltvExpiry,
				undefined,
				'final'
			);
	const tree = tapchannel.tweakHtlcTree(
		tapchannel.createScriptTree(keys.revocationPubkey, [
			base.success,
			base.timeout
		]),
		htlc.id
	);
	const delayed = port.buildTaprootSecondLevelOutput(
		keys.revocationPubkey,
		keys.localDelayedPubkey,
		ctx.toSelfDelay,
		undefined,
		'final'
	);
	const childTree = tapchannel.createScriptTree(keys.revocationPubkey, [
		delayed.delay
	]);
	const observed = coreTx(commitment),
		block = await tapgarden.buriedBlock(wallet.chain, observed, 1);
	const verified = tapchannel.reanchorCommitment(
		tapchannelmsg.decodeCommitment(ctx.exitProofs),
		observed,
		block
	);
	const selected = (
		c.offered ? verified.outgoingHtlcAssets : verified.incomingHtlcAssets
	).get(htlc.id);
	const agreed = new Map(htlc.allocations.map((a) => [a.assetId, a.units]));
	if (
		!verified.stxo ||
		!verified.spender ||
		!selected?.length ||
		selected.length !== agreed.size ||
		agreed.size !== htlc.allocations.length ||
		selected.some(
			(o) =>
				!o.proof.asset.scriptKey
					.subarray(1)
					.equals(tree.taprootKey.subarray(1)) ||
				o.proof.inclusionProof.outputIndex !== ctx.commitmentOutputIndex ||
				agreed.get(hex(o.assetId)) !== o.amount
		)
	)
		throw Error('HTLC recovery differs from its signed asset allocations');
	// A payout record's lineage tail names the era its receipt gate reads
	// (#2151 T5b2), so a lineage that ends anywhere but at the funding the
	// commitment spends is refused before the record is written.
	let tail: string | undefined;
	try {
		tail = lineageFunding(ctx.fundingLineage);
	} catch {
		tail = '';
	}
	if (tail !== undefined && tail !== point(commitment.ins[0]))
		throw Error('Invalid HTLC recovery funding, input or output');
	const histories = await confirmedPayoutHistories(
		wallet,
		fundingFiles(ctx.fundingProofs).files,
		commitment.ins[0],
		selected,
		1,
		true,
		owner.openingOutpoint,
		ctx.fundingLineage,
		// A conversion era's locator names the era's own funding, and the
		// engine's lineage starts at the conversion's parent: an issuance a
		// child's splice brought in holds no proof at the era's funding, so
		// the walk takes the era's own record edge as verified (#2151 T5b4a).
		conversion
	);
	const payoutKey =
		'dual-opening/payout/' +
		owner.channelId +
		'/' +
		parent.getId() +
		'/' +
		ctx.outputIndex;
	const held = store.transaction((tx) => tx.get(payoutKey));
	if (held && !c.child) {
		const saved = Transaction.fromHex(
			(JSON.parse(held) as PendingPayout).transaction
		);
		// One kept payout an outpoint until the engine retires it. A one-input
		// payout answers a claim of the outpoint with its sequence and locktime,
		// whatever fee inputs it carries: the engine still accepts it.
		if (
			!outpointMatches(saved.ins[0], parent, ctx.outputIndex) ||
			saved.ins[0].sequence !== transaction.ins[0].sequence ||
			saved.locktime !== transaction.locktime ||
			(saved.ins.length !== 1 && !sameClaim(saved, transaction))
		)
			throw Error('Stored HTLC sweep differs from the observed spend');
		// Its receipt stored the wallet's signatures; the engine has the wallet
		// sign again over the payout it is handed.
		for (let n = 1; n < saved.ins.length; n++) saved.setWitness(n, []);
		return saved;
	}
	if (
		!(await wallet.chain.isAnchorUnspent(
			{ hash: parent.getHash(), index: ctx.outputIndex },
			parent.outs[ctx.outputIndex].script
		))
	)
		throw Error('HTLC output is already spent');
	let sources = selected.map((o) => o.proof);
	if (c.child || c.spendingChild) {
		const prepared = secondLevel(
			ctx,
			selected,
			tree,
			childTree,
			c.offered,
			c.second,
			c.pairedIndex
		);
		const actual = coreTx(c.second),
			actualBlock = c.spendingChild
				? await tapgarden.buriedBlock(wallet.chain, actual, 1)
				: proof.placeholderBlock(actual);
		const extras =
			wallet.anchor
				.noAssetAllocations?.(actual)
				.filter((o) => o.outputIndex !== c.pairedIndex) ?? [];
		sources = tapchannel.finalizeSecondLevelHtlc(
			prepared,
			actual,
			actualBlock,
			extras
		);
		for (const source of sources) {
			const history = histories.get(hex(asset.assetId(source.asset)))!;
			proof.appendProof(history, source);
			if (c.spendingChild)
				await proof.verifyFile(history, wallet.freighter.verifierContext());
		}
		if (c.child) {
			if (!active()) throw Error('HTLC recovery wallet stopped');
			const key =
				'dual-opening/htlc-child/' + owner.channelId + '/' + c.second.getId();
			store.transaction((tx) =>
				tx.put(
					key,
					JSON.stringify({
						transaction: c.second.toHex(),
						files: [...histories.values()].map((f) =>
							proof.encodeFile(f).toString('base64')
						)
					})
				)
			);
			return c.second;
		}
	}
	const script = tapgarden.keyRecord(await wallet.keys.deriveNextKey(212)),
		anchor = tapgarden.keyRecord(await wallet.keys.deriveNextKey(212));
	const seq = transaction.ins[0].sequence;
	const sweep = tapchannel.prepareAssetSweep({
		proofs: sources,
		chainParamsHrp: 'taprt',
		internalKey: tapgarden.keyFromRecord(anchor).pubKey,
		genScriptKey: () => ({ pubKey: ownedScript(script) }),
		outputIndex: 0,
		bitcoinValue: BigInt(transaction.outs[0].value),
		lockTime: BigInt(transaction.locktime),
		relativeLockTime: BigInt(seq < 0x80000000 ? seq : 0),
		stxo: true,
		spender: true
	});
	const stage = c.spendingChild ? 'second-level' : 'commitment',
		spendTree = c.spendingChild
			? tapchannel.tweakHtlcTree(childTree, htlc.id)
			: tree;
	const penalty =
			kind === 'htlc_revocation' || kind === 'second_level_revocation',
		leafIndex = kind === 'htlc_timeout' ? 1 : 0;
	const leaf = penalty ? undefined : spendTree.leaves[leafIndex];
	const publicKey = penalty
		? spendTree.taprootKey
		: c.spendingChild
			? keys.localDelayedPubkey
			: keys.remoteHtlcPubkey;
	for (const packet of sweep.packets) {
		const stack = [
			witnessSignature(ctx, stage, packet, publicKey, leaf?.script)
		];
		if (kind === 'htlc_success') stack.push(paymentPreimage(ctx));
		if (leaf) stack.push(leaf.script, spendTree.controlBlocks[leafIndex]);
		tapchannel.setPacketWitnesses(packet, [stack]);
	}
	const committed = tapchannel.commitAssetSweep(sweep);
	transaction.outs[0].script = committed.pkScript;
	if (!active()) throw Error('HTLC recovery wallet stopped');
	transaction.setWitness(0, ctx.signSweep(transaction));
	if (!transaction.ins[0].witness.length)
		throw Error('Missing HTLC sweep witness');
	const signed = coreTx(transaction);
	const suffixes = tapchannel.finalizeAssetSweep(
		committed,
		signed,
		proof.placeholderBlock(signed)
	);
	const pending: PendingPayout = {
		...(ctx.fundingLineage?.length && { fundingLineage: ctx.fundingLineage }),
		transaction: transaction.toHex(),
		script,
		anchor,
		files: suffixes.map((p) => {
			const f = histories.get(hex(asset.assetId(p.asset)))!;
			proof.appendProof(f, p);
			return proof.encodeFile(f).toString('base64');
		})
	};
	store.transaction((tx) => tx.put(payoutKey, JSON.stringify(pending)));
	return transaction;
}
