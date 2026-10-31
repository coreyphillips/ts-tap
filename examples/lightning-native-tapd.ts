/** Native Beignet channel and invoice interoperability with the pinned tapd peer. */
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
const execute = promisify(execFile);
import * as native from 'beignet/lightning';
import { asset, lightning, proof } from 'ts-tap';
import { blindAssetInvoiceWithSigner } from '@ts-tap/beignet';
import { Transaction } from 'bitcoinjs-lib';
import { bitcoin, makeWallet, mine } from './helpers';
import { assetBalance, hosts, startHost, until } from './lightning-native';

export const integratedRpc = <T>(
	method: string,
	request: unknown
): Promise<T> =>
	new Promise((resolve, reject) => {
		const child = spawn('docker', [
			'compose',
			'-f',
			'docker/native-interop/compose.yml',
			'exec',
			'-T',
			'integrated',
			'native-interop-client',
			method
		]);
		let stdout = '',
			stderr = '';
		child.stdout.on('data', (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
		});
		child.once('error', reject);
		child.once('close', (code) => {
			if (code !== 0)
				return reject(new Error(`Integrated ${method}: ${stderr}`));
			try {
				const results = stdout
					.trim()
					.split('\n')
					.filter(Boolean)
					.map((line) => JSON.parse(line));
				resolve(results[results.length - 1] as T);
			} catch (error) {
				reject(error);
			}
		});
		child.stdin.end(JSON.stringify(request));
	});

