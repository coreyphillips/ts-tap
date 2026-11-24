import { assetId, AssetType, type OutPoint } from '../../src/asset';
import { ecc } from '../../src/crypto';
import { toPsbtKeyDescriptor } from '../../src/keychain';
import { signFundingOwnershipProof } from '../../src/lightning/funding-verify';
import * as proof from '../../src/proof';
import { keyFromRecord } from '../../src/tapgarden';
import * as psbt from '../../src/tappsbt';
import * as send from '../../src/tapsend';
import { TestKeys, newEnv } from './tapgarden_fixtures';

export const secret = (byte: number): Buffer => Buffer.alloc(32, byte);
export const pub = (byte: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(secret(byte), true)!);
export const sign = (digest: Buffer, byte: number): Buffer =>
	Buffer.from(ecc.signSchnorr(digest, secret(byte), Buffer.alloc(32)));

/** One mint split between two independent key rings with a confirmed history each. */
export async function fixture() {
	const env = newEnv({ activationHeight: 1 });
	const owners = [env.keys, new TestKeys(Buffer.alloc(32, 21))];
	await env.minter.queue({
		name: 'opening input',
		type: AssetType.Normal,
		amount: 1000n
	});
	const batch = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(batch.batchId);
	const [record] = await env.minter.listAssets();
	const history = proof.decodeFile(
		await env.minter.exportProof(
			Buffer.from(record.assetId, 'hex'),
			Buffer.from(record.scriptKey, 'hex')
		)
	);
	const genesis = proof.fileLastProof(history);
	const keys = await Promise.all(
		owners.map((owner) => owner.deriveNextKey(212))
	);
	const anchors = await Promise.all(
		owners.map((owner) => owner.deriveNextKey(212))
	);
	const derivations = keys.map((raw) => ({
		rawKey: toPsbtKeyDescriptor(raw),
		tweak: Buffer.alloc(0)
	}));
	const allocations = keys.map((key, i) => ({
		type: send.AllocationType.ToLocal,
		amount: i === 0 ? 600n : 400n,
		outputIndex: i,
		internalKey: anchors[i].pubKey,
		assetVersion: 1,
		genScriptKey: send.staticScriptKeyGen({
			pubKey: proof.taprootOutputKey(key.pubKey, Buffer.alloc(0)),
			tweakedScriptKey: derivations[i]
		})
	}));
	const [packet] = send.distributeCoins(
		[genesis],
		allocations,
		'taprt',
		true,
		psbt.VPacketVersion.V1
	);
	psbt.setInputAsset(packet, 0, genesis.asset, {
		rawKey: toPsbtKeyDescriptor(keyFromRecord(record.scriptKeyDescriptor!)),
		tweak: Buffer.alloc(0)
	});
	send.prepareOutputAssets(packet);
	await send.signVirtualTransaction(packet, env.keys);
	const commits = send.createOutputCommitments([packet], {
		noSTXOProofs: false,
		spenderLeaves: true
	});
	const template = send.prepareAnchoringTemplate([packet]);
	template.tx.txOut.forEach((out) => {
		out.value = 65000n;
	});
	send.updateTaprootOutputKeys(template, packet, commits);
	await env.wallet.broadcast(template.tx);
	const block = await env.chain.waitForConfirmation(template.tx);
	const context: proof.VerifierContext = {
		activationHeight: 1,
		chainLookup: env.chain,
		headerVerifier: env.chain.verifyHeader.bind(env.chain),
		groupVerifier: async () => {
			throw Error('Expected an ungrouped mint');
		}
	};
	const inputs = await Promise.all(
		owners.map(async (owner, i) => {
			const suffix = send.createProofSuffix({
				finalTx: template.tx,
				template,
				block,
				vPkt: packet,
				outputCommitments: commits,
				outIndex: i,
				noSTXOProofs: false
			});
			const provenance = proof.decodeFile(proof.encodeFile(history));
			proof.appendProof(provenance, suffix);
			await proof.verifyFile(provenance, context);
			const ownership = await signFundingOwnershipProof(suffix, {
				chainParamsHrp: 'taprt',
				signer: owner,
				scriptKeyDerivation: derivations[i]
			});
			return {
				owner: i === 0 ? ('initiator' as const) : ('acceptor' as const),
				serialId: BigInt(i),
				prevTx: template.tx,
				outputIndex: i,
				sequence: 0xfffffffd,
				assets: [{ ownership, provenance }]
			};
		})
	);
	const request = {
		chainParamsHrp: 'taprt' as const,
		attemptId: secret(31),
		termsDigest: secret(30),
		initiatorKey: pub(1).subarray(1),
		acceptorKey: pub(2).subarray(1),
		version: 2 as const,
		lockTime: 0,
		stxo: true,
		spender: true,
		balances: [
			{ assetId: assetId(genesis.asset), initiator: 410n, acceptor: 250n }
		],
		inputs,
		outputs: [
			{
				role: 'asset-change' as const,
				owner: 'acceptor' as const,
				serialId: 3n,
				value: 9000n,
				internalKey: pub(4),
				scriptKey: pub(5)
			},
			{
				role: 'funding' as const,
				serialId: 4n,
				value: 100000n,
				internalKey: pub(6)
			},
			{
				role: 'asset-change' as const,
				owner: 'initiator' as const,
				serialId: 6n,
				value: 19000n,
				internalKey: pub(7),
				scriptKey: pub(8)
			}
		]
	};
	const verification = {
		context,
		fetchProvenance: async () => {
			throw Error('History must be supplied by the contributing wallet');
		},
		isAnchorUnspent: async (p: OutPoint, script: Buffer) =>
			p.hash.equals(proof.txid(template.tx)) &&
			template.tx.txOut[p.index]?.pkScript.equals(script) === true
	};
	return { env, owners, keys, request, verification };
}
export const acknowledge = (digest: Buffer) => ({
	initiator: sign(digest, 1),
	acceptor: sign(digest, 2)
});
