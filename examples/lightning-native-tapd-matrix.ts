/** Grouped funding and upstream-initiated native asset channel interoperability. */
import assert from 'assert/strict';
import { randomBytes } from 'crypto';
import { execFile } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { generateMnemonic } from 'beignet';
import { decodeNativeAssetFunding } from '@ts-tap/beignet';
import * as native from 'beignet/lightning';
import { asset, lightning, proof } from 'ts-tap';
import { Transaction } from 'bitcoinjs-lib';
import { bitcoin, makeWallet, mine } from './helpers';
import {
	assetBalance,
	hosts,
	provenance,
	startHost,
	until
} from './lightning-native';
import { integratedRpc } from './lightning-native-tapd';
import { prepareExactUpstreamGroup } from './lightning-native-tapd-preparation';
import { checkSmallUpstreamPayment } from './lightning-native-tapd-small';
import { importConfirmedUpstreamCommitment } from './lightning-native-tapd-recovery';

/** The pinned explicit-record path preserves route total as the Bitcoin carrier. */
async function sendAssetRoute(
	host: Awaited<ReturnType<typeof startHost>>,
	channelId: Buffer,
	invoice: {
		paymentHash: Buffer;
		paymentSecret: Buffer;
		milliSatoshi: bigint;
		quote: { accept: { id: Buffer } };
	},
	balances: lightning.AssetBalance[],
	partMsat = invoice.milliSatoshi
): Promise<{ status: string }> {
	const info = host.node.getAuxiliaryChannelInfo(channelId)!;
	assert(info.shortChannelId);
	const expiry = (await bitcoin<number>('getblockcount')) + 160;
	const minimumCarrier = (info.dustLimitSatoshis + 1n) * 1000n;
	const carrier = minimumCarrier > partMsat ? minimumCarrier : partMsat;
	return integratedRpc<{ status: string }>('send-route', {
		payment_hash: invoice.paymentHash.toString('base64'),
		first_hop_custom_records: Object.fromEntries(
			[
				...lightning.htlcToCustomRecords({
					balances,
					rfqId: invoice.quote.accept.id
				})
			].map(([type, value]) => [type.toString(), value.toString('base64')])
		),
		route: {
			total_time_lock: expiry,
			total_amt_msat: carrier.toString(),
			total_fees_msat: '0',
			hops: [
				{
					chan_id: info.shortChannelId.readBigUInt64BE().toString(),
					chan_capacity: '100000',
					amt_to_forward_msat: partMsat.toString(),
					expiry,
					pub_key: host.node.getNodeId(),
					tlv_payload: true,
					mpp_record: {
						payment_addr: invoice.paymentSecret.toString('base64'),
						total_amt_msat: invoice.milliSatoshi.toString()
					}
				}
			]
		}
	});
}

