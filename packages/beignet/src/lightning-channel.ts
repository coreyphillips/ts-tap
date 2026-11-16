import { prepareAssetSweep } from './lightning-recovery';
import {
	native,
	scripts,
	type CustomRecords,
	type IAuxiliaryCloseContext,
	type IAuxiliaryCloseResult,
	type IAuxiliaryCommitmentContext,
	type IAuxiliaryCommitmentData,
	type IAuxiliarySigningContext,
	type IAuxiliarySweepContext,
	type IAuxiliarySweepResult,
	type IChannelAuxiliaryProvider,
	type IChannelState,
	type ICommitmentKeys,
	type IHtlcEntry,
	type IHtlcOutputWithMeta,
	type ISigner,
	type ITaprootAuxLeaf
} from './lightning-engine';
import { BeignetLightningErrorCode } from './lightning-errors';
import {
	asset,
	encoding,
	keys,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg as cmsg,
	tapsend,
	TapError
} from 'ts-tap';

type State = IChannelState;
type AuxiliaryProvider = IChannelAuxiliaryProvider;
type Context = IAuxiliaryCommitmentContext;
type Signing = IAuxiliarySigningContext;
type Meta = IHtlcOutputWithMeta;
const { HtlcDirection, ChannelRole } = native.channel;

export interface AssetFundingData extends tapchannel.StxoFeatures {
	channel: cmsg.OpenChannel;
	/** Wallet-owned keys derived and retained before channel negotiation. */
	destination: cmsg.AuxShutdownMsg;
}
export const encodeAssetFunding = (data: AssetFundingData): Buffer => {
	if (data.spender && !data.stxo)
		throw new TapError(
			BeignetLightningErrorCode.Channel,
			'Spender proofs require STXO proofs'
		);
	return Buffer.from(
		JSON.stringify({
			version: 1,
			channel: cmsg.encodeOpenChannel(data.channel).toString('hex'),
			destination: cmsg.encodeAuxShutdownMsg(data.destination).toString('hex'),
			stxo: data.stxo,
			spender: data.spender
		})
	);
};
export const decodeAssetFunding = (bytes: Buffer): AssetFundingData => {
	if (!bytes.length || bytes.length > 64 * 1024 * 1024)
		throw new TapError(
			BeignetLightningErrorCode.Channel,
			'Invalid asset funding data'
		);
	const data = JSON.parse(bytes.toString('utf8'));
	if (
		data.version !== 1 ||
		typeof data.channel !== 'string' ||
		!/^(?:[a-f0-9]{2})+$/.test(data.channel) ||
		typeof data.destination !== 'string' ||
		!/^(?:[a-f0-9]{2})+$/.test(data.destination) ||
		typeof data.stxo !== 'boolean' ||
		typeof data.spender !== 'boolean' ||
		(data.spender && !data.stxo)
	)
		throw new TapError(
			BeignetLightningErrorCode.Channel,
			'Invalid asset funding data'
		);
	const channel = cmsg.decodeOpenChannel(Buffer.from(data.channel, 'hex'));
	const ids = new Set(
		channel.fundedAssets.map((output) => output.assetId.toString('hex'))
	);
	if (ids.size > 3 || (ids.size > 1 && !channel.groupKey))
		throw new TapError(
			BeignetLightningErrorCode.Channel,
			'Multiple channel asset IDs require one authenticated group'
		);
	for (const output of channel.fundedAssets) {
		if (
			!output.assetId.equals(asset.assetId(output.proof.asset)) ||
			output.amount !== output.proof.asset.amount ||
			output.amount <= 0n
		)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Funding asset metadata differs from its proof'
			);
		if (
			channel.groupKey &&
			!output.proof.asset.groupKey?.groupPubKey.equals(channel.groupKey)
		)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Funding assets do not share the declared group'
			);
	}
	return {
		channel,
		destination: cmsg.decodeAuxShutdownMsg(
			Buffer.from(data.destination, 'hex')
		),
		stxo: data.stxo,
		spender: data.spender
	};
};
const funding = (state: Readonly<State>): AssetFundingData => {
	if (!state.auxiliaryState)
		throw new TapError(
			BeignetLightningErrorCode.Channel,
			'Missing asset channel state'
		);
	return decodeAssetFunding(state.auxiliaryState.channelData);
};
const htlcKey = (meta: { direction: string; htlcId: bigint }): string =>
	`${meta.direction}:${meta.htlcId}`;
