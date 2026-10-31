import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import {
	asset,
	encoding,
	keychain,
	proof,
	tapchannel,
	tapchannelmsg as cmsg,
	tapgarden,
	tappsbt,
	tapsend
} from 'ts-tap';
import { newEnv } from './channel-fixtures';

bitcoin.initEccLib(ecc);
export const hash = (value: string | Buffer): Buffer =>
	encoding.sha256(typeof value === 'string' ? Buffer.from(value) : value);
export const keySet = (seed: number): Buffer[] =>
	Array.from({ length: 5 }, (_, index) =>
		hash(`native-asset-test:${seed}:${index}`)
	);
export const publicKey = (value: Buffer): Buffer =>
	native.crypto.getPublicKey(value);

export interface Fixture {
	env: ReturnType<typeof newEnv>;
	history: proof.File;
	fundingProof: proof.Proof;
	fundingRoot: Buffer;
	signedAnchor: proof.MsgTx;
	context: proof.VerifierContext;
	destinations: cmsg.AuxShutdownMsg[];
	stxo: boolean;
}
export const fixture = async (
	stxo: boolean,
	grouped = false
): Promise<Fixture> => {
	const env = newEnv(stxo ? { activationHeight: 1 } : {});
	await env.minter.queue({
		name: 'native-lightning-assets',
		type: asset.AssetType.Normal,
		amount: 1000n,
		...(grouped ? { newGroup: true } : {})
	});
	const minted = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(minted.batchId);
	const [owned] = await env.minter.listAssets();
	const history = proof.decodeFile(
		await env.minter.exportProof(
			Buffer.from(owned.assetId, 'hex'),
			Buffer.from(owned.scriptKey, 'hex')
		)
	);
	const initial = proof.fileLastProof(history);
	const funding = native.script.createTaprootFundingScript(
		publicKey(keySet(1)[0]),
		publicKey(keySet(2)[0])
	);
	const internalKey = Buffer.concat([Buffer.from([2]), funding.internalKey]);
	const [packet] = tapsend.distributeCoins(
		[initial],
		[
			{
				type: tapsend.AllocationType.ToLocal,
				amount: 1000n,
				outputIndex: 0,
				assetVersion: 1,
				internalKey,
				genScriptKey: (): { pubKey: Buffer } => ({
					pubKey: tapchannel.channelFundingScriptKey()
				})
			}
		],
		'taprt',
		true,
		tappsbt.VPacketVersion.V1
	);
	tappsbt.setInputAsset(packet, 0, initial.asset, {
		rawKey: keychain.toPsbtKeyDescriptor(
			tapgarden.keyFromRecord(owned.scriptKeyDescriptor!)
		),
		tweak: Buffer.alloc(0)
	});
	tapsend.prepareOutputAssets(packet);
	await tapsend.signVirtualTransaction(packet, env.keys);
	const commitments = tapsend.createOutputCommitments([packet], {
		noSTXOProofs: !stxo,
		spenderLeaves: stxo
	});
	const template = tapsend.prepareAnchoringTemplate([packet]);
	template.tx.txOut[0].value = 2_000_000n;
	tapsend.updateTaprootOutputKeys(template, packet, commitments);
	const signedAnchor = {
		...template.tx,
		txIn: template.tx.txIn.map((input) => ({
			...input,
			witness: [Buffer.alloc(64, 7)]
		}))
	};
	await env.wallet.broadcast(signedAnchor);
	const block = await env.chain.waitForConfirmation(signedAnchor);
	const fundingProof = tapsend.createProofSuffix({
		finalTx: signedAnchor,
		template,
		block,
		vPkt: packet,
		outputCommitments: commitments,
		outIndex: 0,
		noSTXOProofs: !stxo
	});
	proof.appendProof(history, fundingProof);
	const context: proof.VerifierContext = {
		headerVerifier: (header, height) => env.chain.verifyHeader(header, height),
		groupVerifier: async () => undefined,
		chainLookup: env.chain,
		...(stxo ? { activationHeight: 1 } : {})
	};
	await proof.verifyFile(history, context);
	const fundingRoot = (
		await proof.verifyFile(history, context)
	).scriptRoot.tapscriptRoot();
	const destinations: cmsg.AuxShutdownMsg[] = [];
	for (let i = 0; i < 2; i++) {
		const btcInternal = await env.keys.deriveNextKey(212);
		const assetInternal = await env.keys.deriveNextKey(212);
		const script = await env.keys.deriveNextKey(212);
		destinations.push({
			btcInternalKey: btcInternal.pubKey,
			assetInternalKey: assetInternal.pubKey,
			scriptKeys: new Map([
				[
					asset.assetId(initial.asset).toString('hex'),
					proof.taprootOutputKey(script.pubKey, Buffer.alloc(0))
				]
			])
		});
	}
	return {
		env,
		history,
		fundingProof,
		fundingRoot,
		signedAnchor,
		context,
		destinations,
		stxo
	};
};
