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

/** Why the provider refuses a step of a cooperative close: `details.reason`. */
export type AssetCloseRefusal =
	| 'peer-shutdown'
	| 'own-shutdown'
	| 'payout'
	| 'anchor-unfunded'
	| 'pending-htlcs'
	| 'state';
export interface AssetChannelProviderOptions {
	/**
	 * Hears each refusal of a close step once for a channel and reason, as
	 * a `TapError` with `ERR_BEIGNET_LN_CLOSE`. The engine is answered all
	 * the same: this is for the host to show.
	 */
	onCloseRefused?: (error: TapError) => void;
}
const xOnly = (key: Buffer): string =>
	key.subarray(key.length - 32).toString('hex');
/** Whether a peer's close destination names a key of this wallet's own. */
const namesOwn = (
	own: cmsg.AuxShutdownMsg,
	theirs: cmsg.AuxShutdownMsg
): boolean => {
	const mine = new Set(
		[own.btcInternalKey, own.assetInternalKey, ...own.scriptKeys.values()].map(
			xOnly
		)
	);
	return [
		theirs.btcInternalKey,
		theirs.assetInternalKey,
		...theirs.scriptKeys.values()
	].some((key) => mine.has(xOnly(key)));
};

/** Actual Taproot Asset commitments inside Beignet's Bitcoin channels. */
export class AssetChannelProvider implements AuxiliaryProvider {
	/** The refusals of a close that were said, by channel and reason. */
	private readonly refusals = new Set<string>();
	constructor(
		readonly chainParamsHrp: string,
		private readonly options: AssetChannelProviderOptions = {}
	) {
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

	/**
	 * A refusal of a close step: the error the engine is answered with, said
	 * to the host once for the channel and the reason.
	 */
	private closeRefused(
		state: Readonly<State>,
		reason: AssetCloseRefusal,
		message: string,
		more: { cause?: unknown; details?: Record<string, unknown> } = {}
	): TapError {
		const channelId = state.channelId
			? Buffer.from(state.channelId).toString('hex')
			: undefined;
		const error = new TapError(BeignetLightningErrorCode.Close, message, {
			...(more.cause === undefined ? {} : { cause: more.cause }),
			details: {
				reason,
				permanent: reason !== 'pending-htlcs',
				...(channelId ? { channelId } : {}),
				...more.details
			}
		});
		const key = `${channelId}:${reason}`;
		if (!this.refusals.has(key)) {
			this.refusals.add(key);
			try {
				this.options.onCloseRefused?.(error);
			} catch {
				// What the host does with it cannot change the answer.
			}
		}
		return error;
	}

	/**
	 * Where this wallet is paid when the channel closes. A function of what
	 * the channel was opened with and stores, and of nothing else: asked
	 * again, in this process or the next, it answers the same. The script
	 * the engine would pay to otherwise is not used.
	 */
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
			const data = funding(state);
			// A peer that names this wallet's close script as its own, or
			// one of this wallet's keys, leaves no telling the two sides of
			// the close apart. Whatever the engine would make of that, it
			// is refused here.
			if (
				remote.scriptPubkey.equals(p2trKey(data.destination.btcInternalKey)) ||
				namesOwn(data.destination, destination)
			) {
				this.closeRefused(
					state,
					'peer-shutdown',
					"the peer's shutdown names this wallet's own close script or keys"
				);
				return false;
			}
			const ids = data.channel.fundedAssets.map((output) =>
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
	/**
	 * The whole layout of the closing transaction: every output, with its
	 * value, its script and whose it is. Made from the balances of the
	 * channel, the fee and the two shutdowns on record, and from nothing of
	 * the transaction or the output indexes the engine hands in. Checked
	 * before it is answered: this wallet is paid its balance, to its own
	 * scripts. A refusal is an `ERR_BEIGNET_LN_CLOSE` with its reason.
	 */
	buildClose(context: IAuxiliaryCloseContext): IAuxiliaryCloseResult {
		try {
			return this.closeOf(context);
		} catch (error) {
			if (
				error instanceof TapError &&
				error.code === BeignetLightningErrorCode.Close
			)
				throw error;
			// Anything else is of the channel's own state, and reads the
			// same at the next ask.
			throw this.closeRefused(
				context.state,
				'state',
				`the close cannot be built from what the channel stores: ${
					error instanceof Error ? error.message : String(error)
				}`,
				{ cause: error }
			);
		}
	}
	private closeOf(context: IAuxiliaryCloseContext): IAuxiliaryCloseResult {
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
		const own = p2trKey(data.destination.btcInternalKey);
		// This wallet is paid where the channel was opened to pay it,
		// whatever the state handed in says its shutdown was.
		if (
			!cmsg
				.encodeAuxShutdownMsg(local)
				.equals(cmsg.encodeAuxShutdownMsg(data.destination)) ||
			(state.localShutdownScript?.length &&
				!state.localShutdownScript.equals(own))
		)
			throw this.closeRefused(
				state,
				'own-shutdown',
				'the shutdown on record for this wallet is not the destination the channel was opened with'
			);
		// The peer is paid to a script of its own, which its records give
		// the key for.
		if (
			namesOwn(data.destination, remote) ||
			(state.remoteShutdownScript?.length &&
				!state.remoteShutdownScript.equals(p2trKey(remote.btcInternalKey)))
		)
			throw this.closeRefused(
				state,
				'peer-shutdown',
				"the peer's shutdown names this wallet's own close script or keys, or a script its records give no key for"
			);
		// Each side is paid its balance of the channel, and one of them pays
		// the fee. Nothing is read from the engine's transaction or from the
		// output indexes it found there.
		const fee = context.feeSatoshis;
		const localBalance = state.localBalanceMsat / 1000n;
		const remoteBalance = state.remoteBalanceMsat / 1000n;
		if (
			fee < 0n ||
			!(
				(context.localAmount === localBalance - fee &&
					context.remoteAmount === remoteBalance) ||
				(context.localAmount === localBalance &&
					context.remoteAmount === remoteBalance - fee)
			)
		)
			throw this.closeRefused(
				state,
				'payout',
				'the amounts of the close are not the balances of the channel less its fee'
			);
		const units = (assets: readonly cmsg.AssetOutput[]): bigint =>
			assets.reduce((sum, output) => sum + output.amount, 0n);
		if (
			units(commitment.localAssets) !== auxiliary.localBalance ||
			units(commitment.remoteAssets) !== auxiliary.remoteBalance
		)
			throw this.closeRefused(
				state,
				'payout',
				'the units of the signed commitment are not the asset balances of the channel'
			);
		if (
			commitment.incomingHtlcAssets.size ||
			commitment.outgoingHtlcAssets.size
		)
			throw this.closeRefused(
				state,
				'pending-htlcs',
				'asset HTLCs of the channel have not ended yet'
			);
		for (const [side, assets, amount] of [
			['local', commitment.localAssets, context.localAmount],
			['remote', commitment.remoteAssets, context.remoteAmount]
		] as const)
			if (assets.length && amount < tapchannel.TAPROOT_DUST_SATS)
				throw this.closeRefused(
					state,
					'anchor-unfunded',
					`the ${side} side holds units and, after the fee, less Bitcoin than the output that carries them must hold`,
					{ details: { side, satoshis: amount } }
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
		// What the answer pays this wallet, read back from the answer: all
		// of its amount when it holds units, its amount or nothing when it
		// holds none, and its Bitcoin to its own script and no other.
		const mine = outputs.filter((output) => output.side === 'local');
		const paid = mine.reduce((sum, output) => sum + output.value, 0n);
		// The least an output of this wallet's Bitcoin holds: the channel's
		// dust limit, or the script's own when that is more.
		const least =
			context.localDustLimit > tapchannel.TAPROOT_DUST_SATS
				? context.localDustLimit
				: tapchannel.TAPROOT_DUST_SATS;
		if (
			outputs.some(
				(output) =>
					!output.asset &&
					output.script.equals(own) !== (output.side === 'local')
			) ||
			mine.filter((output) => output.asset).length !==
				(commitment.localAssets.length ? 1 : 0) ||
			(paid !== context.localAmount &&
				!(
					paid === 0n &&
					!commitment.localAssets.length &&
					context.localAmount < least
				))
		)
			throw this.closeRefused(
				state,
				'payout',
				'the close would not pay this wallet what the channel owes it'
			);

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
