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
 * Three more channels each hold an ordinary payment of the peer to a hold
 * invoice of the wallet when they close by force: the wallet closes and
 * settles, the peer closes and the wallet settles, and the wallet closes
 * and cancels, which leaves the HTLC to the peer at its expiry. The peer
 * pays each with lnd's own router, pinned to the asset channel, and the
 * example has no ordinary channel: the steps show the wallet taking a
 * plain HTLC over an asset channel, not lnd choosing that channel.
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
import { createHash, randomBytes } from 'crypto';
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
/**
 * Each channel of steps 7 to 9 is funded with an asset minted for it, in
 * one output, and the peer is paid this many of its units first, so that
 * both sides of the commitment hold units. The peer takes no asset invoice
 * under 354 units at the rate of this stack.
 */
const CASE_PAID = 400n;
/** The ordinary invoice of step 4, paid by the peer over the asset channel. */
const PLAIN_MSAT = 2_000_000n;
/**
 * The ordinary hold invoices of steps 7 to 9, and the final CLTV delta
 * they ask for. After a force close the wallet takes a settle on chain
 * only while the HTLC's expiry is more than 18 blocks away, and cancels a
 * held HTLC by itself at 18 blocks: the blocks of a close fit well inside.
 */
const HELD_MSAT = 20_000_000n;
const HELD_FINAL_CLTV = 144;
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
/** An output a channel monitor of the engine follows. */
interface MonitoredOutput {
	txid: string;
	outputIndex: number;
	amount: bigint;
	outputType: string;
	status: string;
	paymentHash?: Uint8Array | string;
	isSecondLevelHtlc?: boolean;
	resolutionTxid?: string;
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
		paymentHash?: Buffer;
		minFinalCltvExpiry?: number;
	}): { bolt11: string; paymentHash: Buffer };
	getPayment(
		paymentHash: Buffer
	): { status: string; amountMsat: bigint; receivedMsat?: bigint } | undefined;
	getChannelMonitorState(channelId: Buffer):
		| {
				commitmentBroadcast: {
					txid: string;
					commitmentType: string;
					trackedOutputs: MonitoredOutput[];
				} | null;
				trackedOutputs: MonitoredOutput[];
		  }
		| undefined;
}
/** lnd's lnrpc.Payment, as far as these steps read it. */
interface PeerPayment {
	status?: string;
	failure_reason?: string;
	payment_preimage?: string;
	htlcs?: { route?: { hops?: { chan_id?: string }[] } }[];
}
/** lnd's lnrpc.Channel, as far as these steps read it. */
interface PeerChannel {
	chan_id?: string;
	channel_point?: string;
	pending_htlcs?: {
		incoming?: boolean;
		amount?: string;
		hash_lock?: string;
		expiration_height?: number;
	}[];
}
/** lnd's lnrpc.ChannelCloseSummary, as far as these steps read it. */
interface PeerClosed {
	channel_point?: string;
	closing_tx_hash?: string;
	close_type?: string;
	settled_balance?: string;
	resolutions?: {
		resolution_type?: string;
		outcome?: string;
		amount_sat?: string;
		sweep_txid?: string;
	}[];
}
/** A transaction as bitcoind decodes it, as far as these steps read it. */
interface DecodedTx {
	txid: string;
	confirmations?: number;
	vin: { txid?: string; vout?: number; txinwitness?: string[] }[];
	vout: { n: number; value: number; scriptPubKey: { hex: string } }[];
}
const satoshis = (btc: number): bigint => BigInt(Math.round(btc * 1e8));
/** A payment hash as a copy of the engine's state holds it. */
const hashOf = (value: Uint8Array | string | undefined): string =>
	value === undefined
		? ''
		: typeof value === 'string'
			? value
			: Buffer.from(value).toString('hex');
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
		const mintAsset = async (name: string, amount: bigint): Promise<Buffer> => {
			await host!.adapter.minter.queue({
				name,
				type: asset.AssetType.Normal,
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
		const open = async (id = assetId): Promise<Buffer> => {
			await publishProvenance(id);
			unwrap(await wallet.refreshWallet({}));
			const opened = await host!.service.openChannel({
				pendingChannelId: randomBytes(32),
				peer: remote,
				assets: [{ assetId: id, amount: CHANNEL_UNITS }],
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
		/** Pays an invoice of the peer for this many units, to the end. */
		const payPeer = async (
			channelId: Buffer,
			units: bigint,
			memo: string,
			id = assetId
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
			const invoice = await integratedRpc<{
				invoice_result: { payment_request: string };
			}>('invoice', {
				asset_id: id.toString('base64'),
				asset_amount: units.toString(),
				peer_pubkey: nodeKey(),
				invoice_request: { memo, expiry: '600', private: true }
			});
			const priced = await host!.service.quotePayment({
				invoice: invoice.invoice_result.payment_request,
				asset: { assetId: id },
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
		 * client ends a call after 120 seconds with an error, the payment
		 * then still in flight.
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
		/** Where the peer's payment of this hash stands now, by lnd's router. */
		const peerPayment = (paymentHash: Buffer): Promise<PeerPayment> =>
			integratedRpc<PeerPayment>('track-payment', {
				payment_hash: paymentHash.toString('base64')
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
		interface Held {
			/** The asset the channel was funded with. */
			assetId: Buffer;
			channelId: Buffer;
			/** lnd's funding outpoint of the channel, `txid:index`. */
			channelPoint: string;
			preimage: Buffer;
			paymentHash: Buffer;
			/** The HTLC's expiry, as the peer offered it. */
			expiry: number;
		}
		/**
		 * A channel of steps 7 to 9 with an ordinary payment of the peer held
		 * in it. The channel is opened with an asset minted for it and the
		 * peer paid CASE_PAID of its units; then the wallet makes an ordinary
		 * hold invoice,
		 * which the peer pays over the channel, until the HTLC is committed
		 * on both sides and the hold has accepted it. The peer's call
		 * outlives the client's 120 seconds: it is left with its end caught,
		 * and the payment's end is read from lnd's router later.
		 */
		const holdOver = async (step: number, memo: string): Promise<Held> => {
			const id = await mintAsset(
				`Ordinary payment credits ${step}`,
				CHANNEL_UNITS
			);
			const channelId = await open(id);
			await payPeer(channelId, CASE_PAID, memo, id);
			const preimage = randomBytes(32);
			const paymentHash = createHash('sha256').update(preimage).digest();
			const invoice = engineOf(host!).createInvoice({
				amountMsat: HELD_MSAT,
				description: memo,
				expiry: 600,
				hold: true,
				paymentHash,
				minFinalCltvExpiry: HELD_FINAL_CLTV
			});
			const pinned = (await peerChannel(channelId))!;
			let call = 'in flight';
			void peerPays(invoice.bolt11, pinned.chan_id!).then(
				(payment) => {
					call = `ended ${payment.status}: ${payment.failure_reason}`;
				},
				(error: unknown) => {
					call = `ended: ${error instanceof Error ? error.message : String(error)}`;
				}
			);
			let expiry = 0;
			await until(
				'the hold invoice has accepted the HTLC, committed on both sides',
				async () => {
					arrived(paymentHash, channelId, HELD_MSAT);
					if (
						!host!.node
							.listHoldInvoices()
							.some(
								(listed) =>
									listed.paymentHash === paymentHash.toString('hex') &&
									listed.state === 'ACCEPTED'
							)
					)
						return false;
					const raw = host!.node.getRawChannel(channelId)!;
					if (
						raw.isAwaitingRemoteRevocation() ||
						raw.getFullState().needsCommitment
					)
						return false;
					const offered = (await peerChannel(channelId))?.pending_htlcs?.find(
						(htlc) =>
							!htlc.incoming &&
							Buffer.from(htlc.hash_lock ?? '', 'base64').equals(paymentHash)
					);
					expiry = offered?.expiration_height ?? 0;
					return !!offered;
				},
				120000,
				() => `The peer's call ${call}.`
			);
			return {
				assetId: id,
				channelId,
				channelPoint: pinned.channel_point!,
				preimage,
				paymentHash,
				expiry
			};
		};
		/** The outputs the wallet's monitor of this channel follows. */
		const monitored = (channelId: Buffer): MonitoredOutput[] => {
			const state = engineOf(host!).getChannelMonitorState(channelId);
			return [
				...(state?.trackedOutputs ?? []),
				...(state?.commitmentBroadcast?.trackedOutputs ?? [])
			];
		};
		/** The monitor's output of the HTLC of this hash on the commitment. */
		const htlcOutput = (
			channelId: Buffer,
			paymentHash: Buffer
		): MonitoredOutput | undefined =>
			monitored(channelId).find(
				(output) =>
					!output.isSecondLevelHtlc &&
					hashOf(output.paymentHash) === paymentHash.toString('hex')
			);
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
		 * The last transaction of the wallet's claim of the HTLC of this
		 * hash, once it has confirmed: the wallet's spend of the commitment's
		 * HTLC output and, from the wallet's own commitment, the spend of the
		 * second-level output after the channel's delay.
		 */
		const claimHome = async (held: Held): Promise<DecodedTx | undefined> => {
			const htlc = htlcOutput(held.channelId, held.paymentHash);
			if (!htlc?.resolutionTxid) return undefined;
			const claim = await confirmedTx(htlc.resolutionTxid);
			if (!claim) return undefined;
			const second = monitored(held.channelId).find(
				(output) => output.isSecondLevelHtlc && output.txid === claim.txid
			);
			if (!second) return claim;
			return second.resolutionTxid
				? confirmedTx(second.resolutionTxid)
				: undefined;
		};
		/**
		 * The wallet settles the HTLC it holds, after the close: the settle
		 * is taken on chain, and the claim is made by what it wrote.
		 */
		const settleOnChain = (held: Held): void => {
			assert.equal(
				host!.node.settleHeldHtlc(held.paymentHash, held.preimage),
				true,
				'The wallet did not take the settle of the HTLC it held'
			);
			assert(
				logged.some(
					(entry) =>
						entry.category === 'htlc' &&
						entry.action === 'held_settle_taken_on_chain' &&
						entry.data.paymentHash === held.paymentHash.toString('hex')
				),
				'The settle was not taken on chain'
			);
		};
		/**
		 * Mines until a channel closed by force has ended: the units of its
		 * commitment home in both wallets, and `ended`. A side's share waits
		 * out the channel's delay, 144 blocks on both sides with this peer,
		 * and a look of the recovery may wait on a confirmation: blocks come
		 * from a miner of their own meanwhile.
		 */
		const closedOut = async (
			label: string,
			channelId: Buffer,
			[walletUnits, peerUnits]: [bigint, bigint],
			ended: () => Promise<boolean> = (): Promise<boolean> =>
				Promise.resolve(true),
			id = assetId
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
						seen.wallet = await assetBalance(host!, id);
						seen.peer = await remoteBalance(id);
						return (
							seen.wallet === walletUnits &&
							seen.peer === peerUnits &&
							(await ended())
						);
					},
					900000,
					() =>
						printable({
							...seen,
							expected: [walletUnits, peerUnits],
							height: host!.node.getCurrentBlockHeight(),
							monitor: monitored(channelId).map((output) => ({
								at: `${output.txid}:${output.outputIndex}`,
								type: output.outputType,
								amount: output.amount,
								status: output.status,
								secondLevel: output.isSecondLevelHtlc,
								hash: hashOf(output.paymentHash),
								resolution: output.resolutionTxid
							}))
						})
				);
			} finally {
				mining = false;
				await miner;
			}
		};
		/**
		 * The HTLC of this hash claimed on chain by the wallet to the end,
		 * the wallet's record of the payment complete, and the peer's
		 * payment succeeded.
		 */
		const claimed = async (held: Held): Promise<boolean> =>
			!!(await claimHome(held)) &&
			engineOf(host!).getPayment(held.paymentHash)?.status === 'COMPLETED' &&
			(await peerPayment(held.paymentHash)).status === 'SUCCEEDED';
		/** What a claim of the HTLC of this hash shows, once it has ended. */
		const claimShown = async (
			held: Held,
			commitmentType: string
		): Promise<void> => {
			assert.equal(
				engineOf(host!).getChannelMonitorState(held.channelId)
					?.commitmentBroadcast?.commitmentType,
				commitmentType
			);
			const htlc = htlcOutput(held.channelId, held.paymentHash)!;
			assert.equal(htlc.amount, HELD_MSAT / 1000n);
			const spend = (await confirmedTx(htlc.resolutionTxid!))!;
			assert(
				spend.vin.some(
					(input) =>
						input.txid === htlc.txid &&
						input.vout === htlc.outputIndex &&
						input.txinwitness?.includes(held.preimage.toString('hex'))
				),
				`The wallet's spend ${spend.txid} of the HTLC output does not show the preimage`
			);
			// The claim ends in the wallet's own balance on chain.
			const home = (await claimHome(held))!;
			let owned: { tx_pos: number; value: number }[] = [];
			await until(
				"the claim's output is in the wallet's balance",
				async () => {
					unwrap(await wallet.refreshWallet({}));
					owned = wallet
						.listUtxos()
						.filter((utxo) => utxo.tx_hash === home.txid);
					return owned.length > 0;
				},
				120000,
				() =>
					`${home.txid} pays ${printable(
						home.vout.map((output) => [output.value, output.scriptPubKey.hex])
					)}; the wallet's sweep address is ${host!.destination.toString('hex')}`
			);
			console.log(
				`   The HTLC's ${htlc.amount} sat reached the wallet's balance as ${owned
					.map((utxo) => `${utxo.value} sat at ${home.txid}:${utxo.tx_pos}`)
					.join(', ')}.`
			);
			const record = engineOf(host!).getPayment(held.paymentHash)!;
			assert.equal(record.receivedMsat ?? record.amountMsat, HELD_MSAT);
			assert.equal(
				host!.node
					.listHoldInvoices()
					.find(
						(listed) => listed.paymentHash === held.paymentHash.toString('hex')
					)?.state,
				'SETTLED'
			);
			assert.equal(
				(await peerPayment(held.paymentHash)).payment_preimage,
				held.preimage.toString('hex')
			);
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

		// 7. An ordinary payment held in a channel this wallet closes by
		// force. The settle comes right after the close and is taken on
		// chain: the HTLC is claimed from the wallet's own commitment by the
		// second-level transaction, whose output is swept after the delay.
		const seventh = await holdOver(7, 'Held over a channel this wallet closes');
		await host.service.closeChannel({
			channelId: seventh.channelId,
			force: true
		});
		settleOnChain(seventh);
		await closedOut(
			"the HTLC claimed from this wallet's commitment, and both balances home",
			seventh.channelId,
			[CHANNEL_UNITS - CASE_PAID, CASE_PAID],
			() => claimed(seventh),
			seventh.assetId
		);
		await claimShown(seventh, 'OUR_COMMITMENT');
		console.log(
			"7. An ordinary payment held over a channel this wallet closed by force was settled and claimed from the wallet's commitment."
		);

		// 8. An ordinary payment held in a channel the peer closes by force.
		// The wallet learns of the close from the chain alone, and settles
		// once its monitor of the peer's commitment exists: the HTLC is
		// claimed from the peer's commitment by the preimage.
		const eighth = await holdOver(8, 'Held over a channel the peer closes');
		const [fundingTxid, fundingIndex] = eighth.channelPoint.split(':');
		await integratedRpc('close-channel', {
			channel_point: {
				funding_txid_str: fundingTxid,
				output_index: Number(fundingIndex)
			},
			force: true
		});
		await until(
			"the peer's commitment is broadcast",
			async () =>
				(await bitcoin('gettxout', [
					fundingTxid,
					Number(fundingIndex),
					true
				])) === null
		);
		await mine(1);
		await until(
			"the wallet's monitor of the peer's commitment",
			() =>
				engineOf(host!).getChannelMonitorState(eighth.channelId)
					?.commitmentBroadcast?.commitmentType === 'THEIR_CURRENT_COMMITMENT',
			120000,
			() =>
				printable(
					engineOf(host!).getChannelMonitorState(eighth.channelId)
						?.commitmentBroadcast?.commitmentType
				)
		);
		settleOnChain(eighth);
		await closedOut(
			"the HTLC claimed from the peer's commitment, and both balances home",
			eighth.channelId,
			[CHANNEL_UNITS - CASE_PAID, CASE_PAID],
			() => claimed(eighth),
			eighth.assetId
		);
		await claimShown(eighth, 'THEIR_CURRENT_COMMITMENT');
		console.log(
			"8. An ordinary payment held over a channel the peer closed by force was settled and claimed from the peer's commitment."
		);

		// 9. An ordinary payment held in a channel this wallet closes by
		// force, then cancels. The wallet claims nothing, and the peer takes
		// the HTLC back by its timeout once its expiry has passed.
		const ninth = await holdOver(
			9,
			'Held over a channel this wallet closes and cancels'
		);
		await host.service.closeChannel({
			channelId: ninth.channelId,
			force: true
		});
		assert.deepEqual(host.node.cancelHoldInvoice(ninth.paymentHash), {
			htlcsFailed: 1
		});
		let timedOut: PeerClosed | undefined;
		await closedOut(
			'the HTLC taken back by the peer at its expiry, and both balances home',
			ninth.channelId,
			[CHANNEL_UNITS - CASE_PAID, CASE_PAID],
			async () => {
				if ((await peerPayment(ninth.paymentHash)).status !== 'FAILED')
					return false;
				timedOut = await peerClosed(ninth.channelPoint);
				return !!timedOut?.resolutions?.some(
					(resolution) =>
						resolution.resolution_type === 'OUTGOING_HTLC' &&
						resolution.outcome === 'TIMEOUT'
				);
			},
			ninth.assetId
		);
		const taken = timedOut!.resolutions!.find(
			(resolution) => resolution.resolution_type === 'OUTGOING_HTLC'
		)!;
		assert.equal(taken.amount_sat, (HELD_MSAT / 1000n).toString());
		const takenBy = (await confirmedTx(taken.sweep_txid!))!;
		assert(
			!takenBy.vin.some((input) =>
				input.txinwitness?.includes(ninth.preimage.toString('hex'))
			),
			"The peer's timeout shows the preimage"
		);
		assert(
			(await bitcoin<number>('getblockcount')) >= ninth.expiry,
			'The peer took the HTLC back before its expiry'
		);
		assert.equal(
			host.node
				.listHoldInvoices()
				.find(
					(listed) => listed.paymentHash === ninth.paymentHash.toString('hex')
				)?.state,
			'CANCELLED'
		);
		assert.notEqual(
			engineOf(host).getPayment(ninth.paymentHash)?.status,
			'COMPLETED'
		);
		console.log(
			`   The peer took the HTLC's ${taken.amount_sat} sat back by ${taken.sweep_txid}, its expiry ${ninth.expiry} passed.`
		);
		console.log(
			'9. An ordinary payment held over a channel this wallet closed by force and cancelled went back to the peer at its expiry.'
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