const main = async (): Promise<void> => {
	const blinded = process.env.NATIVE_INTEROP_ASSET_BLINDED === '1';
	const signedBlinded = process.env.NATIVE_INTEROP_SIGNED_BLINDED === '1';
	assert(!(blinded && signedBlinded), 'Choose one blinded invoice workflow');
	if (blinded) assert.equal(process.env.NATIVE_INTEROP_REPAIR_UPSTREAM, '1');
	const remote = Buffer.from(process.env.LND_PUBKEY ?? '', 'hex');
	assert.equal(
		remote.length,
		33,
		'LND_PUBKEY must identify the local regtest peer'
	);
	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-native-interop-'));
	const openingCsvPolicy: NonNullable<
		NonNullable<Parameters<typeof startHost>[4]>['openingCsvPolicy']
	> = (peer) =>
		peer === remote.toString('hex') &&
		process.env.NATIVE_INTEROP_REPAIR_UPSTREAM !== '1'
			? { mode: 'symmetric' }
			: undefined;
	const mnemonic = generateMnemonic();
	const wallet = await makeWallet('native-interop', mnemonic);
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	try {
		host = await startHost(
			'native',
			mnemonic,
			wallet,
			join(directory, 'node.sqlite'),
			{
				openingCsvPolicy,
				allowLegacyHtlcSignatures: (peer) => peer === remote.toString('hex')
			}
		);
		hosts.push(host);

		await host.node.connectPeer(
			remote.toString('hex'),
			process.env.LND_P2P_HOST ?? '127.0.0.1',
			Number(process.env.LND_P2P_PORT),
			undefined,
			{ timeoutMs: 15000 }
		);
		try {
			lightning.negotiateAssetFeatures(
				host.node.getPeerCustomRecords(remote.toString('hex'))
			);
		} catch {
			throw new Error(
				'Peer does not advertise negotiated asset channel support. This test requires an integrated Taproot Assets and LND peer with auxiliary channel hooks. Standalone tapd connected to vanilla LND supports the RFQ transport test only.'
			);
		}
		console.log(
			'Negotiated native asset features with the pinned tapd/LND peer.'
		);
		await host.adapter.minter.queue({
			name: 'Native interoperability credits',
			type: asset.AssetType.Normal,
			amount: 2000n
		});
		const batch = await host.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		await host.adapter.minter.waitForConfirmation(batch.batchId);
		const minted = (await host.adapter.minter.listAssets()).find(
			(record) => record.name === 'Native interoperability credits'
		)!;
		const assetId = Buffer.from(minted.assetId, 'hex');
		const publishProvenance = async (): Promise<void> => {
			for (const owned of await host!.adapter.stores.assets.listAssets()) {
				if (
					owned.assetId !== assetId.toString('hex') ||
					owned.spent ||
					owned.watchOnly
				)
					continue;
				const history = await host!.adapter.stores.proofs.getProofFile(
					owned.assetId,
					owned.scriptKey,
					owned.anchorOutPoint
				);
				assert(history, 'Native funding provenance must be available');
				for (const entry of proof.decodeFile(history).proofs) {
					const transition = proof.decodeProof(entry.proofBytes);
					const outpoint = proof.proofOutPoint(transition);
					await integratedRpc('insert-proof', {
						key: {
							id: {
								asset_id_str: asset.assetId(transition.asset).toString('hex'),
								proof_type: asset.isGenesisAsset(transition.asset)
									? 'PROOF_TYPE_ISSUANCE'
									: 'PROOF_TYPE_TRANSFER'
							},
							leaf_key: {
								op: {
									hash_str: Buffer.from(outpoint.hash)
										.reverse()
										.toString('hex'),
									index: outpoint.index
								},
								script_key_str: transition.asset.scriptKey.toString('hex')
							}
						},
						asset_leaf: { proof: entry.proofBytes.toString('base64') }
					});
				}
			}
		};
		const remoteBalance = async (): Promise<bigint> => {
			const result = await integratedRpc<{
				asset_balances?: Record<string, { balance: string }>;
			}>('balance', {
				asset_id: true,
				asset_filter: assetId.toString('base64')
			});
			return BigInt(
				result.asset_balances?.[assetId.toString('hex')]?.balance ?? '0'
			);
		};

		const open = async (): Promise<{
			pendingChannelId: Buffer;
			channelId: Buffer;
		}> => {
			await publishProvenance();
			const opened = await host!.adapter.lightning.openChannel({
				peer: remote,
				assets: [{ assetId, amount: 1000n }],
				fundingSatoshis: 2_000_000n,
				pushMsat: 500_000_000n,
				feeRate: 1,
				timeoutMs: 30000
			});
			const funding = Buffer.from(
				host!.node.getRawChannel(opened.channelId)!.getFullState().fundingTxid!
			)
				.reverse()
				.toString('hex');
			await until(
				'tapd funding broadcast',
				async () =>
					(await bitcoin<string[]>('getrawmempool')).includes(funding),
				30000
			);
			await mine(6);
			await until(
				'tapd channel ready',
				() =>
					host!.node.getAuxiliaryChannelInfo(opened.channelId)?.state ===
					native.channel.ChannelState.NORMAL,
				30000
			);
			await host!.adapter.lightning.confirmChannel(opened.pendingChannelId);
			assert.equal(
				native.channel.isFixedAssetHtlcChannel(
					host!.node.getRawChannel(opened.channelId)!.getFullState().channelType
				),
				process.env.NATIVE_INTEROP_REPAIR_UPSTREAM === '1',
				'Channel signature mode must match the selected upstream profile'
			);
			console.log(
				`Native asset channel ${opened.channelId.toString(
					'hex'
				)} funding interoperated with tapd.`
			);
			return opened;
		};
		const opened = await open();
		const invoice = await integratedRpc<{
			invoice_result: { payment_request: string };
		}>('invoice', {
			asset_id: assetId.toString('base64'),
			asset_amount: '750',
			peer_pubkey: Buffer.from(host.node.getNodeId(), 'hex').toString('base64'),
			invoice_request: {
				memo: 'Native asset interoperability',
				expiry: '600',
				...(blinded
					? {
							is_blinded: true,
							blinded_path_config: {
								min_num_real_hops: 1,
								num_hops: 1,
								max_num_paths: 1
							}
					  }
					: { private: true })
			}
		});
		const paymentRequest = signedBlinded
			? await blindAssetInvoiceWithSigner({
					invoice: invoice.invoice_result.payment_request,
					maximumCltvExpiry: host.node.getCurrentBlockHeight() + 2016,
					signMessage: async (message) => {
						const result = await integratedRpc<{ signature: string }>(
							'sign-message',
							{
								msg: message.toString('base64'),
								key_loc: { key_family: 6, key_index: 0 },
								compact_sig: true
							}
						);
						const compact = Buffer.from(result.signature, 'base64');
						assert.equal(compact.length, 65);
						assert(compact[0] >= 31 && compact[0] <= 34);
						return Buffer.concat([
							compact.subarray(1),
							Buffer.from([compact[0] - 31])
						]);
					}
			  })
			: invoice.invoice_result.payment_request;
		if (blinded || signedBlinded) {
			const decoded = native.invoice.decode(paymentRequest);
			assert.equal(decoded.blindedPaths?.length, 1);
			assert.equal(decoded.routingHints?.length ?? 0, 0);
			assert.equal(decoded.metadata, undefined);
			await execute('docker', [
				'compose',
				'-f',
				'docker/native-interop/compose.yml',
				'restart',
				'integrated'
			]);
			await until(
				'blinded receiver invoice policy restart',
				async () => {
					try {
						const restored = await integratedRpc<{
							payment_request: string;
							route_hints?: unknown[];
						}>('lookup-invoice', {
							r_hash: decoded.paymentHash.toString('base64')
						});
						assert.equal(
							restored.payment_request,
							invoice.invoice_result.payment_request
						);
						assert.equal(restored.route_hints?.length, 1);
						return true;
					} catch {
						return false;
					}
				},
				60000
			);
			await host.node.connectPeer(
				remote.toString('hex'),
				process.env.LND_P2P_HOST ?? '127.0.0.1',
				Number(process.env.LND_P2P_PORT),
				undefined,
				{ timeoutMs: 15000 }
			);
			await until('blinded channel reestablishment', () =>
				host!.node.getRawChannel(opened.channelId)!.acceptsNewHtlcs()
			);
		}
		const payment = await host.adapter.lightning.payments.payInvoice({
			channelId: opened.channelId,
			asset: { assetId },
			invoice: paymentRequest,
			maxFeeMsat: 0n
		});
		await until(
			'tapd invoice settlement',
			() =>
				host!.node.getPayment(payment.payment.paymentHash)?.status ===
				native.node.PaymentStatus.COMPLETED,
			30000
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			250n
		);
		await until(
			'durable first payment settlement',
			() =>
				host!.node.getRawChannel(opened.channelId)!.getFullState().htlcs
					.size === 0
		);
		console.log(
			signedBlinded
				? 'Native asset payment settled an externally signed blinded invoice after unmodified tapd/LND restart.'
				: 'Native asset payment settled the tapd invoice.'
		);
		const received = await host.adapter.lightning.payments.createInvoice({
			peer: remote,
			asset: { assetId },
			amount: 500n,
			useBlindedPaths: blinded,
			expirySeconds: 600,
			quoteLifetimeSeconds: 7200
		});
		const reverse = await integratedRpc<{
			payment_result?: { status: string };
		}>('pay', {
			asset_id: assetId.toString('base64'),
			peer_pubkey: Buffer.from(host.node.getNodeId(), 'hex').toString('base64'),
			payment_request: {
				payment_request: received.bolt11,
				timeout_seconds: 60,
				fee_limit_msat: '0',
				no_inflight_updates: true,
				first_hop_custom_records: Object.fromEntries(
					Array.from(
						lightning.htlcToCustomRecords({
							balances: [{ assetId, amount: 500n }],
							rfqId: received.quote.accept.id
						}),
						([type, value]) => [type.toString(), value.toString('base64')]
					)
				)
			}
		});
		assert.equal(reverse.payment_result?.status, 'SUCCEEDED');
		await until(
			'upstream asset payment settlement',
			() =>
				host!.node.getPayment(received.paymentHash)?.status ===
				native.node.PaymentStatus.COMPLETED
		);
		await until(
			'durable interoperability HTLC removal',
			() =>
				host!.node.getRawChannel(opened.channelId)!.getFullState().htlcs
					.size === 0
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			750n
		);
		console.log(
			blinded
				? 'Blinded asset invoices settled in both directions, including an upstream payer introducing its own direct path.'
				: 'Asset payments in both directions settled across implementations.'
		);
		host.adapter.lightning.close();
		host.node.destroy();
		await execute('docker', [
			'compose',
			'-f',
			'docker/native-interop/compose.yml',
			'restart',
			'integrated'
		]);
		await until('upstream daemon restart', async () => {
			try {
				await execute('docker', [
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
		});
		host = await startHost(
			'native',
			mnemonic,
			wallet,
			join(directory, 'node.sqlite'),
			{
				openingCsvPolicy,
				allowLegacyHtlcSignatures: (peer) => peer === remote.toString('hex')
			}
		);
		hosts[0] = host;
		if (
			!host.node
				.listPeers()
				.some((peer) => peer.pubkey === remote.toString('hex'))
		) {
			await host.node.connectPeer(
				remote.toString('hex'),
				process.env.LND_P2P_HOST ?? '127.0.0.1',
				Number(process.env.LND_P2P_PORT),
				undefined,
				{ timeoutMs: 15000 }
			);
		}
		await until(
			'restored interoperability channel',
			() =>
				host!.node.getAuxiliaryChannelInfo(opened.channelId)?.state ===
				native.channel.ChannelState.NORMAL
		);
		await host.adapter.lightning.confirmChannel(opened.pendingChannelId);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			750n
		);
		console.log(
			'Both implementations restarted and reestablished their persisted asset channel.'
		);

		host.node.closeChannel(opened.channelId, host.destination);
		await until(
			'tapd cooperative close broadcast',
			async () => {
				const hex = host!.node.getRawChannel(opened.channelId)?.getFullState()
					.lastCooperativeCloseTxHex;
				return (
					!!hex &&
					(await bitcoin<string[]>('getrawmempool')).includes(
						Transaction.fromHex(hex).getId()
					)
				);
			},
			30000
		);
		await mine(6);
		await until('native wallet close recovery', async () => {
			await host!.adapter.lightning.recovery.recover(opened.channelId);
			return (await assetBalance(host!, assetId)) === 1750n;
		});
		await until(
			'upstream cooperative asset recovery',
			async () => (await remoteBalance()) === 250n
		);
		console.log(
			'Cooperative close proof recovery conserved all 2000 assets across both wallets.'
		);
		const forced = await open();
		const forceInvoice = await integratedRpc<{
			invoice_result: { payment_request: string };
		}>('invoice', {
			asset_id: assetId.toString('base64'),
			asset_amount: '400',
			peer_pubkey: Buffer.from(host.node.getNodeId(), 'hex').toString('base64'),
			invoice_request: {
				memo: 'Force-close interoperability',
				expiry: '600',
				private: true
			}
		});
		const forcePayment = await host.adapter.lightning.payments.payInvoice({
			channelId: forced.channelId,
			asset: { assetId },
			invoice: forceInvoice.invoice_result.payment_request,
			maxFeeMsat: 0n
		});
		await until(
			'upstream second-channel settlement',
			() =>
				host!.node.getPayment(forcePayment.payment.paymentHash)?.status ===
				native.node.PaymentStatus.COMPLETED
		);
		await until(
			'durable second-channel HTLC removal',
			() =>
				host!.node.getRawChannel(forced.channelId)!.getFullState().htlcs
					.size === 0
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(forced.channelId)!.localAssetBalance,
			600n
		);
		const forceResult = host.node.forceCloseChannel(
			forced.channelId,
			host.destination
		);
		assert.equal(forceResult.ok, true, forceResult.error);
		await until('native force-close broadcast', async () => {
			const monitor = host!.node.getChannelMonitorState(forced.channelId);
			return (
				!!monitor?.commitmentBroadcast &&
				(await bitcoin<string[]>('getrawmempool')).includes(
					monitor.commitmentBroadcast.txid
				)
			);
		});
		await mine(150);
		await until('cross-implementation force-close asset recovery', async () => {
			await mine(6);
			await host!.adapter.lightning.recovery.recover(forced.channelId);
			return (
				(await assetBalance(host!, assetId)) === 1350n &&
				(await remoteBalance()) === 650n
			);
		});
		await mine(native.chain.IRREVOCABLE_DEPTH + 1);
		await until('irrevocable force-close resolution', () => {
			const state =
				host!.node.getChannelMonitorState(forced.channelId) ??
				host!.storage.loadChainMonitor(forced.channelId.toString('hex'));
			return state?.monitorState === native.chain.MonitorState.FULLY_RESOLVED;
		});
		console.log(
			'Native-to-upstream funding, bidirectional payments, restart and both close paths conserved all 2000 assets.'
		);
	} finally {
		host?.adapter.lightning.close();
		host?.node.destroy();
		await wallet.stop();
		if (process.env.KEEP_NATIVE_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};
if (require.main === module)
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.stack : error);
		process.exitCode = 1;
	});