const assetsForHtlc = (
	commitment: cmsg.Commitment,
	meta: Meta
): cmsg.AssetOutput[] =>
	(meta.direction === HtlcDirection.OFFERED
		? commitment.outgoingHtlcAssets
		: commitment.incomingHtlcAssets
	).get(meta.htlcId) ?? [];
const compressedEven = (key: Buffer): Buffer =>
	Buffer.concat([Buffer.from([2]), key.subarray(key.length - 32)]);
const coreTx = (tx: import('bitcoinjs-lib').Transaction): proof.MsgTx =>
	proof.decodeTx(tx.toBuffer());
const outputList = (commitment: cmsg.Commitment): cmsg.AssetOutput[] => [
	...commitment.localAssets,
	...commitment.remoteAssets,
	...[...commitment.outgoingHtlcAssets.values()].flat(),
	...[...commitment.incomingHtlcAssets.values()].flat()
];
const recordsToBytes = (records: CustomRecords): Buffer =>
	encoding.encodeTlvStreamSorted(
		[...records].map(([type, value]) => ({ type, value }))
	);
const bytesToRecords = (bytes: Buffer): Map<bigint, Buffer> =>
	new Map(
		encoding.decodeTlvStream(bytes).map(({ type, value }) => [type, value])
	);
/** The BIP 86 output script of an internal key: where a close pays Bitcoin. */
export const p2trKey = (internalKey: Buffer): Buffer => {
	const key = proof.taprootOutputKey(
		keys.parseCompressedPubKey(internalKey),
		Buffer.alloc(0)
	);
	return Buffer.concat([Buffer.from([0x51, 0x20]), key.subarray(1)]);
};

