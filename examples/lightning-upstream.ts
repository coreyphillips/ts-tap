/**
 * A Beignet node carries Taproot Asset channels with the upstream
 * implementation: lnd and tapd in one process, built at the pinned commit
 * by `docker/native-interop`.
 *
 * The node opens a channel with its own assets, pays an invoice of the
 * peer, is paid by it, both restart, the peer pays an ordinary invoice of
 * the wallet over the channel, the channel closes cooperatively, and a
 * second one is force closed. Every unit is accounted for in the two
 * wallets after each close.
 *
 * A third channel shows the wallet refusing an ordinary payment to a hold
 * invoice of its own, which would stay on the channel while held: nothing
 * is held or moved, and the channel pays and closes as before. The peer
 * pays the ordinary invoices with lnd's own router, pinned to the asset
 * channel, and the example has no ordinary channel: the steps show the
 * wallet taking or refusing a plain HTLC over an asset channel, not lnd
 * choosing that channel.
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
import { asset, lightning, proof, tapchannelmsg, tapgarden } from 'ts-tap';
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
/**
 * What the wallet pays the peer over the channel of step 7 after the
 * refusal. The peer takes no asset invoice under 354 units at the rate of
 * this stack.
 */
const PAID_AFTER_REFUSAL = 400n;
/** The ordinary invoice of step 4, paid by the peer over the asset channel. */
const PLAIN_MSAT = 2_000_000n;
/** The ordinary hold invoice of step 7, which the wallet refuses over the asset channel. */
const HELD_MSAT = 20_000_000n;
const repaired = process.env.NATIVE_INTEROP_REPAIR_UPSTREAM === '1';
/** The client's methods that lnd answers; tapd answers the others. */
const LND_METHODS = new Set([
	'track-payment',
	'send-payment',
	'send-route',
	'sign-message',
	'close-channel',
	'closed-channels',
	'lookup-invoice',
	'channels',
	'channel-info'
]);

/** A line of the engine's structured log. */
interface EngineLog {
	category: string;
	action: string;
	data: Record<string, unknown>;
}
/**
 * What the steps of an ordinary payment ask of the engine beyond the
 * example's Host type, which is written for an engine without asset
 * channels.
 */
