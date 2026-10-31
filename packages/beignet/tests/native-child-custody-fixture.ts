import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { asset, lightning } from 'ts-tap';
import { fixture, hash, keySet } from './native-channel-fixture';
import { pair } from './native-asset-pair-fixture';

/** A genuinely signed and subsequently revoked asset HTLC in the explicit custody mode. */
export const childCustodyFixture = async (offeredByAlice: boolean) => {
	const f = await fixture(true),
		peers = pair(f, undefined, true);
	const preimage = hash('delegated-child-preimage'),
		paymentHash = hash(preimage);
	const records = lightning.htlcToCustomRecords({
		balances: [{ assetId: asset.assetId(f.fundingProof.asset), amount: 75n }]
	});
	const added = (offeredByAlice ? peers.alice : peers.bob).addHtlc(
		peers.id,
		100_000_000n,
		paymentHash,
		200,
		Buffer.alloc(1366),
		undefined,
		undefined,
		records
	);
	if (!added.ok || peers.errors.length)
		throw new Error(`Child fixture add failed: ${peers.errors.join(';')}`);
	const state = native.storage.deserializeChannelState(
		native.storage.serializeChannelState(peers.aliceChannel.getFullState())
	);
	state.auxiliaryProvider = peers.aliceProvider;
	const detached = new native.channel.Channel(
		state,
		peers.aliceChannel.getSigner() ?? undefined,
		peers.aliceProvider
	);
	const close = detached
		.forceClose(detached.getSigner()!)
		.find(
			(action) => action.type === native.channel.ChannelActionType.BROADCAST_TX
		);
	if (close?.type !== native.channel.ChannelActionType.BROADCAST_TX)
		throw new Error('Missing child fixture commitment');
	const parent = bitcoin.Transaction.fromBuffer(close.tx);
	const destination = bitcoin.payments.p2tr({
		internalPubkey: f.destinations[1].btcInternalKey.subarray(1)
	}).output!;
	const tracked = native.chain.classifyOutputs(
		parent,
		state,
		native.chain.CommitmentType.OUR_COMMITMENT,
		state.localCommitmentNumber
	);
	const resolved = native.chain.resolveOurCommitmentOutputs(
		state,
		tracked,
		state.localCommitmentNumber,
		destination,
		1,
		new Map([[paymentHash.toString('hex'), preimage]]),
		keySet(1)[3],
		keySet(1)[4],
		state.remoteHtlcSignatures
	);
	const output = resolved.find(
		(item) =>
			item.trackedOutput.outputType ===
			(offeredByAlice
				? native.chain.OutputType.OFFERED_HTLC
				: native.chain.OutputType.RECEIVED_HTLC)
	);
	if (!output?.spendTx || !output.witness)
		throw new Error('Missing child fixture second-level transaction');
	const child = output.spendTx.clone();
	child.setWitness(0, output.witness);
	if (
		!(offeredByAlice ? peers.bob : peers.alice).fulfillHtlc(
			peers.id,
			0n,
			preimage
		).ok ||
		peers.errors.length
	)
		throw new Error(
			`Child fixture revocation failed: ${peers.errors.join(';')}`
		);
	const revoked = native.storage.deserializeChannelState(
		native.storage.serializeChannelState(peers.bobChannel.getFullState())
	);
	revoked.auxiliaryProvider = peers.bobProvider;
	const build = () =>
		native.watchtower.buildAuxiliaryJusticePackage({
			state: revoked,
			revokedTransaction: parent.toBuffer(),
			destinationScript: destination,
			feeRates: [1],
			revocationBasepointSecret: keySet(2)[1],
			paymentBasepointSecret: keySet(2)[2],
			network: bitcoin.networks.regtest
		});
	const value = build(),
		authority = value.childCustody?.[0];
	if (!authority) throw new Error('Missing real child custody authority');
	return {
		f,
		peers,
		state,
		revoked,
		parent,
		child,
		value,
		authority,
		build,
		preimage
	};
};
