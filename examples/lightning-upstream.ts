/**
 * A Beignet node carries Taproot Asset channels with the upstream
 * implementation: lnd and tapd in one process, built at the pinned commit
 * by `docker/native-interop`.
 *
 * The node opens a channel with its own assets, pays an invoice of the
 * peer, is paid by it, both restart, the channel closes cooperatively, and
 * a second one is force closed. Every unit is accounted for in the two
 * wallets after each close.
 *
 * Which mode a channel is in is read from what the peer advertises. The
 * unmodified peer does not advertise fixed HTLC outputs: the wallet allows
 * it the legacy signatures by its key, and the host gives the channel one
 * CSV delay for both sides. The repaired peer
 * (NATIVE_INTEROP_REPAIR_UPSTREAM=1) advertises them, and nothing is
 * allowed or changed for it.
 *
 * NATIVE_INTEROP_PEER=litd runs against Lightning Terminal v0.17.11 as
 * published (docker/native-interop/compose.litd.yml). It signals neither
 * asset feature bit 6 nor 7 and derives the first commitment from the
 * negotiated configs: the wallet assumes so for its key. It checks
 * macaroons, so each call is given lnd's or tapd's.
 *
 * Run it with `npm run regtest:lightning:upstream`.
 */
import assert from 'assert/strict';
import { execFile, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { generateMnemonic } from 'beignet';
import { asset, lightning, proof, tapgarden } from 'ts-tap';
import { unwrap } from '@ts-tap/beignet';
import { bitcoin, bootstrapChain, makeWallet, mine } from './helpers';
import {
	assetBalance,
	check,
	hosts,
	mempoolHas,
	normal,
	restart,
	startHost,
	stopHost,
	until,
	view,
	type Host
} from './lightning-regtest';

const execute = promisify(execFile);
const litd = process.env.NATIVE_INTEROP_PEER === 'litd';
const COMPOSE = [
	'compose',
	'-f',
	'docker/native-interop/compose.yml',
	...(litd ? ['-f', 'docker/native-interop/compose.litd.yml'] : [])
];
const UNITS = 2000n;
const CHANNEL_UNITS = 1000n;
const repaired = process.env.NATIVE_INTEROP_REPAIR_UPSTREAM === '1';
/** The client's methods that lnd answers; tapd answers the others. */
const LND_METHODS = new Set([
	'track-payment',
	'send-payment',
	'send-route',
	'sign-message',
	'close-channel',
	'lookup-invoice',
	'channels',
	'channel-info'
]);
/** The macaroon a call to litd needs: lnd's or tapd's admin macaroon. */
const macaroon = (method: string): string[] =>
	litd
		? [
				'-e',
				`NATIVE_INTEROP_MACAROON=${
					LND_METHODS.has(method)
						? '/data/lnd/data/chain/bitcoin/regtest/admin.macaroon'
						: '/data/tapd/data/regtest/admin.macaroon'
				}`
			]
		: [];

/** One call of the client inside the peer's container: its last answer. */
export const integratedRpc = <T>(
	method: string,
	request: unknown
): Promise<T> =>
	new Promise((resolve, reject) => {
		const child = spawn('docker', [
			...COMPOSE,
			'exec',
			'-T',
			...macaroon(method),
			'integrated',
			'native-interop-client',
			method
		]);
		let stdout = '',
			stderr = '';
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on('data', (chunk: Buffer) => {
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
					.map((line) => JSON.parse(line) as T);
				resolve(results[results.length - 1]);
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
		child.stdin.end(JSON.stringify(request));
	});

const main = async (): Promise<void> => {
	if (!check())
		throw new Error(
			'This Beignet cannot carry asset channels. Give a build that can in BEIGNET_ENGINE_TARBALL.'
		);
	if (process.argv.includes('--check')) return;
	if (process.argv.includes('--bootstrap')) {
		await bootstrapChain();
		await mine(1);
		return;
	}
	const remoteHex = (process.env.LND_PUBKEY ?? '').toLowerCase();
	const remote = Buffer.from(remoteHex, 'hex');
	assert.equal(
		remote.length,
		33,
		'LND_PUBKEY must identify the local regtest peer'
	);
	const chain = await bitcoin<{ chain: string }>('getblockchaininfo');
	assert.equal(
		chain.chain,
		'regtest',
		'This example only runs on Bitcoin regtest'
	);
	if (process.env.LND_FUNDING_ADDRESS) {
		await bitcoin('sendtoaddress', [process.env.LND_FUNDING_ADDRESS, 1]);
		await mine(6);
	}
	const feeAddresses = (process.env.LND_FEE_ADDRESSES ?? '')
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (feeAddresses.length) {
		await bitcoin('sendmany', [
			'',
			Object.fromEntries(feeAddresses.map((to) => [to, 0.0002]))
		]);
		await mine(6);
	}

	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-lightning-upstream-'));
	const mnemonic = generateMnemonic();
	const wallet = await makeWallet('upstream-interop', mnemonic);
	let host: Host | undefined;
	const dial = async (from: Host): Promise<void> => {
		if (from.node.listPeers().some((peer) => peer.pubkey === remoteHex)) return;
		await from.node.connectPeer(
			remoteHex,
			process.env.LND_P2P_HOST ?? '127.0.0.1',
			Number(process.env.LND_P2P_PORT),
			undefined,
			{ timeoutMs: 15000 }
		);
	};
	const nodeKey = (): string =>
		Buffer.from(host!.node.getNodeId(), 'hex').toString('base64');
	try {
		host = await startHost(
			'beignet',
			mnemonic,
			wallet,
			join(directory, 'node.sqlite'),
			undefined,
			{
				host: {
					allowLegacyHtlcSignatures: (peer) => peer === remoteHex,
					// litd v0.17.11 signals neither bit 6 nor 7 and derives the
					// first commitment from the negotiated configs.
					...(litd
						? {
								assumeNegotiatedChannelConfig: (peer): boolean =>
									peer === remoteHex
							}
						: {})
				},
				accepts: (peer) => peer === remoteHex,
				// This stack's only tapd is inside the peer, whose universe
				// is reached through its own client: the history of what a
				// channel is funded with is inserted there before each open.
				publish: false
			}
		);
		hosts.push(host);
		await dial(host);
		// Bits 6 and 7 say how the peer derives a channel's first commitment.
		console.log(
			`The peer's asset features (init record 65545): ${host.node
				.getPeerCustomRecords(remoteHex)
				.get(lightning.AUXILIARY_FEATURES_RECORD)
				?.toString('hex')}`
		);
		assert.equal(
			host.service.peerSupports(remote),
			true,
			'The peer does not take asset channels. This run needs lnd and tapd in one process, with the auxiliary channel hooks: a tapd on its own has none.'
		);
		// What the peer advertises decides the mode, and the mode the delays.
		assert.equal(
			host.node.getAuxiliaryHtlcMode(remoteHex),
			repaired ? 'fixed' : 'legacy'
		);
		assert.deepEqual(
			host.host.attachment.auxiliaryChannels.openingCsvPolicy?.(remoteHex),
			repaired ? undefined : { mode: 'symmetric' }
		);
		console.log(
			`The peer${litd ? ', litd v0.17.11,' : ''} takes asset channels, with ${
				repaired ? 'fixed HTLC outputs' : 'the legacy HTLC signatures'
			}.`
		);

		await host.adapter.minter.queue({
			name: 'Upstream interoperability credits',
			type: asset.AssetType.Normal,
			amount: UNITS
		});
		const batch = await host.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		const mint = await host.adapter.minter.waitForConfirmation(batch.batchId);
		assert.equal(mint.state, tapgarden.BatchState.Finalized);
		const minted = (await host.adapter.minter.listAssets()).find(
			(record) => record.name === 'Upstream interoperability credits'
		)!;
		const assetId = Buffer.from(minted.assetId, 'hex');

		/** The peer checks a funding against its universe: it is given the history first. */
		const publishProvenance = async (): Promise<void> => {
			for (const owned of await host!.adapter.freighter.listAssets()) {
				if (owned.assetId !== assetId.toString('hex') || owned.spent) continue;
				const history = await host!.adapter.stores.proofs.getProofFile(
					owned.assetId,
					owned.scriptKey,
					owned.anchorOutPoint
				);
				assert(history, 'The provenance of the funding must be at hand');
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
		const open = async (): Promise<Buffer> => {
			await publishProvenance();
			unwrap(await wallet.refreshWallet({}));
			const opened = await host!.service.openChannel({
				pendingChannelId: randomBytes(32),
				peer: remote,
				assets: [{ assetId, amount: CHANNEL_UNITS }],
				fundingSatoshis: 2_000_000n,
				pushMsat: 500_000_000n,
				feeRate: 1,
				maxFee: 10_000n,
				timeoutMs: 30000
			});
			await until('the funding is broadcast', async () => {
				const txid = view(host!, opened.channelId)?.fundingTxid;
				return !!txid && (await mempoolHas(txid));
			});
			await mine(6);
			await until(
				'the channel with the upstream peer is ready',
				async () => {
					// The service takes one look when asked and leaves no timer
					// running: a host asks on each new block, which is what
					// confirms the funding here.
					await host!.service.resume();
					if (
						normal(host!, opened.channelId) &&
						view(host!, opened.channelId)?.confirmed === true
					)
						return true;
					await mine(1);
					return false;
				},
				300000,
				() =>
					JSON.stringify(
						{
							engine: host!.node.getAuxiliaryChannelInfo(opened.channelId)
								?.state,
							library: view(host!, opened.channelId),
							peers: host!.node.listPeers().map((peer) => peer.pubkey)
						},
						(_key, value) =>
							typeof value === 'bigint'
								? value.toString()
								: value && value.type === 'Buffer'
									? Buffer.from(value.data).toString('hex')
									: value
					)
			);
			return opened.channelId;
		};
		/** Pays an invoice of the peer for this many units, to the end. */
		const payPeer = async (
			channelId: Buffer,
			units: bigint,
			memo: string
		): Promise<void> => {
			const before = view(host!, channelId)!;
			// tchrpc.AddInvoiceRequest at the pinned commit: the asset by
			// `asset_id` (or `group_key`), `asset_amount`, the peer to ask for
			// a price, and lnd's lnrpc.Invoice. `asset_min_amt` is left out,
			// which asks for the whole amount to be taken.
			// The peer prices an invoice over a channel only once the channel is
			// in its graph, a moment after both sides said it is ready: until
			// then lnd answers "edge not found", after the peer has already
			// asked this wallet for a quote that it keeps. So the graph is
			// waited for, and not the invoice retried.
			await until("the channel is in the peer's graph", async () => {
				const listed = await integratedRpc<{
					channels?: { chan_id?: string }[];
				}>('channels', { peer: nodeKey() });
				// lnd's RPC names the short channel ID `chan_id`.
				const scid = listed.channels?.[0]?.chan_id;
				if (!scid) return false;
				// And with this node's policy on it: tapd at the pinned commit
				// prices the invoice from the policy toward it, and a missing
				// one ends AddInvoice in a nil pointer dereference.
				try {
					const edge = await integratedRpc<{
						node1_policy?: unknown;
						node2_policy?: unknown;
					}>('channel-info', { chan_id: scid });
					return !!edge.node1_policy && !!edge.node2_policy;
				} catch {
					return false;
				}
			});
			const invoice = await integratedRpc<{
				invoice_result: { payment_request: string };
			}>('invoice', {
				asset_id: assetId.toString('base64'),
				asset_amount: units.toString(),
				peer_pubkey: nodeKey(),
				invoice_request: { memo, expiry: '600', private: true }
			});
			const priced = await host!.service.quotePayment({
				invoice: invoice.invoice_result.payment_request,
				asset: { assetId },
				channelId
			});
			assert.equal(priced.assetAmount, units);
			await host!.service.payInvoice({
				quoteId: priced.quoteId,
				maxAssetAmount: priced.assetAmount
			});
			await until('the payment to the upstream peer ends', async () => {
				await host!.service.resume();
				return host!.service.payment(priced.paymentHash)?.status !== 'pending';
			});
			assert.equal(
				host!.service.payment(priced.paymentHash)?.status,
				'complete'
			);
			// The settled HTLC leaves both commitments a moment after the payer
			// holds the preimage, and until then its units are on neither side:
			// this side was debited when it offered the HTLC, the peer's side is
			// credited only then.
			await until('the payment has left both commitments', async () => {
				await host!.service.resume();
				const now = view(host!, channelId);
				return (
					now?.localAssetBalance === before.localAssetBalance - units &&
					now.remoteAssetBalance === before.remoteAssetBalance + units
				);
			});
		};

		// 1. Open, and pay the peer.
		const first = await open();
		await payPeer(first, 750n, 'Asset channel interoperability');
		console.log('1. Opened a channel with the peer and paid its invoice.');

		// 2. The peer pays an invoice of this wallet.
		const quoted = await host.service.quoteInvoice({
			asset: { assetId },
			amount: 500n,
			peer: remote,
			expirySeconds: 600
		});
		const received = await host.service.createInvoice({
			quoteId: quoted.quoteId,
			expirySeconds: 600
		});
		// The request is tapd's tchrpc.SendPaymentRequest at the pinned commit
		// (taprpc/tapchannelrpc/tapchannel.proto), and these are the fields its
		// handler reads on this path (SendPayment in rpcserver/rpcserver.go).
		// The asset is named by `asset_id` or by `group_key`, never both. With
		// records for the first hop in `payment_request` the handler takes the
		// price as agreed and hands the payment to lnd as it is: it asks no
		// peer for a quote, so `peer_pubkey`, `allow_overpay` and `rfq_id` are
		// not read. `rfq_id` in their place would not do: it must name a quote
		// this tapd asked a peer for, and the quote here is the one this wallet
		// asked the peer for when it made the invoice. The records carry the
		// whole amount, so the payment is one part. `payment_request` is lnd's
		// routerrpc.SendPaymentRequest, whose last field is
		// `first_hop_custom_records`.
		const reverse = await integratedRpc<{
			payment_result?: { status: string; failure_reason?: string };
		}>('pay', {
			asset_id: assetId.toString('base64'),
			payment_request: {
				payment_request: received.bolt11,
				timeout_seconds: 60,
				fee_limit_msat: '0',
				max_parts: 1,
				no_inflight_updates: true,
				first_hop_custom_records: Object.fromEntries(
					Array.from(
						lightning.htlcToCustomRecords({
							balances: [{ assetId, amount: 500n }],
							rfqId: quoted.quoteId
						}),
						([type, value]) => [type.toString(), value.toString('base64')]
					)
				)
			}
		});
		assert.equal(
			reverse.payment_result?.status,
			'SUCCEEDED',
			`The peer's payment ended ${reverse.payment_result?.status}: ${reverse.payment_result?.failure_reason}`
		);
		await until('the invoice reads paid', async () => {
			await host!.service.resume();
			return host!.service
				.invoices()
				.some(
					(item) =>
						item.paymentHash.equals(received.paymentHash) &&
						item.status === 'paid'
				);
		});
		// The units are this side's once the settled HTLC has left both
		// commitments, a moment after the invoice reads paid.
		await until(
			'the payment from the peer has left both commitments',
			async () => {
				await host!.service.resume();
				const now = view(host!, first);
				return (
					now?.localAssetBalance === 750n && now.remoteAssetBalance === 250n
				);
			}
		);
		assert.equal(view(host, first)!.localAssetBalance, 750n);
		console.log('2. Asset payments settled in both directions.');

		// 3. Both restart.
		host = hosts[0] = await restart(host);
		await execute('docker', [...COMPOSE, 'restart', 'integrated']);
		await until(
			'the channel is back after both restarts',
			async () => {
				await dial(host!);
				await host!.service.resume();
				return normal(host!, first);
			},
			180000
		);
		assert.equal(view(host, first)!.localAssetBalance, 750n);
		console.log('3. Both implementations restarted and took the channel up.');

		// 4. Cooperative close.
		await host.service.closeChannel({ channelId: first });
		await until(
			'the cooperative close returns both balances',
			async () => {
				await mine(1);
				await host!.service.resume();
				await host!.service.recovery.resume(first);
				return (
					(await assetBalance(host!, assetId)) === 1750n &&
					(await remoteBalance()) === 250n
				);
			},
			300000
		);
		console.log(`4. Cooperative close accounted for all ${UNITS} units.`);

		// 5. A second channel, force closed from this side.
		const second = await open();
		await payPeer(second, 400n, 'Force close interoperability');
		await host.service.closeChannel({ channelId: second, force: true });
		// This side's share waits out the channel's delay, 144 blocks on both
		// sides with this peer, and a look of the recovery may wait on a
		// confirmation: blocks come from a miner of their own meanwhile.
		let mining = true;
		const miner = (async (): Promise<void> => {
			while (mining) {
				await mine(1);
				await new Promise((resolve) => setTimeout(resolve, 400));
			}
		})();
		try {
			await until(
				'the force close returns both balances',
				async () => {
					await host!.service.resume();
					await host!.service.recovery.resume(second);
					return (
						(await assetBalance(host!, assetId)) === 1350n &&
						(await remoteBalance()) === 650n
					);
				},
				900000
			);
		} finally {
			mining = false;
			await miner;
		}
		console.log(
			`5. Force close accounted for all ${UNITS} units across both implementations.`
		);
	} finally {
		if (host) stopHost(host);
		await wallet.stop();
		if (process.env.KEEP_LIGHTNING_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};

if (require.main === module)
	void main().catch((error) => {
		console.error(error instanceof Error ? error.stack : error);
		process.exitCode = 1;
	});