interface OrdinaryReads {
	on(event: 'log', listener: (entry: EngineLog) => void): void;
	createInvoice(request: {
		amountMsat: bigint;
		description: string;
		expiry: number;
		hold?: boolean;
	}): { bolt11: string; paymentHash: Buffer };
	getPayment(
		paymentHash: Buffer
	): { status: string; amountMsat: bigint } | undefined;
}
/** lnd's lnrpc.Payment, as far as these steps read it. */
interface PeerPayment {
	status?: string;
	failure_reason?: string;
	htlcs?: { route?: { hops?: { chan_id?: string }[] } }[];
}
/** lnd's lnrpc.Channel, as far as these steps read it. */
interface PeerChannel {
	chan_id?: string;
	channel_point?: string;
	active?: boolean;
}
/** lnd's lnrpc.ChannelCloseSummary, as far as these steps read it. */
interface PeerClosed {
	channel_point?: string;
	closing_tx_hash?: string;
}
/** A transaction as bitcoind decodes it, as far as these steps read it. */
interface DecodedTx {
	txid: string;
	confirmations?: number;
	vout: { n: number; value: number; scriptPubKey: { hex: string } }[];
}
const satoshis = (btc: number): bigint => BigInt(Math.round(btc * 1e8));
const printable = (value: unknown): string =>
	JSON.stringify(value, (_key, item: unknown) =>
		typeof item === 'bigint'
			? item.toString()
			: item instanceof Uint8Array
				? Buffer.from(item).toString('hex')
				: (item as { type?: string } | null)?.type === 'Buffer'
					? Buffer.from((item as { data: number[] }).data).toString('hex')
					: item
	);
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
	const engineOf = (of: Host): OrdinaryReads =>
		of.node as unknown as OrdinaryReads;
	/** What the engine logged, across restarts: read by the ordinary payments. */
	const logged: EngineLog[] = [];
	const listen = (to: Host): void =>
		engineOf(to).on('log', (entry) => {
			logged.push(entry);
		});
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
		listen(host);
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

		/** Mints this many units of an asset of this name, in one output. */
		const mintAsset = async (
			name: string,
			amount: bigint,
			group: { newGroup?: boolean; groupKey?: Buffer } = {}
		): Promise<Buffer> => {
			unwrap(await wallet.refreshWallet({}));
			await host!.adapter.minter.queue({
				name,
				type: asset.AssetType.Normal,
				...group,
				amount
			});
			const batch = await host!.adapter.minter.finalize({ feeRate: 1 });
			await mine();
			const mint = await host!.adapter.minter.waitForConfirmation(
				batch.batchId
			);
			assert.equal(mint.state, tapgarden.BatchState.Finalized);
			const minted = (await host!.adapter.minter.listAssets()).find(
				(record) => record.name === name
			)!;
			return Buffer.from(minted.assetId, 'hex');
		};
		const assetId = await mintAsset('Upstream interoperability credits', UNITS);

		/** The peer checks a funding against its universe: it is given the history first. */
		const publishProvenance = async (id: Buffer): Promise<void> => {
			for (const owned of await host!.adapter.freighter.listAssets()) {
				if (owned.assetId !== id.toString('hex') || owned.spent) continue;
				const history = await host!.adapter.stores.proofs.getProofFile(
					owned.assetId,
					owned.scriptKey,
					owned.anchorOutPoint
				);
				assert(history, 'The provenance of the funding must be at hand');
				for (const entry of proof.decodeFile(history).proofs) {
					const transition = proof.decodeProof(entry.proofBytes);
					const outpoint = proof.proofOutPoint(transition);
					const key = {
						id: {
							...(transition.asset.groupKey
								? {
										group_key_str: transition.asset.groupKey.groupPubKey
											.subarray(1)
											.toString('hex')
									}
								: {
										asset_id_str: asset
											.assetId(transition.asset)
											.toString('hex')
									}),
							proof_type: asset.isGenesisAsset(transition.asset)
								? 'PROOF_TYPE_ISSUANCE'
								: 'PROOF_TYPE_TRANSFER'
						},
						leaf_key: {
							op: {
								hash_str: Buffer.from(outpoint.hash).reverse().toString('hex'),
								index: outpoint.index
							},
							script_key_str: transition.asset.scriptKey.toString('hex')
						}
					};
					await integratedRpc('insert-proof', {
						key,
						asset_leaf: { proof: entry.proofBytes.toString('base64') }
					});
					if (transition.asset.groupKey) {
						const found = await integratedRpc<{
							asset_leaf: { proof: string };
						}>('query-proof', key);
						assert.deepEqual(
							Buffer.from(found.asset_leaf.proof, 'base64'),
							entry.proofBytes
						);
					}
				}
			}
		};
		const remoteBalance = async (id = assetId): Promise<bigint> => {
			const result = await integratedRpc<{
				asset_balances?: Record<string, { balance: string }>;
			}>('balance', {
				asset_id: true,
				asset_filter: id.toString('base64')
			});
			return BigInt(
				result.asset_balances?.[id.toString('hex')]?.balance ?? '0'
			);
		};
		const open = async (
			id = assetId,
			assets = [{ assetId: id, amount: CHANNEL_UNITS }],
			groupKey?: Buffer
		): Promise<Buffer> => {
			for (const coin of assets) await publishProvenance(coin.assetId);
			unwrap(await wallet.refreshWallet({}));
			const opened = await host!.service.openChannel({
				pendingChannelId: randomBytes(32),
				peer: remote,
				assets,
				...(groupKey ? { groupKey } : {}),
				fundingSatoshis: 2_000_000n,
				pushMsat: 500_000_000n,
				feeRate: 1,
				maxFee: 10_000n,
				timeoutMs: groupKey ? 120000 : 30000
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
		/** lnd's record of this channel while it is open, by its funding. */
		const peerChannel = async (
			channelId: Buffer
		): Promise<PeerChannel | undefined> => {
			const funding = view(host!, channelId)?.fundingTxid;
			const listed = await integratedRpc<{ channels?: PeerChannel[] }>(
				'channels',
				{ peer: nodeKey() }
			);
			return listed.channels?.find(
				(channel) =>
					!!funding && channel.channel_point?.split(':')[0] === funding
			);
		};
		/**
		 * Waits until the channel is in the peer's graph with both sides'
		 * policies: lnd neither routes over a channel nor prices an invoice
		 * over it before then.
		 */
		const inPeersGraph = async (channelId: Buffer): Promise<void> =>
			until("the channel is in the peer's graph", async () => {
				// lnd's RPC names the short channel ID `chan_id`.
				const scid = (await peerChannel(channelId))?.chan_id;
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
		/** Pays an invoice of the peer for this many units, to the end. */
		const payPeer = async (
			channelId: Buffer,
			units: bigint,
			memo: string,
			id = assetId,
			groupKey?: Buffer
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
			await inPeersGraph(channelId);
			const invoice = await integratedRpc<{
				invoice_result: { payment_request: string };
			}>('invoice', {
				...(groupKey
					? { group_key: groupKey.toString('base64') }
					: { asset_id: id.toString('base64') }),
				asset_amount: units.toString(),
				peer_pubkey: nodeKey(),
				invoice_request: { memo, expiry: '600', private: true }
			});
			const priced = await host!.service.quotePayment({
				invoice: invoice.invoice_result.payment_request,
				asset: groupKey ? { groupKey } : { assetId: id },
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
		/**
		 * The peer pays an ordinary invoice of this wallet itself, with
		 * lnd's router (routerrpc.SendPaymentRequest), pinned to the asset
		 * channel by lnd's ID for it: the HTLC carries no asset records. The
		 * client answers with the payment once it has succeeded or failed,
		 * as one the wallet settles or refuses does within the call, and
		 * ends a call after 120 seconds with an error.
		 */
		const peerPays = (
			bolt11: string,
			peerChannelId: string
		): Promise<PeerPayment> =>
			integratedRpc<PeerPayment>('send-payment', {
				payment_request: bolt11,
				timeout_seconds: 60,
				fee_limit_msat: '0',
				max_parts: 1,
				// A decimal string: an ID of lnd's can exceed 2^53.
				outgoing_chan_ids: [peerChannelId],
				no_inflight_updates: true
			});
		/** lnd's summary of a channel it has closed, by its funding outpoint. */
		const peerClosed = async (
			channelPoint: string
		): Promise<PeerClosed | undefined> =>
			(
				await integratedRpc<{ channels?: PeerClosed[] }>('closed-channels', {})
			).channels?.find((closed) => closed.channel_point === channelPoint);
		/**
		 * The HTLC of this hash came in once, on this channel, for this
		 * amount, and was not refused: the engine logs an HTLC the wallet's
		 * provider refuses, and fails it back.
		 */
		const arrived = (
			paymentHash: Buffer,
			channelId: Buffer,
			amountMsat: bigint
		): void => {
			const received = logged.filter(
				(entry) =>
					entry.category === 'htlc' &&
					entry.action === 'received' &&
					entry.data.paymentHash === paymentHash.toString('hex')
			);
			for (const entry of received) {
				const refused = logged.find(
					(other) =>
						other.category === 'htlc' &&
						other.action === 'refused_by_asset_provider' &&
						other.data.channelId === entry.data.channelId &&
						other.data.htlcId === entry.data.htlcId
				);
				assert.equal(
					refused,
					undefined,
					`The wallet refused the peer's ordinary HTLC over the asset channel: ${String(refused?.data.reason)}`
				);
			}
			assert.deepEqual(
				received.map((entry) => [entry.data.channelId, entry.data.amountMsat]),
				[[channelId.toString('hex'), amountMsat.toString()]],
				'The ordinary HTLC did not come in once, on the asset channel'
			);
		};
		/** A transaction of the chain, when it has confirmed. */
		const confirmedTx = async (
			txid: string
		): Promise<DecodedTx | undefined> => {
			const decoded = await bitcoin<DecodedTx>('getrawtransaction', [
				txid,
				true
			]);
			return decoded.confirmations ? decoded : undefined;
		};
		/**
		 * Mines until a channel closed by force has brought both wallets to
		 * these units. A side's share waits out the channel's delay, 144
		 * blocks on both sides with this peer, and a look of the recovery may
		 * wait on a confirmation: blocks come from a miner of their own
		 * meanwhile.
		 */
		const closedOut = async (
			label: string,
			channelId: Buffer,
			[walletUnits, peerUnits]: [bigint, bigint]
		): Promise<void> => {
			let mining = true;
			const miner = (async (): Promise<void> => {
				while (mining) {
					await mine(1);
					await new Promise((resolve) => setTimeout(resolve, 400));
				}
			})();
			const seen: Record<string, unknown> = {};
			try {
				await until(
					label,
					async () => {
						await host!.service.resume();
						await host!.service.recovery.resume(channelId);
						seen.wallet = await assetBalance(host!, assetId);
						seen.peer = await remoteBalance();
						return seen.wallet === walletUnits && seen.peer === peerUnits;
					},
					900000,
					() => printable({ ...seen, expected: [walletUnits, peerUnits] })
				);
			} finally {
				mining = false;
				await miner;
			}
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
		listen(host);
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

		// 4. The peer pays an ordinary invoice of this wallet, in bitcoin over
		// the asset channel: the wallet's side of the channel takes the
		// bitcoin, the units stay where they were, and an asset payment goes
		// over the channel after it.
		const plainBefore = host.node.getChannel(first)!;
		const ordinary = engineOf(host).createInvoice({
			amountMsat: PLAIN_MSAT,
			description: 'Ordinary payment over the asset channel',
			expiry: 600
		});
		// After the restarts lnd sends over the channel once its link is up
		// again, a moment after the wallet has the channel back.
		await until(
			'the peer has the channel active again',
			async () => (await peerChannel(first))?.active === true
		);
		const firstPeer = (await peerChannel(first))!;
		const plain = await peerPays(ordinary.bolt11, firstPeer.chan_id!);
		arrived(ordinary.paymentHash, first, PLAIN_MSAT);
		assert.equal(
			plain.status,
			'SUCCEEDED',
			`The peer's ordinary payment ended ${plain.status}: ${plain.failure_reason}`
		);
		assert.deepEqual(
			plain.htlcs?.map((htlc) => htlc.route?.hops?.[0]?.chan_id),
			[firstPeer.chan_id]
		);
		await until('the ordinary payment has left both commitments', async () => {
			await host!.service.resume();
			const raw = host!.node.getRawChannel(first)!;
			return (
				host!.node.getChannel(first)?.localBalanceMsat ===
					plainBefore.localBalanceMsat + PLAIN_MSAT &&
				!raw.isAwaitingRemoteRevocation() &&
				!raw.getFullState().needsCommitment
			);
		});
		assert.equal(
			host.node.getChannel(first)!.remoteBalanceMsat,
			plainBefore.remoteBalanceMsat - PLAIN_MSAT
		);
		assert.equal(
			engineOf(host).getPayment(ordinary.paymentHash)?.status,
			'COMPLETED'
		);
		assert.equal(view(host, first)!.localAssetBalance, 750n);
		assert.equal(view(host, first)!.remoteAssetBalance, 250n);
		await payPeer(first, 400n, 'An asset payment after an ordinary one');
		console.log(
			'4. The peer paid an ordinary invoice of this wallet over the asset channel, and an asset payment went after it.'
		);

		// 5. Cooperative close. The bitcoin of the channel, the ordinary
		// payment's included, is split by the balances it closed at. Each
		// side that holds units has them on an output of its own beside its
		// bitcoin: the wallet's two outputs, the one in its records of units
		// and the one at its own address, are its side less the fee, which
		// the wallet pays, and the others the peer's side.
		const closingAt = host.node.getChannel(first)!;
		await host.service.closeChannel({ channelId: first });
		await until(
			'the cooperative close returns both balances',
			async () => {
				await mine(1);
				await host!.service.resume();
				await host!.service.recovery.resume(first);
				return (
					(await assetBalance(host!, assetId)) === 1350n &&
					(await remoteBalance()) === 650n
				);
			},
			300000
		);
		let together: PeerClosed | undefined;
		await until("the peer's record of the cooperative close", async () => {
			together = await peerClosed(firstPeer.channel_point!);
			return !!together?.closing_tx_hash;
		});
		const closing = (await confirmedTx(together!.closing_tx_hash!))!;
		const closed = closing.vout.reduce(
			(sum, output) => sum + satoshis(output.value),
			0n
		);
		const closingFee = 2_000_000n - closed;
		let ours = 0n;
		await until(
			"the wallet's outputs of the cooperative close",
			async () => {
				unwrap(await wallet.refreshWallet({}));
				const held = new Set([
					...(await host!.adapter.freighter.listUtxos()).map(
						(utxo) => utxo.outPoint
					),
					...wallet.listUtxos().map((utxo) => `${utxo.tx_hash}:${utxo.tx_pos}`)
				]);
				ours = closing.vout
					.filter((output) => held.has(`${closing.txid}:${output.n}`))
					.reduce((sum, output) => sum + satoshis(output.value), 0n);
				return ours === closingAt.localBalanceMsat / 1000n - closingFee;
			},
			120000,
			() =>
				`The wallet holds ${ours} sat of the close, which pays ${printable(
					closing.vout.map((output) => output.value)
				)} for a fee of ${closingFee}`
		);
		assert.equal(
			closed - ours,
			closingAt.remoteBalanceMsat / 1000n,
			"The peer's outputs of the close are not its side of the channel"
		);
		console.log(`5. Cooperative close accounted for all ${UNITS} units.`);

		// 6. A second channel, force closed from this side.
		const second = await open();
		await payPeer(second, 400n, 'Force close interoperability');
		await host.service.closeChannel({ channelId: second, force: true });
		await closedOut('the force close returns both balances', second, [
			950n,
			1050n
		]);
		console.log(
			`6. Force close accounted for all ${UNITS} units across both implementations.`
		);

		// 7. The peer pays an ordinary hold invoice of this wallet over an
		// asset channel, and the wallet refuses it: a held HTLC would stay on
		// the channel while held. Nothing is held and nothing moves, and the
		// channel goes on: an asset payment goes over it afterwards, and it
		// closes together with every unit home. It is funded with an asset
		// minted for it.
		const heldId = await mintAsset('Ordinary hold credits', CHANNEL_UNITS);
		const third = await open(heldId);
		// lnd sends over a channel only once its link is up and the channel
		// is in its graph, a moment after the wallet has the channel ready.
		await until(
			'the peer has the new channel active',
			async () => (await peerChannel(third))?.active === true
		);
		await inPeersGraph(third);
		const thirdPeer = (await peerChannel(third))!;
		const holdBefore = host.node.getChannel(third)!;
		const unitsBefore = view(host, third)!;
		const hold = engineOf(host).createInvoice({
			amountMsat: HELD_MSAT,
			description: 'Ordinary hold invoice over the asset channel',
			expiry: 600,
			hold: true
		});
		const holdHash = hold.paymentHash.toString('hex');
		const refusedPayment = await peerPays(hold.bolt11, thirdPeer.chan_id!);
		const cameIn = logged.filter(
			(entry) =>
				entry.category === 'htlc' &&
				entry.action === 'received' &&
				entry.data.paymentHash === holdHash
		);
		assert.deepEqual(
			cameIn.map((entry) => [entry.data.channelId, entry.data.amountMsat]),
			[[third.toString('hex'), HELD_MSAT.toString()]],
			`The ordinary HTLC did not come in once, on the asset channel: the peer's payment ended ${refusedPayment.status}: ${refusedPayment.failure_reason}`
		);
		const refusal = logged.find(
			(entry) =>
				entry.category === 'htlc' &&
				entry.action === 'refused_by_asset_provider' &&
				entry.data.channelId === cameIn[0].data.channelId &&
				entry.data.htlcId === cameIn[0].data.htlcId
		);
		assert.match(
			String(refusal?.data.reason),
			/hold invoice/i,
			`The wallet did not refuse the ordinary HTLC for its hold invoice: ${String(refusal?.data.reason)}`
		);
		assert.equal(
			refusedPayment.status,
			'FAILED',
			`The peer's payment of the hold invoice ended ${refusedPayment.status}`
		);
		assert.equal(
			refusedPayment.failure_reason,
			'FAILURE_REASON_INCORRECT_PAYMENT_DETAILS',
			`The peer's payment of the hold invoice failed for ${refusedPayment.failure_reason}`
		);
		await until('the refused HTLC has left both commitments', async () => {
			await host!.service.resume();
			const raw = host!.node.getRawChannel(third)!;
			const now = host!.node.getChannel(third);
			return (
				!raw.isAwaitingRemoteRevocation() &&
				!raw.getFullState().needsCommitment &&
				now?.localBalanceMsat === holdBefore.localBalanceMsat &&
				now.remoteBalanceMsat === holdBefore.remoteBalanceMsat
			);
		});
		assert.equal(
			view(host, third)!.localAssetBalance,
			unitsBefore.localAssetBalance
		);
		assert.equal(
			view(host, third)!.remoteAssetBalance,
			unitsBefore.remoteAssetBalance
		);
		assert.equal(
			host.node
				.listHoldInvoices()
				.find((listed) => listed.paymentHash === holdHash)?.state,
			'OPEN',
			'The hold invoice is not listed open, with no HTLC held, after the refusal'
		);
		assert.notEqual(
			engineOf(host).getPayment(hold.paymentHash)?.status,
			'COMPLETED'
		);
		assert.deepEqual(host.node.cancelHoldInvoice(hold.paymentHash), {
			htlcsFailed: 0
		});
		assert.equal(
			host.node
				.listHoldInvoices()
				.find((listed) => listed.paymentHash === holdHash)?.state,
			'CANCELLED'
		);
		assert.equal(
			normal(host, third),
			true,
			'The asset channel is not open after the refusal'
		);
		await payPeer(
			third,
			PAID_AFTER_REFUSAL,
			'An asset payment after a refused hold',
			heldId
		);
		await host.service.closeChannel({ channelId: third });
		await until(
			'the cooperative close returns both balances',
			async () => {
				await mine(1);
				await host!.service.resume();
				await host!.service.recovery.resume(third);
				return (
					(await assetBalance(host!, heldId)) ===
						CHANNEL_UNITS - PAID_AFTER_REFUSAL &&
					(await remoteBalance(heldId)) === PAID_AFTER_REFUSAL
				);
			},
			300000
		);
		console.log(
			'7. The wallet refused an ordinary payment to its hold invoice over the asset channel, which then paid and closed together.'
		);
		const anchorId = await mintAsset('Interoperability group anchor', 100n, {
			newGroup: true
		});
		const anchor = (await host.adapter.minter.listAssets()).find(
			(item) => item.assetId === anchorId.toString('hex')
		)!;
		const groupKey = Buffer.from(anchor.groupKey!, 'hex');
		await publishProvenance(anchorId);
		const grouped: lightning.AssetBalance[] = [];
		const change = 25n;
		for (const [index, amount] of [200n, 300n, 500n].entries()) {
			const id = await mintAsset(
				`Interoperability issuance ${index}`,
				amount + change,
				{ groupKey }
			);
			grouped.push({ assetId: id, amount });
		}
		const channelId = await open(grouped[0].assetId, grouped, groupKey);
		const point = (await peerChannel(channelId))?.channel_point;
		assert(point);
		await payPeer(
			channelId,
			650n,
			'Several issuances of one group',
			grouped[0].assetId,
			groupKey
		);
		const settled = view(host, channelId)!;
		assert.deepEqual(settled.groupKey, groupKey);
		assert.equal(settled.localAssetBalance, 350n);
		assert.equal(settled.remoteAssetBalance, 650n);
		const proposals = new Map<string, tapchannelmsg.Commitment>();
		const provider = host.host.attachment.auxiliaryChannels.provider;
		const build = provider.buildClose.bind(provider);
		provider.buildClose = (ctx): ReturnType<typeof build> => {
			const built = build(ctx);
			if (ctx.state.channelId?.equals(channelId)) {
				const proposal = tapchannelmsg.decodeCommitment(built.customData);
				const tx = [...proposal.localAssets, ...proposal.remoteAssets][0].proof
					.anchorTx;
				proposals.set(
					Buffer.from(proof.txid(tx)).reverse().toString('hex'),
					proposal
				);
			}
			return built;
		};
		await host.service.closeChannel({ channelId });
		let closedGroup: PeerClosed | undefined;
		await until(
			'the upstream peer confirms the agreed group close',
			async () => {
				await mine(1);
				closedGroup = await peerClosed(point);
				return !!closedGroup?.closing_tx_hash;
			},
			300000
		);
		const agreed = proposals.get(closedGroup!.closing_tx_hash!);
		assert(
			agreed,
			'the confirmed upstream close differs from every wallet proposal'
		);
		const units = (outputs: tapchannelmsg.AssetOutput[], id: Buffer): bigint =>
			outputs
				.filter((out) => out.assetId.equals(id))
				.reduce((total, out) => total + out.amount, 0n);
		for (const { assetId: id, amount } of grouped) {
			const own = units(agreed.localAssets, id),
				peer = units(agreed.remoteAssets, id);
			assert.equal(own + peer, amount);
			await until(
				'the grouped close returns each agreed issuance',
				async () => {
					await mine(1);
					await host!.service.resume();
					await host!.service.recovery.resume(channelId);
					return (
						(await assetBalance(host!, id)) === own + change &&
						(await remoteBalance(id)) === peer
					);
				},
				300000
			);
			for (const record of await host.adapter.freighter.listAssets()) {
				if (
					record.assetId !== id.toString('hex') ||
					record.spent ||
					record.watchOnly
				)
					continue;
				const file: Buffer = await host.adapter.freighter.exportProof(
					id,
					Buffer.from(record.scriptKey, 'hex'),
					record.anchorOutPoint
				);
				assert.equal(
					(
						await integratedRpc<{ valid: boolean }>('verify-proof', {
							raw_proof_file: file.toString('base64')
						})
					).valid,
					true
				);
			}
			const list = await integratedRpc<{
				assets?: {
					asset_genesis: { asset_id: string };
					script_key: string;
					amount: string;
					is_spent?: boolean;
				}[];
			}>('assets', {});
			let peerProofUnits = 0n;
			for (const coin of list.assets ?? []) {
				if (
					coin.is_spent ||
					!Buffer.from(coin.asset_genesis.asset_id, 'base64').equals(id)
				)
					continue;
				const { raw_proof_file } = await integratedRpc<{
					raw_proof_file: string;
				}>('export-proof', {
					asset_id: coin.asset_genesis.asset_id,
					script_key: coin.script_key
				});
				assert.equal(
					(
						await integratedRpc<{ valid: boolean }>('verify-proof', {
							raw_proof_file
						})
					).valid,
					true
				);
				const last = proof.fileLastProof(
					proof.decodeFile(Buffer.from(raw_proof_file, 'base64'))
				);
				assert.deepEqual(asset.assetId(last.asset), id);
				assert.equal(last.asset.amount, BigInt(coin.amount));
				peerProofUnits += last.asset.amount;
			}
			assert.equal(peerProofUnits, peer);
		}
		console.log(
			'8. The peer and wallet closed a three-issuance group channel and verified the per-ID receipts.'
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
