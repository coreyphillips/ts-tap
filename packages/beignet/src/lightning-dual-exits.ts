import { asset, proof, tapchannel, tapchannelmsg, tapsend } from 'ts-tap';
import { delayedAssetPayout } from './lightning-dual-revocation';
import {
	openingScripts,
	type ITaprootLeafSpend,
	type AssetOpenPair,
	type IAssetOpenExitContext,
	type IOpeningView,
	type IAssetOpenExit
} from './lightning-engine';
import {
	hex,
	unhex,
	pack,
	unpack,
	normalized,
	fundingFiles,
	payoutValue,
	type Proposal,
	type Side
} from './lightning-dual-funding-data';

export interface WalletExitInputs {
	opening: {
		walletGeneration?: 4 | 5;
		channelId?: Buffer;
		isInitiator: boolean;
		open: { paymentBasepoint: Buffer; fundingFeeratePerkw: number };
		accept: { paymentBasepoint: Buffer };
	};
	funding: Pick<
		IAssetOpenExitContext['funding'],
		'transaction' | 'fundingProofs'
	>;
	candidate: Pick<IAssetOpenExitContext['candidate'], 'fundingOutputIndex'>;
	local: IOpeningView;
	remote: IOpeningView;
}
export type ExitParticipant = Pick<
	Proposal,
	'assets' | 'payoutKey' | 'jointKey'
