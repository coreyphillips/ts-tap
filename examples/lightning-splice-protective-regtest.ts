// Explicitly authorized regtest outputs exercise the beneficiary's Bitcoin and asset branches.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as ecc from '@bitcoinerlab/secp256k1';
import { Block, networks, payments, script, Transaction } from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	commitment,
	encoding,
	keys,
	proof,
	tapchannel,
	tapsend,
	tapscript
} from 'ts-tap';
import { bitcoin } from './helpers';

const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
const pub = (secret: Buffer): Buffer =>
	Buffer.from(ecc.pointFromScalar(secret, true)!);
const bitcoinKey = (secret: Buffer, root: Buffer): Buffer => {
	const key = pub(secret);
	return Buffer.from(
		ecc.privateAdd(
			key[0] === 3 ? ecc.privateNegate(secret) : secret,
			encoding.taggedHash('TapTweak', Buffer.concat([key.subarray(1), root]))
		)!
	);
};
const sign = (hash: Buffer, secret: Buffer): Buffer =>
	Buffer.from(ecc.signSchnorr(hash, secret));
const point = (tx: Transaction, index = 0): string => tx.getId() + ':' + index;
const decode = (tx: Transaction): proof.MsgTx => proof.decodeTx(tx.toBuffer());

async function confirmed(tx: Transaction): Promise<proof.AnchorBlock> {
	const hashes = await bitcoin<string[]>('generatetoaddress', [
		1,
		await bitcoin<string>('getnewaddress')
	]);
	const raw = await bitcoin<string>('getblock', [hashes[0], 0], '');
	const block = Block.fromHex(raw);
	const txIndex = block.transactions!.findIndex(
		(t) => t.getId() === tx.getId()
	);
	assert(txIndex >= 0);
	const best = await bitcoin<{ height: number; confirmations: number }>(
		'getblockheader',
		[hashes[0]],
		''
	);
	assert(best.confirmations >= 1);
	return {
		height: best.height,
		header: proof.decodeBlockHeader(block.toBuffer(true)),
		txIndex,
		transactions: block.transactions!.map(decode)
	};
}
async function submit(tx: Transaction): Promise<proof.AnchorBlock> {
	const [accept] = await bitcoin<
		{ allowed: boolean; 'reject-reason'?: string }[]
	>('testmempoolaccept', [[tx.toHex()]], '');
	assert(accept.allowed, accept['reject-reason']);
	assert.equal(
		await bitcoin<string>('sendrawtransaction', [tx.toHex()], ''),
		tx.getId()
	);
	return confirmed(tx);
}
const verify: proof.VerifierContext = {
	async headerVerifier(header, height) {
		assert.equal(
			await bitcoin('getblockhash', [height], ''),
			display(proof.blockHash(header))
		);
	},
	async groupVerifier() {
		throw Error('Unexpected group issuance');
	},
	activationHeight: 1,
	chainLookup: {
		currentHeight: () => bitcoin<number>('getblockcount', [], ''),
		async txBlockHeight(hash) {
			const t = await bitcoin<{ blockhash: string }>(
				'getrawtransaction',
				[display(hash), true],
				''
			);
			return (
				await bitcoin<{ height: number }>('getblockheader', [t.blockhash], '')
			).height;
		},
		async meanBlockTimestamp(height) {
			const hash = await bitcoin<string>('getblockhash', [height], '');
			return (
				await bitcoin<{ mediantime: number }>('getblockheader', [hash], '')
			).mediantime;
		}
	}
};
type Leaf = { script: Buffer; leafVersion: number; controlBlock: Buffer };
const balanceTree = (
	native.script as unknown as {
		buildTaprootToLocalOutput(
			revoke: Buffer,
			delay: Buffer,
			blocks: number,
			network: typeof networks.regtest,
			format: 'final' | { finalLeaf: { script: Buffer; leafVersion: number } }
		): { output: Buffer; delay: Leaf; revoke: Leaf };
	}
).buildTaprootToLocalOutput;
const channel = native.channel as unknown as {
	assetPayoutRevocationKey(
		scope: {
			channelId: string;
			fundingTxid: string;
			fundingOutputIndex: number;
			stateNumber: string;
			revocationPubkey: Buffer;
		},
		assetId: string
	): Buffer;
};
interface Source {
	tx: Transaction;
	file: proof.File;
	signBitcoin(tx: Transaction): Buffer[];
	virtualKey: Buffer;
	signVirtual(hash: Buffer): Buffer[];
	virtualLeaf?: Buffer;
}
/** Transfer the entire issuance and retain independently verifiable proof material. */
async function advance(
	source: Source,
	nextInternal: Buffer,
	nextVirtual: Buffer,
	leaves?: Leaf[]
): Promise<{
	tx: Transaction;
	file: proof.File;
	root: commitment.TapCommitment;
	height: number;
}> {
	const value = source.tx.outs[0].value - 700;
	const prepare = tapchannel.prepareAssetSweep({
		proofs: [proof.fileLastProof(source.file)],
		chainParamsHrp: 'taprt',
		internalKey: nextInternal,
		genScriptKey: () => ({ pubKey: nextVirtual }),
		outputIndex: 0,
		bitcoinValue: BigInt(value),
		lockTime: 0n,
		relativeLockTime: 0n,
		stxo: true,
		spender: true
	});
	if (leaves) {
		prepare.allocation.nonAssetLeaves = leaves;
		const sibling = tapsend.allocationTapscriptSibling(prepare.allocation);
		for (const packet of prepare.packets)
			packet.outputs[0].anchorOutputTapscriptSibling = sibling;
	}
	for (const packet of prepare.packets) {
		const request = tapchannel.virtualSigningRequest(
			packet,
			0,
			source.virtualKey,
			0,
			source.virtualLeaf
		);
		const [signature, ...stack] = source.signVirtual(request.sigHash);
		tapchannel.setPacketWitnesses(packet, [
			[tapchannel.signatureWitness(request, signature), ...stack]
		]);
	}
	const sweep = tapchannel.commitAssetSweep(prepare);
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(source.tx.getHash(), 0, 0);
	tx.addOutput(sweep.pkScript, value);
	tx.setWitness(0, source.signBitcoin(tx));
	const block = await submit(tx);
	const [suffix] = tapchannel.finalizeAssetSweep(sweep, decode(tx), block);
	const file = proof.decodeFile(proof.encodeFile(source.file));
	proof.appendProof(file, suffix);
	const checked = await proof.verifyFile(file, verify);
	assert.equal(checked.asset.amount, 37n);
	assert.deepEqual(checked.outPoint, { hash: tx.getHash(), index: 0 });
	return {
		tx,
		file,
		root: sweep.outputCommitments.get(0)!,
		height: block.height
	};
}
function owned(
	tx: Transaction,
	file: proof.File,
	anchor: Buffer,
	root: commitment.TapCommitment,
	virtual: Buffer
): Source {
	const key = bitcoinKey(anchor, root.tapscriptRoot());
	assert.deepEqual(pub(key).subarray(1), tx.outs[0].script.subarray(2));
	return {
		tx,
		file,
		virtualKey: pub(virtual),
		signVirtual: (digest) => [sign(digest, virtual)],
		signBitcoin: (spend) => [
			sign(
				spend.hashForWitnessV1(0, [tx.outs[0].script], [tx.outs[0].value], 0),
				key
			)
		]
	};
}
async function exercise(
	branch: 'parent' | 'candidate'
): Promise<Record<string, string | number>> {
	const issuer = randomBytes(32),
		anchor = randomBytes(32),
		virtual = randomBytes(32);
	const faucet = payments.p2wpkh({
		pubkey: pub(issuer),
		network: networks.regtest
	});
	const faucetId = await bitcoin<string>('sendtoaddress', [
		faucet.address!,
		0.002
	]);
	const faucetTx = Transaction.fromHex(
		await bitcoin<string>('getrawtransaction', [faucetId, false], '')
	);
	const index = faucetTx.outs.findIndex((o) => o.script.equals(faucet.output!));
	assert(index >= 0);
	await confirmed(faucetTx);
	const genesis = {
		firstPrevOut: { hash: faucetTx.getHash(), index },
		tag: 'splice recovery ' + branch,
		metaHash: Buffer.alloc(32),
		outputIndex: 0,
		type: asset.AssetType.Normal
	};
	const issuance: asset.Asset = {
		version: 1,
		genesis,
		amount: 37n,
		lockTime: 0n,
		relativeLockTime: 0n,
		prevWitnesses: [{ prevId: { ...asset.ZERO_PREV_ID }, txWitness: [] }],
		scriptVersion: 0,
		scriptKey: pub(virtual),
		unknownOddTypes: []
	};
	const mintRoot = commitment.TapCommitment.fromAssets(
		commitment.TapCommitmentVersion.V2,
		[issuance]
	);
	const out = {
		outputIndex: 0,
		internalKey: pub(anchor),
		commitment: mintRoot
	};
	const mint = new Transaction();
	mint.version = 2;
	mint.addInput(faucetTx.getHash(), index);
	mint.addOutput(
		tapscript.computeTaprootScript(proof.anchorOutputKey(out).subarray(1)),
		faucetTx.outs[index].value - 700
	);
	const fundingHash = mint.hashForWitnessV0(
		0,
		payments.p2pkh({ pubkey: pub(issuer) }).output!,
		faucetTx.outs[index].value,
		1
	);
	mint.setWitness(0, [
		script.signature.encode(Buffer.from(ecc.sign(fundingHash, issuer)), 1),
		pub(issuer)
	]);
	const mintBlock = await submit(mint);
	const genesisProof = proof.createMintingProofs({
		block: mintBlock,
		anchorTx: decode(mint),
		outputs: [out],
		outputIndex: 0
	})[0];
	const file = proof.newFile(0, [genesisProof]);
	await proof.verifyFile(file, verify);
	let funding = owned(mint, file, anchor, mintRoot, virtual);
	if (branch === 'candidate') {
		const next = await advance(funding, pub(anchor), pub(virtual));
		funding = owned(next.tx, next.file, anchor, next.root, virtual);
	}
	const channelId = randomBytes(32);
	const remedy = randomBytes(32),
		delayed = randomBytes(32),
		owner = randomBytes(32);
	const assetId = asset.assetId(issuance);
	const scope = {
		channelId: channelId.toString('hex'),
		fundingTxid: funding.tx.getId(),
		fundingOutputIndex: 0,
		stateNumber: '1',
		revocationPubkey: pub(remedy)
	};
	const fields = Buffer.alloc(12);
	fields.writeBigUInt64BE(1n, 4);
	const tweak = encoding.taggedHash(
		'Beignet/AssetPayoutRevocation/v1',
		Buffer.concat([
			pub(remedy),
			channelId,
			Buffer.from(scope.fundingTxid, 'hex'),
			fields,
			assetId
		])
	);
	const virtualRemedy = Buffer.from(ecc.privateAdd(remedy, tweak)!);
	assert.deepEqual(
		pub(virtualRemedy),
		channel.assetPayoutRevocationKey(scope, assetId.toString('hex'))
	);
	const virtualTree = tapchannel.createScriptTree(
		keys.TAPROOT_NUMS_KEY,
		[pub(owner), pub(virtualRemedy)].map((key) => ({
			leafVersion: 0xc0,
			script: Buffer.concat([Buffer.of(32), key.subarray(1), Buffer.of(0xac)])
		}))
	);
	const bare = balanceTree(
		pub(remedy),
		pub(delayed),
		12,
		networks.regtest,
		'final'
	);
	const outputKey = Buffer.concat([
		Buffer.of(2),
		virtualTree.taprootKey.subarray(1)
	]);
	const protectedOutput = await advance(
		funding,
		keys.TAPROOT_NUMS_KEY,
		outputKey,
		[bare.delay, bare.revoke]
	);
	const tree = balanceTree(pub(remedy), pub(delayed), 12, networks.regtest, {
		finalLeaf: protectedOutput.root.tapLeaf()
	});
	assert.deepEqual(tree.output, protectedOutput.tx.outs[0].script);
	const virtualLeaf = virtualTree.leaves[1].script;
	const recoverySource: Source = {
		tx: protectedOutput.tx,
		file: protectedOutput.file,
		virtualKey: pub(virtualRemedy),
		virtualLeaf,
		signVirtual: (hash) => [
			sign(hash, virtualRemedy),
			virtualLeaf,
			virtualTree.controlBlocks[1]
		],
		signBitcoin: (tx) => [
			sign(
				tx.hashForWitnessV1(
					0,
					[tree.output],
					[protectedOutput.tx.outs[0].value],
					0,
					tapscript.tapLeafHash(tree.revoke.leafVersion, tree.revoke.script)
				),
				remedy
			),
			tree.revoke.script,
			tree.revoke.controlBlock
		]
	};
	const ownerAnchor = randomBytes(32),
		ownerVirtual = randomBytes(32);
	const recovered = await advance(
		recoverySource,
		pub(ownerAnchor),
		pub(ownerVirtual)
	);
	const later = await advance(
		owned(
			recovered.tx,
			recovered.file,
			ownerAnchor,
			recovered.root,
			ownerVirtual
		),
		pub(anchor),
		pub(virtual)
	);
	for (const [parent, spend] of [
		[funding.tx, protectedOutput.tx],
		[protectedOutput.tx, recovered.tx],
		[recovered.tx, later.tx]
	]) {
		const raw = Transaction.fromHex(
			await bitcoin<string>('getrawtransaction', [spend.getId(), false], '')
		);
		assert.deepEqual(raw.ins[0].hash, parent.getHash());
		assert.equal(raw.ins[0].index, 0);
		assert.equal(await bitcoin('gettxout', [parent.getId(), 0], ''), null);
	}
	const live = await bitcoin<{ confirmations: number }>(
		'gettxout',
		[later.tx.getId(), 0],
		''
	);
	assert(live.confirmations >= 1);
	return {
		branch,
		issuanceId: assetId.toString('hex'),
		units: 37,
		originalFunding: point(mint),
		selectedFunding: point(funding.tx),
		protectedOutput: point(protectedOutput.tx),
		protectedHeight: protectedOutput.height,
		beneficiaryPayout: point(recovered.tx),
		payoutSats: recovered.tx.outs[0].value,
		payoutHeight: recovered.height,
		laterSpend: point(later.tx),
		laterHeight: later.height,
		verifiedProofEntries: later.file.proofs.length,
		proofFileSha256: encoding
			.sha256(proof.encodeFile(later.file))
			.toString('hex')
	};
}
async function main(): Promise<void> {
	assert.equal(
		typeof channel.assetPayoutRevocationKey,
		'function',
		'Requires the channel recovery profile'
	);
	assert.equal(typeof balanceTree, 'function');
	assert.equal(
		(await bitcoin<{ chain: string }>('getblockchaininfo', [], '')).chain,
		'regtest'
	);
	const results = [];
	for (const branch of ['parent', 'candidate'] as const)
		results.push(await exercise(branch));
	console.log(
		JSON.stringify(
			{ fixture: 'authorized synthetic protective outputs', results },
			null,
			2
		)
	);
}
main().catch((error: Error) => {
	console.error(error.message);
	process.exitCode = 1;
});