/** Actual Taproot Asset commitments inside Beignet's Bitcoin channels. */
export class AssetChannelProvider implements AuxiliaryProvider {
	constructor(readonly chainParamsHrp: string) {
		if (!['tapbc', 'taptb', 'taprt'].includes(chainParamsHrp))
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Unsupported asset channel network'
			);
	}
	/**
	 * The units an HTLC's records say it carries, whatever else is wrong
	 * with it: none for an HTLC with no asset record, and none for records
	 * that cannot be read. This answers and does not judge. The engine asks
	 * it of a peer's HTLC that `validateHtlc` refused too, to admit that
	 * HTLC with its units and fail it back, and a throw there would be one
	 * that never passes: the peer sends the same HTLC again.
	 */
	getHtlcAmount(_state: State, entry: IHtlcEntry): bigint {
		try {
			return lightning.sumAssetBalances(
				lightning.htlcFromCustomRecords(entry.customRecords ?? new Map())
					.balances
			);
		} catch {
			return 0n;
		}
	}
	validateHtlc(state: State, entry: IHtlcEntry): void {
		const htlc = lightning.htlcFromCustomRecords(
			entry.customRecords ?? new Map()
		);
		if (!htlc.balances.length) {
			if (htlc.rfqId)
				throw new TapError(
					BeignetLightningErrorCode.Channel,
					'Asset quote HTLC is missing its asset amount'
				);
			return;
		}
		const data = funding(state);
		const supported = new Set(
			data.channel.fundedAssets.map((output) => output.assetId.toString('hex'))
		);
		// Upstream RFQ shaping uses the channel's own x-only group key as a
		// temporary amount identifier. Commitment allocation still selects real
		// funded assets from their authenticated proofs, never this placeholder.
		if (data.channel.groupKey)
			supported.add(data.channel.groupKey.subarray(1).toString('hex'));
		if (
			!lightning.sumAssetBalances(htlc.balances) ||
			htlc.balances.some(
				(balance) =>
					!balance.amount || !supported.has(balance.assetId.toString('hex'))
			)
		)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'HTLC assets do not belong to this channel'
			);
	}
	buildCommitment(context: Context): IAuxiliaryCommitmentData {
		const { state, side, keys: channelKeys } = context;
		const data = funding(state);
		if (!state.fundingTxid)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Asset channel has no funding outpoint'
			);
		const holderIsInitiator =
			(state.role === ChannelRole.OPENER) === (side === 'local');
		const holderAmount =
			side === 'local' ? context.localAssetBalance : context.remoteAssetBalance;
		const otherAmount =
			side === 'local' ? context.remoteAssetBalance : context.localAssetBalance;
		const initiatorAmount =
			state.role === ChannelRole.OPENER
				? context.localAssetBalance
				: context.remoteAssetBalance;
		const assetHtlcs = context.htlcs
			.filter((meta) => (meta.auxiliaryAmount ?? 0n) > 0n)
			.sort((a, b) =>
				a.direction !== b.direction
					? a.direction === HtlcDirection.OFFERED
						? -1
						: 1
					: a.htlcId < b.htlcId
						? -1
						: a.htlcId > b.htlcId
							? 1
							: 0
			);
		const firstHtlc = assetHtlcs[0] && htlcKey(assetHtlcs[0]);
		const allocations: tapsend.Allocation[] = context.outputs.map((output) => {
			const tree = tapchannel.createScriptTree(
				output.internalKey,
				output.leaves.map((leaf) => ({
					...leaf,
					leafVersion: leaf.leafVersion ?? 0xc0
				}))
			);
			if (!tree.taprootKey.subarray(1).equals(output.script.subarray(2)))
				throw new TapError(
					BeignetLightningErrorCode.Channel,
					'Bitcoin script differs from the asset base tree'
				);
			let amount = 0n,
				type: number = tapsend.AllocationType.NoAssets,
				splitRoot = false;
			let assetTree = tree;
			if (output.role === 'to_local') {
				amount = holderAmount;
				type = tapsend.AllocationType.ToLocal;
				splitRoot = holderIsInitiator;
			} else if (output.role === 'to_remote') {
				amount = otherAmount;
				type = tapsend.AllocationType.ToRemote;
				splitRoot = !holderIsInitiator;
			} else if (output.htlcId !== undefined) {
				const meta = context.htlcs.find(
					(item) =>
						item.htlcId === output.htlcId && item.direction === output.direction
				);
				if (!meta)
					throw new TapError(
						BeignetLightningErrorCode.Channel,
						'Missing asset HTLC metadata'
					);
				amount = meta.auxiliaryAmount ?? 0n;
				type =
					meta.direction === HtlcDirection.OFFERED
						? tapsend.AllocationType.HtlcOutgoing
						: tapsend.AllocationType.HtlcIncoming;
				assetTree = tapchannel.tweakHtlcTree(tree, output.htlcId);
				splitRoot = initiatorAmount === 0n && firstHtlc === htlcKey(meta);
			}
			if (amount === 0n) {
				type = tapsend.AllocationType.NoAssets;
				splitRoot = false;
			}
			return {
				type,
				amount,
				outputIndex: output.outputIndex,
				splitRoot,
				assetVersion: 1,
				internalKey: output.internalKey,
				nonAssetLeaves: output.leaves,
				genScriptKey: () => ({ pubKey: compressedEven(assetTree.taprootKey) }),
				btcAmount: output.bitcoinValue,
				sortTaprootKeyBytes: tree.taprootKey.subarray(1),
				sortCltv: output.cltvExpiry,
				htlcIndex: output.htlcId
			};
		});
		const bundle = tapchannel.buildCommitment({
			fundingProofs: data.channel.fundedAssets.map((output) => output.proof),
			fundingOutpoint: {
				hash: state.fundingTxid,
				index: state.fundingOutputIndex!
			},
			allocations,
			chainParamsHrp: this.chainParamsHrp,
			stxo: data.stxo,
			spender: data.spender
		});
		const outputLeaves = new Map<number, ITaprootAuxLeaf>();
		const transaction = context.baseTransaction.clone();
		for (const allocation of bundle.allocations) {
			transaction.outs[allocation.outputIndex].script =
				tapsend.allocationFinalPkScript(allocation);
			if (allocation.amount > 0n)
				outputLeaves.set(
					allocation.outputIndex,
					tapsend.allocationAuxLeaf(allocation)
				);
		}
		// Proof suffixes bind to the actual transaction before any HTLC signature.
		const tx = coreTx(transaction);
		for (const output of outputList(bundle.commitment))
			output.proof.anchorTx = tx;
		const secondLevelLeaves = new Map<string, ITaprootAuxLeaf>();
		for (const meta of assetHtlcs) {
			const second = this.secondLevel(
				state,
				side,
				channelKeys,
				meta,
				bundle.commitment,
				tx,
				data
			);
			const leaf = tapsend.allocationAuxLeaf(second.allocation);
			secondLevelLeaves.set(htlcKey(meta), leaf);
			const leaves =
				meta.direction === HtlcDirection.OFFERED
					? bundle.commitment.auxLeaves.outgoingHtlcLeaves
					: bundle.commitment.auxLeaves.incomingHtlcLeaves;
			leaves.get(meta.htlcId)!.secondLevelLeaf = {
				script: leaf.script,
				leafVersion: leaf.leafVersion ?? 0xc0
			};
		}
		return {
			customData: cmsg.encodeCommitment(bundle.commitment),
			outputLeaves,
			secondLevelLeaves
		};
	}
	private secondLevel(
		state: Readonly<State>,
		side: 'local' | 'remote',
		channelKeys: ICommitmentKeys,
		meta: Meta,
		commitment: cmsg.Commitment,
		tx: proof.MsgTx,
		features: tapchannel.StxoFeatures
	): tapchannel.PreparedSecondLevel {
		const delay =
			side === 'local'
				? state.remoteConfig.toSelfDelay
				: state.localConfig.toSelfDelay;
		const revocation = channelKeys.revocationPubkey;
		const output = scripts().buildTaprootSecondLevelOutput(
			revocation,
			channelKeys.localDelayedPubkey,
			delay
		);
		const tree = tapchannel.createScriptTree(revocation, [output.delay]);
		const offered =
			(meta.direction === HtlcDirection.OFFERED) === (side === 'local');
		return tapchannel.prepareSecondLevelHtlc({
			assets: assetsForHtlc(commitment, meta),
			commitTx: tx,
			htlcIndex: meta.htlcId,
			tree,
			bitcoinValue: meta.amount,
			sequence: 1,
			lockTime: offered ? meta.cltvExpiry : 0,
			chainParamsHrp: this.chainParamsHrp,
			...features
		});
	}
	private signingRequests(
		context: Signing,
		forLocalSigner: boolean
	): tapchannel.VirtualSigningRequest[][] {
		const { state, side, commitment: built } = context;
		if (!built.auxiliary || !state.remoteBasepoints)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Missing signed asset commitment context'
			);
		const commitment = cmsg.decodeCommitment(built.auxiliary.customData);
		const data = funding(state);
		const channelKeys = native.channel.deriveCommitmentKeys(
			state.localBasepoints,
			state.remoteBasepoints,
			context.perCommitmentPoint,
			side === 'local'
		);
		const publicKey =
			(side === 'local') === forLocalSigner
				? channelKeys.localHtlcPubkey
				: channelKeys.remoteHtlcPubkey;
		return built.result.outputMap.htlcs.map((_, position) => {
			const meta =
				built.htlcOutputs[built.result.outputMap.htlcOriginalIndices[position]];
			if (!assetsForHtlc(commitment, meta).length) return [];
			const prepared = this.secondLevel(
				state,
				side,
				channelKeys,
				meta,
				commitment,
				coreTx(built.result.tx),
				data
			);
			const offered =
				(meta.direction === HtlcDirection.OFFERED) === (side === 'local');
			const script = offered
				? scripts().buildTaprootOfferedHtlcOutput(
						channelKeys.revocationPubkey,
						channelKeys.localHtlcPubkey,
						channelKeys.remoteHtlcPubkey,
						meta.paymentHash
					).timeout
				: scripts().buildTaprootReceivedHtlcOutput(
						channelKeys.revocationPubkey,
						channelKeys.localHtlcPubkey,
						channelKeys.remoteHtlcPubkey,
						meta.paymentHash,
						meta.cltvExpiry
					).success;
			return prepared.packets.map((packet) =>
				tapchannel.virtualSigningRequest(
					packet,
					0,
					publicKey,
					0x83,
					script.script,
					script.leafVersion
				)
			);
		});
	}
	signHtlcs(context: Signing, signer: ISigner): CustomRecords {
		const signatures = this.signingRequests(context, true).map((requests) =>
			requests.map((request) =>
				tapchannel.assetSignature(
					request,
					signer.signTaprootHtlcForCommitment(
						request.sigHash,
						context.perCommitmentPoint,
						context.state.localBasepoints.htlcBasepoint
					)
				)
			)
		);
		return new Map([
			[cmsg.ChannelRecordType.HtlcSigs, cmsg.encodeHtlcPartialSigs(signatures)]
		]);
	}
	verifyHtlcs(context: Signing, records: CustomRecords): boolean {
		try {
			const requests = this.signingRequests(context, false);
			const bytes = records.get(cmsg.ChannelRecordType.HtlcSigs);
			if (!bytes) return requests.length === 0;
			const signatures = cmsg.decodeHtlcPartialSigs(bytes);
			if (signatures.length !== requests.length) return false;
			requests.forEach((htlc, index) => {
				if (signatures[index].length !== htlc.length)
					throw new TapError(
						BeignetLightningErrorCode.Channel,
						'Asset signature count mismatch'
					);
				htlc.forEach((request, position) =>
					tapchannel.verifyAssetSignature(request, signatures[index][position])
				);
			});
			return true;
		} catch {
			return false;
		}
	}
	prepareSweep(context: IAuxiliarySweepContext): IAuxiliarySweepResult {
		const data = funding(context.state);
		return prepareAssetSweep(context, {
			chainParamsHrp: this.chainParamsHrp,
			destination: data.destination,
			funding: data.channel,
			stxo: data.stxo,
			spender: data.spender
		});
	}

	prepareShutdown(state: State): {
		scriptPubkey: Buffer;
		customRecords: CustomRecords;
	} {
		const destination = funding(state).destination;
		return {
			scriptPubkey: p2trKey(destination.btcInternalKey),
			customRecords: bytesToRecords(cmsg.encodeAuxShutdownMsg(destination))
		};
	}
	verifyShutdown(
		state: State,
		remote: {
			scriptPubkey: Buffer;
			customRecords: CustomRecords;
		}
	): boolean {
		try {
			const destination = cmsg.decodeAuxShutdownMsg(
				recordsToBytes(remote.customRecords)
			);
			if (!p2trKey(destination.btcInternalKey).equals(remote.scriptPubkey))
				return false;
			const ids = funding(state).channel.fundedAssets.map((output) =>
				output.assetId.toString('hex')
			);
			return ids.every((id) => destination.scriptKeys.has(id));
		} catch {
			return false;
		}
	}
	extraCloseOutputScriptLengths(state: Readonly<State>): readonly number[] {
		const auxiliary = state.auxiliaryState;
		if (!auxiliary)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Missing asset close state'
			);
		return [auxiliary.localBalance, auxiliary.remoteBalance]
			.filter((amount) => amount > 0n)
			.map(() => 34);
	}
	buildClose(context: IAuxiliaryCloseContext): IAuxiliaryCloseResult {
		const { state } = context;
		const data = funding(state);
		const auxiliary = state.auxiliaryState!;
		const signed = auxiliary.localCommitments.get(state.localCommitmentNumber);
		if (
			!signed ||
			!auxiliary.localShutdownRecords ||
			!auxiliary.remoteShutdownRecords
		)
			throw new TapError(
				BeignetLightningErrorCode.Channel,
				'Missing signed asset close state'
			);
		const commitment = cmsg.decodeCommitment(signed.customData);
		const local = cmsg.decodeAuxShutdownMsg(
			recordsToBytes(auxiliary.localShutdownRecords)
		);
		const remote = cmsg.decodeAuxShutdownMsg(
			recordsToBytes(auxiliary.remoteShutdownRecords)
		);

		const close = tapchannel.buildCooperativeCloseLayout({
			fundingProofs: data.channel.fundedAssets.map((output) => output.proof),
			commitment,
			local: {
				shutdown: local,
				bitcoinValue: context.localAmount,
				dustLimit: context.localDustLimit
			},
			remote: {
				shutdown: remote,
				bitcoinValue: context.remoteAmount,
				dustLimit: context.remoteDustLimit
			},
			chainParamsHrp: this.chainParamsHrp,
			stxo: data.stxo,
			spender: data.spender
		});
		const outputs = close.template.tx.txOut.map((output, index) => ({
			value: output.value,
			script: Buffer.from(output.pkScript),
			side: (index === close.localAssetOutputIndex ||
			index === close.localBitcoinOutputIndex
				? 'local'
				: 'remote') as 'local' | 'remote',
			asset:
				index === close.localAssetOutputIndex ||
				index === close.remoteAssetOutputIndex
		}));

		const outputScripts = new Map(
			close.allocations.map((allocation) => [
				allocation.outputIndex,
				tapsend.allocationFinalPkScript(allocation)
			])
		);
		const tx = context.transaction.clone();
		tx.outs.splice(
			0,
			tx.outs.length,
			...outputs.map((output) => ({
				value: Number(output.value),
				script: Buffer.from(output.script)
			}))
		);
		for (const output of outputList(close.commitment))
			output.proof.anchorTx = coreTx(tx);
		const result = {
			outputScripts,
			outputs,
			customData: cmsg.encodeCommitment(close.commitment)
		};
		return result;
	}
}