async function main(): Promise<void> {
	const peer = Buffer.from(process.env.LND_PUBKEY ?? '', 'hex');
	assert.equal(peer.length, 33);
	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-native-group-interop-'));
	console.log('Native grouped interoperability state:', directory);
	const mnemonic = generateMnemonic();
	const wallet = await makeWallet('native-group-interop', mnemonic);
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	const repaired = process.env.NATIVE_INTEROP_REPAIR_UPSTREAM === '1';
	const rpcWorkarounds = process.env.NATIVE_INTEROP_RPC_WORKAROUNDS === '1';
	const importCommitment = process.env.NATIVE_INTEROP_IMPORT_COMMITMENT === '1';
	assert(!importCommitment || rpcWorkarounds);
	assert(
		!rpcWorkarounds || !repaired,
		'RPC workarounds must run against the unmodified peer'
	);
	const upstreamForceClose =
		process.env.NATIVE_INTEROP_UPSTREAM_FORCE_CLOSE === '1';
	assert(
		!rpcWorkarounds || !upstreamForceClose,
		'The RPC workaround scenario closes the zero-balance native commitment'
	);
	const assertHtlcMode = (channelId: Buffer): void => {
		const state = host!.node.getRawChannel(channelId)!.getFullState();
		assert.equal(
			native.channel.isFixedAssetHtlcChannel(state.channelType),
			repaired,
			'Repaired peers must negotiate450; unmodified peers retain explicit legacy policy'
		);
	};
	try {
		host = await startHost(
			'native-group',
			mnemonic,
			wallet,
			join(directory, 'node.sqlite'),
			{
				allowLegacyHtlcSignatures: (key) =>
					!repaired && key === peer.toString('hex'),
				acceptIncoming: async (proposal) =>
					proposal.peer.equals(peer) &&
					proposal.assets.length <= 3 &&
					proposal.assets.every((balance) => balance.amount <= 1000n),
				openingCsvPolicy: (key) =>
					!repaired && key === peer.toString('hex')
						? { mode: 'symmetric' }
						: undefined,
				fetchProvenance: async (transition) => {
					try {
						return await provenance(transition);
					} catch {
						const outpoint = proof.proofOutPoint(transition);
						const result = await integratedRpc<{ raw_proof_file: string }>(
							'export-proof',
							{
								asset_id: asset.assetId(transition.asset).toString('base64'),
								script_key: transition.asset.scriptKey.toString('base64'),
								outpoint: {
									txid: outpoint.hash.toString('base64'),
									output_index: outpoint.index
								}
							}
						);
						return proof.decodeFile(
							Buffer.from(result.raw_proof_file, 'base64')
						);
					}
				}
			}
		);
		hosts.push(host);
		await host.node.connectPeer(
			peer.toString('hex'),
			process.env.LND_P2P_HOST ?? '127.0.0.1',
			Number(process.env.LND_P2P_PORT),
			undefined,
			{ timeoutMs: 15000 }
		);
		lightning.negotiateAssetFeatures(
			host.node.getPeerCustomRecords(peer.toString('hex'))
		);
		const ids: Buffer[] = [];
		let groupKey: Buffer | undefined;
		for (let tranche = 0; tranche < 3; tranche++) {
			await host.adapter.minter.queue({
				name: `Interoperability group tranche ${tranche}`,
				type: asset.AssetType.Normal,
				amount: 300n,
				...(groupKey ? { groupKey } : { newGroup: true })
			});
			const batch = await host.adapter.minter.finalize({ feeRate: 1 });
			await mine();
			await host.adapter.minter.waitForConfirmation(batch.batchId);
			const minted = (await host.adapter.minter.listAssets()).find(
				(item) => item.name === `Interoperability group tranche ${tranche}`
			)!;
			groupKey = Buffer.from(minted.groupKey!, 'hex');
			ids.push(Buffer.from(minted.assetId, 'hex'));
		}
		const localBalance = async (): Promise<bigint> =>
			(await Promise.all(ids.map((id) => assetBalance(host!, id)))).reduce(
				(sum, amount) => sum + amount,
				0n
			);
		const remoteBalance = async (): Promise<bigint> => {
			const result = await integratedRpc<{
				asset_group_balances?: Record<string, { balance: string }>;
			}>('balance', {
				group_key: true,
				group_key_filter: groupKey!.toString('base64')
			});
			return Object.values(result.asset_group_balances ?? {}).reduce(
				(sum, entry) => sum + BigInt(entry.balance),
				0n
			);
		};
		for (const owned of (await host.adapter.stores.assets.listAssets()).sort(
			(a, b) =>
				ids.findIndex((id) => id.toString('hex') === a.assetId) -
				ids.findIndex((id) => id.toString('hex') === b.assetId)
		)) {
			if (
				!ids.some((id) => id.toString('hex') === owned.assetId) ||
				owned.spent ||
				owned.watchOnly
			)
				continue;
			const history = await host.adapter.stores.proofs.getProofFile(
				owned.assetId,
				owned.scriptKey,
				owned.anchorOutPoint
			);
			assert(history);
			for (const entry of proof.decodeFile(history).proofs) {
				const transition = proof.decodeProof(entry.proofBytes),
					point = proof.proofOutPoint(transition);
				await integratedRpc('insert-proof', {
					key: {
						id: {
							group_key_str:
								transition.asset.groupKey!.groupPubKey.toString('hex'),
							proof_type: asset.isGenesisAsset(transition.asset)
								? 'PROOF_TYPE_ISSUANCE'
								: 'PROOF_TYPE_TRANSFER'
						},
						leaf_key: {
							op: {
								hash_str: Buffer.from(point.hash).reverse().toString('hex'),
								index: point.index
							},
							script_key_str: transition.asset.scriptKey.toString('hex')
						}
					},
					asset_leaf: { proof: entry.proofBytes.toString('base64') }
				});
			}
		}
		const opened = await host.adapter.lightning.openChannel({
			peer,
			assets: ids.map((assetId) => ({ assetId, amount: 300n })),
			groupKey,
			fundingSatoshis: 2_000_000n,
			pushMsat: 500_000_000n,
			feeRate: 1,
			timeoutMs: 30000
		});
		await until('group funding broadcast', async () =>
			(await bitcoin<string[]>('getrawmempool')).includes(
				Buffer.from(
					host!.node.getRawChannel(opened.channelId)!.getFullState()
						.fundingTxid!
				)
					.reverse()
					.toString('hex')
			)
		);
		await mine(6);
		await until(
			'three-ID group channel ready',
			() =>
				host!.node.getAuxiliaryChannelInfo(opened.channelId)?.state ===
				native.channel.ChannelState.NORMAL
		);
		await host.adapter.lightning.confirmChannel(opened.pendingChannelId);
		assertHtlcMode(opened.channelId);
		if (process.env.NATIVE_INTEROP_REPAIR_UPSTREAM === '1') {
			const negotiated = host.node
				.getRawChannel(opened.channelId)!
				.getFullState();
			assert.notEqual(
				negotiated.localConfig.toSelfDelay,
				negotiated.remoteConfig.toSelfDelay
			);
		}

		console.log(
			'Three-ID grouped native funding reached NORMAL with verified provenance.'
		);
		await until('upstream inbound routing policy', async () => {
			const listed = await integratedRpc<{
				channels: { channel_point: string; chan_id: string }[];
			}>('channels', {
				peer: Buffer.from(host!.node.getNodeId(), 'hex').toString('base64')
			});
			const point = Buffer.from(
				host!.node.getRawChannel(opened.channelId)!.getFullState().fundingTxid!
			)
				.reverse()
				.toString('hex');
			const channel = listed.channels.find((item) =>
				item.channel_point.startsWith(point + ':')
			);
			if (!channel) return false;
			const info = await integratedRpc<{
				node1_pub: string;
				node1_policy?: unknown;
				node2_policy?: unknown;
			}>('channel-info', { chan_id: channel.chan_id });
			return !!(info.node1_pub === host!.node.getNodeId()
				? info.node1_policy
				: info.node2_policy);
		});
		const invoice = await integratedRpc<{
			invoice_result: { payment_request: string };
		}>('invoice', {
			group_key: groupKey!.toString('base64'),
			asset_amount: rpcWorkarounds ? '755' : '750',
			peer_pubkey: Buffer.from(host.node.getNodeId(), 'hex').toString('base64'),
			invoice_request: { memo: 'Three-ID group payment', expiry: '600' }
		});
		const payment = await host.adapter.lightning.payments.payInvoice({
			channelId: opened.channelId,
			asset: { groupKey: groupKey! },
			invoice: invoice.invoice_result.payment_request,
			maxFeeMsat: 0n
		});
		await until(
			'three-ID group payment',
			() =>
				host!.node.getPayment(payment.payment.paymentHash)?.status ===
				native.node.PaymentStatus.COMPLETED
		);
		await until(
			'group payment commitment',
			() =>
				host!.node.getRawChannel(opened.channelId)!.getFullState().htlcs
					.size === 0
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			rpcWorkarounds ? 145n : 150n
		);
		if (rpcWorkarounds)
			await checkSmallUpstreamPayment(
				host,
				opened.channelId,
				groupKey!,
				directory
			);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			150n
		);
		host.node.closeChannel(opened.channelId, host.destination);
		await until('group cooperative close broadcast', async () => {
			const raw = host!.node.getRawChannel(opened.channelId)?.getFullState()
				.lastCooperativeCloseTxHex;
			return (
				!!raw &&
				(await bitcoin<string[]>('getrawmempool')).includes(
					Transaction.fromHex(raw).getId()
				)
			);
		});
		await mine(6);
		await until('group cooperative proof recovery', async () => {
			await host!.adapter.lightning.recovery.recover(opened.channelId);
			return (
				(await localBalance()) === 150n && (await remoteBalance()) === 750n
			);
		});
		console.log(
			'Three asset IDs funded, paid and cooperatively recovered across implementations.'
		);
		const openFromUpstream = async (
			amount = 450n,
			pushSatoshis = 40000n
		): Promise<
			NonNullable<
				ReturnType<native.node.LightningNode['getAuxiliaryChannelInfo']>
			>
		> => {
			const funded = await integratedRpc<{
				txid: string;
				output_index: number;
			}>('fund', {
				peer_pubkey: Buffer.from(host!.node.getNodeId(), 'hex').toString(
					'base64'
				),
				group_key: groupKey!.toString('base64'),
				asset_amount: amount.toString(),
				fee_rate_sat_per_vbyte: 1,
				push_sat: pushSatoshis.toString()
			});
			await until('upstream funding broadcast', async () =>
				(await bitcoin<string[]>('getrawmempool')).includes(funded.txid)
			);
			await mine(6);
			const incoming = host!.node.listChannels().find((channel) => {
				const state = host!.node
					.getRawChannel(channel.channelId)
					?.getFullState();
				return (
					state?.fundingTxid &&
					Buffer.from(state.fundingTxid).reverse().toString('hex') ===
						funded.txid &&
					state.fundingOutputIndex === (funded.output_index ?? 0)
				);
			});
			assert(incoming, 'Upstream funding must be installed in the native node');
			await until(
				'upstream-funded channel ready',
				() =>
					host!.node.getAuxiliaryChannelInfo(incoming.channelId)?.state ===
					native.channel.ChannelState.NORMAL
			);
			const info = host!.node.getAuxiliaryChannelInfo(incoming.channelId)!;
			await host!.adapter.lightning.confirmChannel(info.temporaryChannelId);
			assertHtlcMode(incoming.channelId);
			assert.equal(info.remoteAssetBalance, amount);
			assert.equal(info.localAssetBalance, 0n);
			console.log(
				'Upstream-initiated grouped funding reached NORMAL with verified native proofs.'
			);
			return info;
		};
		const info = await openFromUpstream(750n);
		const incoming = { channelId: info.channelId };
		const received = await host.adapter.lightning.payments.createInvoice({
			peer,
			asset: { groupKey: groupKey! },
			amount: 225n,
			expirySeconds: 600,
			quoteLifetimeSeconds: 7200
		});
		const fundedAssets = decodeNativeAssetFunding(info.channelData).channel
			.fundedAssets;
		assert.equal(
			fundedAssets.length,
			3,
			'Upstream funding must include all three asset IDs'
		);
		const allocate = (
			inputs: typeof fundedAssets,
			amount: bigint,
			offset = 0n
		): lightning.AssetBalance[] => {
			let remaining = amount;
			const selected = inputs.flatMap((input) => {
				const skip = input.amount < offset ? input.amount : offset;
				offset -= skip;
				const available = input.amount - skip;
				const value = available < remaining ? available : remaining;
				remaining -= value;
				return value > 0n ? [{ assetId: input.assetId, amount: value }] : [];
			});
			assert.equal(remaining, 0n);
			return selected;
		};
		const firstShard = sendAssetRoute(
			host,
			incoming.channelId,
			received,
			allocate(fundedAssets, 125n),
			125000n
		);
		// Register a rejection handler immediately while the first shard waits.
		const firstOutcome = firstShard.then(
			(result) => ({ result, error: undefined }),
			(error: unknown) => ({ result: undefined, error })
		);
		await until('first upstream MPP shard committed', () =>
			[
				...host!.node
					.getRawChannel(incoming.channelId)!
					.getFullState()
					.htlcs.values()
			].some(
				(htlc) =>
					htlc.paymentHash.equals(received.paymentHash) &&
					htlc.state === native.channel.HtlcState.COMMITTED
			)
		);
		const secondShard = await sendAssetRoute(
			host,
			incoming.channelId,
			received,
			allocate(fundedAssets, 100n, 125n),
			100000n
		);
		const first = await firstOutcome;
		assert.equal(first.error, undefined);
		assert.equal(first.result?.status, 'SUCCEEDED');
		assert.equal(secondShard.status, 'SUCCEEDED');
		console.log('Two upstream MPP shards settled one grouped asset invoice.');

		await until(
			'upstream-funded payment settlement',
			() =>
				host!.node.getRawChannel(incoming.channelId)!.getFullState().htlcs
					.size === 0
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(incoming.channelId)!.localAssetBalance,
			225n
		);
		host.node.closeChannel(incoming.channelId, host.destination);
		await until('upstream-funded close broadcast', async () => {
			const raw = host!.node.getRawChannel(incoming.channelId)?.getFullState()
				.lastCooperativeCloseTxHex;
			return (
				!!raw &&
				(await bitcoin<string[]>('getrawmempool')).includes(
					Transaction.fromHex(raw).getId()
				)
			);
		});
		await mine(6);
		await until('upstream-funded proof recovery', async () => {
			await host!.adapter.lightning.recovery.recover(incoming.channelId);
			return (
				(await localBalance()) === 375n && (await remoteBalance()) === 525n
			);
		});
		console.log(
			'Upstream-funded grouped payment and close conserved all 900 assets across both wallets.'
		);
		const pendingAmount = repaired || rpcWorkarounds ? 450n : 525n;
		if (rpcWorkarounds)
			await prepareExactUpstreamGroup(groupKey!, pendingAmount);
		const pendingChannel = await openFromUpstream(
			pendingAmount,
			rpcWorkarounds && !importCommitment ? 0n : 40000n
		);
		if (rpcWorkarounds)
			assert.equal(
				pendingChannel.localBalanceMsat,
				importCommitment ? 40000000n : 0n
			);
		// The unmodified upstream resolver cannot reconstruct a Bitcoin-only
		// delayed output during HTLC resolution. The repaired profile tests that
		// zero-asset side directly; the default profile retains assets on both sides.
		const seedAmount = repaired || rpcWorkarounds ? 0n : 50n;
		const heldInputs = decodeNativeAssetFunding(pendingChannel.channelData)
			.channel.fundedAssets;
		if (seedAmount) {
			const seed = await host.adapter.lightning.payments.createInvoice({
				peer,
				asset: { groupKey: groupKey! },
				amount: seedAmount,
				expirySeconds: 600,
				quoteLifetimeSeconds: 7200
			});
			const result = await sendAssetRoute(
				host,
				pendingChannel.channelId,
				seed,
				allocate(heldInputs, seedAmount)
			);
			assert.equal(result.status, 'SUCCEEDED');
			await until(
				'pre-timeout payment settled',
				() =>
					host!.node.getRawChannel(pendingChannel.channelId)!.getFullState()
						.htlcs.size === 0
			);
		}
		const payHeldInvoice = (
			heldInvoice: Parameters<typeof sendAssetRoute>[2],
			amount: bigint
		): Promise<{ status: string }> => {
			return sendAssetRoute(
				host!,
				pendingChannel.channelId,
				heldInvoice,
				allocate(heldInputs, amount, seedAmount)
			);
		};
		const cancelled = await host.adapter.lightning.payments.createInvoice({
			peer,
			asset: { groupKey: groupKey! },
			amount: 100n,
			hold: true,
			paymentHash: randomBytes(32),
			expirySeconds: 600,
			quoteLifetimeSeconds: 7200
		});
		assert(host.node.cancelHoldInvoice(cancelled.paymentHash));
		const rejected = await payHeldInvoice(cancelled, 100n);
		assert.equal(rejected.status, 'FAILED');
		await until(
			'failed group payment refund',
			() =>
				host!.node.getRawChannel(pendingChannel.channelId)!.getFullState().htlcs
					.size === 0
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(pendingChannel.channelId)!
				.remoteAssetBalance,
			pendingAmount - seedAmount
		);
		console.log(
			'Rejected upstream asset payment refunded its full group balance.'
		);
		const held = await host.adapter.lightning.payments.createInvoice({
			peer,
			asset: { groupKey: groupKey! },
			amount: 100n,
			hold: true,
			paymentHash: randomBytes(32),
			expirySeconds: 600,
			quoteLifetimeSeconds: 7200,
			minFinalCltvExpiry: 80
		});
		const pending = payHeldInvoice(held, 100n).then(
			(result) => ({ result, error: undefined }),
			(error: unknown) => ({ result: undefined, error })
		);
		await until('committed upstream asset hold HTLC', () =>
			host!.node
				.listHoldInvoices()
				.some(
					(heldInvoice) =>
						heldInvoice.paymentHash === held.paymentHash.toString('hex') &&
						heldInvoice.state === 'ACCEPTED'
				)
		);
		assert(
			host.node.getRawChannel(pendingChannel.channelId)!.getFullState().htlcs
				.size > 0
		);
		if (upstreamForceClose) {
			const state = host.node
				.getRawChannel(pendingChannel.channelId)!
				.getFullState();
			await integratedRpc('close-channel', {
				channel_point: {
					funding_txid_str: Buffer.from(state.fundingTxid!)
						.reverse()
						.toString('hex'),
					output_index: state.fundingOutputIndex
				},
				force: true
			});
		} else {
			const forced = host.node.forceCloseChannel(
				pendingChannel.channelId,
				host.destination
			);
			assert.equal(forced.ok, true, forced.error);
		}
		await until('force close with outstanding asset HTLC', async () => {
			const state = host!.node.getChannelMonitorState(pendingChannel.channelId);
			return (
				!!state?.commitmentBroadcast &&
				(await bitcoin<string[]>('getrawmempool')).includes(
					state.commitmentBroadcast.txid
				)
			);
		});
		if (rpcWorkarounds) {
			const monitor = host.node.getChannelMonitorState(
				pendingChannel.channelId
			)!;
			assert.equal(
				monitor.commitmentBroadcast?.commitmentType,
				native.chain.CommitmentType.OUR_COMMITMENT
			);
			assert.equal(
				monitor.trackedOutputs.some(
					(output) => output.outputType === native.chain.OutputType.TO_LOCAL
				),
				importCommitment,
				'The commitment-import case must include the zero-asset owner Bitcoin payout'
			);
		}
		if (importCommitment) {
			await mine(1);
			await importConfirmedUpstreamCommitment(host, pendingChannel.channelId);
			await mine(6);
			const closingFunding = host.node
				.getRawChannel(pendingChannel.channelId)!
				.getFullState();
			const closingPoint = `${Buffer.from(closingFunding.fundingTxid!)
				.reverse()
				.toString('hex')}:${closingFunding.fundingOutputIndex}`;
			await until('upstream active link retired before restart', async () => {
				const channels = await integratedRpc<{
					channels?: { channel_point: string }[];
				}>('channels', {});
				return !(channels.channels ?? []).some(
					(channel) => channel.channel_point === closingPoint
				);
			});
			const pendingOutput = host.node
				.getChannelMonitorState(pendingChannel.channelId)!
				.trackedOutputs.find(
					(output) => output.paymentHash?.equals(held.paymentHash)
				);
			assert(pendingOutput);
			assert(
				await bitcoin('gettxout', [
					pendingOutput.txid,
					pendingOutput.outputIndex,
					true
				]),
				'The held HTLC must remain unspent before upstream restart'
			);
			await promisify(execFile)('docker', [
				'compose',
				'-f',
				'docker/native-interop/compose.yml',
				'restart',
				'integrated'
			]);
			await until(
				'upstream restart after verified commitment import',
				async () => {
					try {
						await promisify(execFile)('docker', [
							'compose',
							'-f',
							'docker/native-interop/compose.yml',
							'exec',
							'-T',
							'integrated',
							'test',
							'-f',
							'/data/ready'
						]);
						return true;
					} catch {
						return false;
					}
				}
			);
			await importConfirmedUpstreamCommitment(host, pendingChannel.channelId);
			console.log(
				'Upstream restart retained one exact verified commitment while the held HTLC remained unresolved.'
			);
		}
		await mine(180);
		await until('upstream HTLC timeout proof recovery', async () => {
			await mine(12);
			await host!.adapter.lightning.recovery.recover(pendingChannel.channelId);
			return (
				(await localBalance()) === 375n + seedAmount &&
				(await remoteBalance()) === 525n - seedAmount
			);
		});
		const outcome = await pending;
		if (importCommitment) {
			// Restart disconnects the original RPC. Verify its durable attempt.
			await until('restarted upstream held-payment failure', async () => {
				const restoredPayment = await integratedRpc<{
					payment_hash: string;
					status: string;
					htlcs?: { status: string }[];
				}>('track-payment', {
					payment_hash: held.paymentHash.toString('base64')
				});
				assert.equal(
					restoredPayment.payment_hash,
					held.paymentHash.toString('hex')
				);
				return (
					restoredPayment.status === 'FAILED' &&
					(restoredPayment.htlcs ?? []).every(
						(attempt) => attempt.status === 'FAILED'
					)
				);
			});
		} else {
			assert.equal(outcome.error, undefined);
			assert.equal(outcome.result?.status, 'FAILED');
		}
		if (repaired && upstreamForceClose) {
			const monitor =
				host.node.getChannelMonitorState(pendingChannel.channelId) ??
				host.storage.loadChainMonitor(pendingChannel.channelId.toString('hex'));
			assert(monitor?.commitmentBroadcast);
			const htlc = monitor.trackedOutputs.find(
				(output) =>
					output.paymentHash?.equals(held.paymentHash) && output.resolutionTxid
			);
			assert(
				htlc?.resolutionTxid,
				'The actual upstream HTLC child must be observed'
			);
			const parent = Transaction.fromHex(
				await bitcoin<string>('getrawtransaction', [htlc.resolutionTxid, false])
			);
			const source = parent.ins.find(
				(input) =>
					Buffer.from(input.hash).reverse().toString('hex') === htlc.txid &&
					input.index === htlc.outputIndex
			);
			assert(source);
			const signatures = source.witness
				.slice(0, -2)
				.filter((item) => item.length === 65);
			assert.equal(signatures.length, 2);
			assert(signatures.every((signature) => signature[64] === 0x81));
			assert.equal(parent.outs.length, 1);
			assert(
				parent.ins.length > 1,
				'Upstream must append a real wallet fee input'
			);
			console.log(
				'Upstream fixed-output HTLC child confirmed with two 0x81 signatures and fee inputs only.'
			);
		}
		await mine(native.chain.IRREVOCABLE_DEPTH + 1);
		await until('irrevocable pending-HTLC close', () => {
			const state =
				host!.node.getChannelMonitorState(pendingChannel.channelId) ??
				host!.storage.loadChainMonitor(
					pendingChannel.channelId.toString('hex')
				);
			return state?.monitorState === native.chain.MonitorState.FULLY_RESOLVED;
		});
		console.log(
			'Outstanding grouped HTLC timed out after force close and all 900 assets were recovered.'
		);
	} finally {
		const activeHosts = hosts.splice(0);
		for (const current of activeHosts) {
			current.adapter.lightning.close();
			current.node.destroy();
			await current.wallet.stop();
		}
		if (!activeHosts.some((current) => current.wallet === wallet))
			await wallet.stop();
		if (process.env.KEEP_NATIVE_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
}
void main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