>;
interface Shares {
	initiator: string[];
	acceptor: string[];
}
function request(
	ctx: WalletExitInputs,
	pair: AssetOpenPair<ExitParticipant>,
	holder: Side
): tapchannel.JointCommitmentRequest {
	const local = (holder === 'initiator') === ctx.opening.isInitiator;
	const view: IOpeningView = local ? ctx.local : ctx.remote;
	const mine = holder === 'initiator' ? 0 : 1,
		other = 1 - mine;
	const remotePayment = (other === 0 ? ctx.opening.open : ctx.opening.accept)
		.paymentBasepoint;
	const port = openingScripts();
	const funding = proof.decodeTx(ctx.funding.transaction),
		fundingOutpoint = {
			hash: proof.txid(funding),
			index: ctx.candidate.fundingOutputIndex
		};
	const files = fundingFiles(ctx.funding.fundingProofs).files;
	const fundingProofs = files
		.map(proof.fileLastProof)
		.filter((p) => p.inclusionProof.outputIndex === fundingOutpoint.index);
	const shares = (id: Buffer, i: number): bigint =>
		BigInt(pair[i].assets.find((a) => a.id === hex(id))?.units ?? '0');
	const balances = fundingProofs.map((p) => {
		const id = asset.assetId(p.asset);
		return { assetId: id, local: shares(id, mine), remote: shares(id, other) };
	});
	const allocations: tapsend.Allocation[] = [];
	const add = (
		index: number | undefined,
		tree: { output: Buffer },
		leaves: ITaprootLeafSpend[],
		side?: number
	): void => {
		if (index === undefined) return;
		const output = view.tx.outs[index];
		if (!output?.script.equals(tree.output))
			throw Error('Commitment output differs from its negotiated spend tree');
		const amount =
			side === undefined
				? 0n
				: pair[side].assets.reduce((n, a) => n + BigInt(a.units), 0n);
		if (
			amount > 0n &&
			payoutValue(
				output.value,
				Math.ceil(ctx.opening.open.fundingFeeratePerkw / 250),
				ctx.opening.walletGeneration === 5 && side === mine
			) === null
		)
			throw Error(
				'Bitcoin carrier cannot pay the negotiated asset payout fee and dust'
			);
		allocations.push({
			type:
				amount === 0n
					? tapsend.AllocationType.NoAssets
					: side === mine
						? tapsend.AllocationType.ToLocal
						: tapsend.AllocationType.ToRemote,
			amount,
			outputIndex: index,
			internalKey: normalized(leaves[0].controlBlock.subarray(1, 33)),
			nonAssetLeaves: leaves.map((l) => ({
				script: l.script,
				leafVersion: l.leafVersion
			})),
			btcAmount: BigInt(output.value),
			sortTaprootKeyBytes: output.script.subarray(2),
			...(amount > 0n
				? {
						genScriptKey: (id: Buffer): asset.ScriptKey => {
							const owner = unhex(pair[side!].payoutKey, 33);
							if (ctx.opening.walletGeneration !== 5 || side !== mine)
								return { pubKey: owner };
							if (!ctx.opening.channelId)
								throw Error('Missing revocable asset channel ID');
							return {
								pubKey: delayedAssetPayout(
									{
										channelId: hex(ctx.opening.channelId),
										fundingTxid: hex(
											Buffer.from(fundingOutpoint.hash).reverse()
										),
										fundingOutputIndex: fundingOutpoint.index,
										stateNumber: '0',
										revocationPubkey: view.keys.revocationPubkey
									},
									id,
									owner
								).scriptKey
							};
						}
					}
				: {})
		});
	};
	const toLocal = port.buildTaprootToLocalOutput(
		view.keys.revocationPubkey,
		view.keys.localDelayedPubkey,
		view.toSelfDelay,
		undefined,
		'final'
	);
	add(view.outputMap.toLocal, toLocal, [toLocal.delay, toLocal.revoke], mine);
	const toRemote = port.buildTaprootToRemoteOutput(
		remotePayment,
		undefined,
		'final'
	);
	add(view.outputMap.toRemote, toRemote, [toRemote.spend], other);
	const anchorLocal = port.buildTaprootAnchorOutput(
		view.keys.localDelayedPubkey
	);
	add(view.outputMap.anchorLocal, anchorLocal, [anchorLocal.anyone]);
	const anchorRemote = port.buildTaprootAnchorOutput(remotePayment);
	add(view.outputMap.anchorRemote, anchorRemote, [anchorRemote.anyone]);
	if (allocations.length !== view.tx.outs.length)
		throw Error('Unrecognized state-zero Bitcoin output');
	return {
		firstKey: unhex(pair[0].jointKey, 32),
		secondKey: unhex(pair[1].jointKey, 32),
		chainParamsHrp: 'taprt',
		fundingProofs,
		fundingOutpoint,
		allocations,
		balances,
		stxo: true,
		spender: true
	};
}
export async function signViews(
	ctx: WalletExitInputs,
	pair: AssetOpenPair<ExitParticipant>,
	sign: (digest: Buffer) => Promise<Buffer>
): Promise<Buffer> {
	const result: Shares = { initiator: [], acceptor: [] };
	for (const side of ['initiator', 'acceptor'] as const) {
		for (const { sigHash } of tapchannel.jointCommitmentDigests(
			request(ctx, pair, side)
		))
			result[side].push(hex(await sign(sigHash)));
	}
	return pack(result);
}
export function verifyViews(
	ctx: WalletExitInputs,
	pair: AssetOpenPair<ExitParticipant>,
	proofs: AssetOpenPair<Buffer>
): { local: IAssetOpenExit; remote: IAssetOpenExit } {
	const sig = proofs.map((p) => unpack<Shares>(p));
	const resolve = (holder: Side): IAssetOpenExit => {
		const req = request(ctx, pair, holder),
			digests = tapchannel.jointCommitmentDigests(req);
		if (
			sig.some(
				(s) => !Array.isArray(s[holder]) || s[holder].length !== digests.length
			)
		)
			throw Error('Missing per-issuance exit signature');
		const b = tapchannel.completeJointCommitment(
			req,
			digests.map(({ assetId }, i) => ({
				assetId,
				firstSignature: unhex(sig[0][holder][i], 64),
				secondSignature: unhex(sig[1][holder][i], 64)
			}))
		);
		const fields = b.commitment.auxLeaves;
		const leaf = (
			x: { script: Buffer; leafVersion: number } | undefined
		): IAssetOpenExit['toLocal'] =>
			x && { script: hex(x.script), leafVersion: x.leafVersion };
		return {
			...(ctx.opening.walletGeneration === 5 && {
				payoutRevocationKey: hex(
					(holder === (ctx.opening.isInitiator ? 'initiator' : 'acceptor')
						? ctx.local
						: ctx.remote
					).keys.revocationPubkey
				)
			}),
			toLocal: leaf(fields.localAuxLeaf),
			toRemote: leaf(fields.remoteAuxLeaf),
			proofs: hex(tapchannelmsg.encodeCommitment(b.commitment))
		};
	};
	return {
		local: resolve(ctx.opening.isInitiator ? 'initiator' : 'acceptor'),
		remote: resolve(ctx.opening.isInitiator ? 'acceptor' : 'initiator')
	};
}

export function openingExitEvidence(exits: {
	local: IAssetOpenExit;
	remote: IAssetOpenExit;
}): { local: IAssetOpenExit; remote: IAssetOpenExit } {
	const publicEvidence = ({
		toLocal,
		toRemote,
		proofs
	}: IAssetOpenExit): IAssetOpenExit => ({ toLocal, toRemote, proofs });
	return {
		local: publicEvidence(exits.local),
		remote: publicEvidence(exits.remote)
	};
}
