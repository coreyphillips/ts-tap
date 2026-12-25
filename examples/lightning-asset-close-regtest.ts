// The cooperative close of an asset channel of the private splice profile,
// on regtest, with tapd reading what each holder brought home.
//
//   BEIGNET_ENGINE_TARBALL=/path/to/beignet-x.y.z.tgz \
//     LIGHTNING_REGTEST_ASSET_CLOSE=1 npm run regtest:lightning
//
// Two wallets, each a Beignet node with the asset wallet as its extension,
// fund one channel of the profile together. The initiator closes it through
// the service with `dualFunding.assetClose` on: both hosts agree one closing
// transaction, the engine signs and broadcasts it, and 6 blocks above it each
// wallet brings its units home by itself. Both wallets' bitcoin goes to
// taproot addresses of their own. tapd then verifies each holder's proof of
// its units at the close, and each holder spends them.
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	BeignetNode,
	type IBeignetExtension,
	type IExtensionAttachment
} from 'beignet/node';
import * as native from 'beignet/lightning';
import { asset, proof, tapfreighter, tapgarden } from 'ts-tap';
import { unwrap } from '@ts-tap/beignet';
import {
	createAssetLightningHost,
	lightningStore
} from '@ts-tap/beignet/lightning';
import {
	bitcoin,
	configureTapd,
	connectAdapter,
	COURIER_URI,
	mine,
	tapd
} from './helpers';
import { freePort, until } from './lightning-regtest';
import { openDurable } from './restart';

type Role = 'initiator' | 'acceptor';
type Host = ReturnType<typeof createAssetLightningHost>;
type Adapter = ReturnType<typeof connectAdapter>;
type Genesis = ReturnType<typeof asset.decodeAsset>['genesis'];
type Service = NonNullable<ReturnType<Host['service']>>;
/** One wallet of the scene: its node, asset wallet and service. */
interface Owner {
	readonly role: Role;
	readonly port: number;
	readonly errors: string[];
	readonly node: BeignetNode;
	readonly adapter: Adapter;
	readonly service: Service;
	allow(from: string, id: Buffer): void;
	start(): Promise<void>;
	close(): Promise<void>;
}

const roles = ['initiator', 'acceptor'] as const;
const sats = { initiator: 400_000n, acceptor: 200_000n };
const units = { initiator: 410n, acceptor: 250n };
/** Each holder's units on the chain before the channel opens. */
const before = { initiator: 600n, acceptor: 400n };
/** The close is imported once it is this many blocks deep. */
const CLOSE_DEPTH = 6;
/** What the engine must name for a close of the profile. */
const SURFACES = [
	'dualFunding:v1',
	'assetSplice:v1',
	'assetSpliceRecovery:v1',
	'assetSplicePayments:v1',
	'assetClose:v1'
];

export function capable(): boolean {
	const api = (
		native.channel as {
			AUXILIARY_CHANNELS_API?: {
				surfaces: readonly string[];
				declared?: readonly string[];
			};
		}
	).AUXILIARY_CHANNELS_API;
	const named = [...(api?.surfaces ?? []), ...(api?.declared ?? [])];
	return SURFACES.every((s) => named.includes(s));
}

const describe = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error))
		.split(/[\r\n]/, 1)[0]
		.replace(/[a-zA-Z0-9+/=_-]{40,}/g, '[data]')
		.slice(0, 240);

function owner(dir: string, role: Role, port: number): Owner {
	let node: BeignetNode | undefined;
	let adapter: Adapter | undefined;
	let host: Host | undefined;
	let peer: string | undefined;
	let wanted: Buffer | undefined;
	/** Every error the host or the engine reported: a clean close has none. */
	const errors: string[] = [];
	const report =
		(source: string) =>
		(error: unknown): void => {
			const line = role + ' ' + source + ': ' + describe(error);
			errors.push(line);
			console.error(line);
		};
	const durable = openDurable(join(dir, role + '-assets.sqlite'));
	const extension: IBeignetExtension = {
		id: 'ts-tap',
		api: 1,
		version: '1.0.0',
		attach(context) {
			adapter = connectAdapter(
				context.wallet,
				durable.stores,
				durable.keyIndexes
			);
			const made = createAssetLightningHost({
				store: lightningStore(context.storage, 'ln/'),
				hrp: 'taprt',
				fixedOutputFees: {
					maxFeeSatoshis: 10000n,
					maxTotalFeeSatoshis: 100000n,
					maxPreparationFeeSatoshis: 2000n
				},
				dualFunding: {
					// This example splices nothing.
					selectSplice: () =>
						Promise.reject(Error('This example approves no asset splice')),
					assetSpliceRecovery: true,
					// The service closes a channel of the profile only with the
					// payments opt-in, which gives it the engine's view of it.
					assetSplicePayments: true,
					assetClose: true,
					contribution(from: string, isInitiator: boolean, opener: bigint) {
						if (
							wanted &&
							from === peer &&
							isInitiator === (role === 'initiator') &&
							opener === sats.initiator
						)
							return sats[role];
						return undefined;
					},
					async selectContribution(terms: {
						peerPubkey: string;
						bitcoinContributionSats: bigint;
					}) {
						assert.equal(terms.peerPubkey, peer);
						assert.equal(terms.bitcoinContributionSats, sats[role]);
						assert(wanted);
						return {
							assets: [{ assetId: wanted, amount: units[role] }],
							maximumFeeSats: 5000n
						};
					}
				},
				onError: report('host')
			});
			host = made;
			return {
				...made.attachment,
				start() {
					made.start(adapter!, {
						async fetchProvenance(input) {
							const out = proof.proofOutPoint(input);
							const key =
								Buffer.from(out.hash).reverse().toString('hex') +
								':' +
								out.index;
							const file = await adapter!.stores.proofs.getProofFile(
								asset.assetId(input.asset).toString('hex'),
								input.asset.scriptKey.toString('hex'),
								key
							);
							if (!file)
								throw Error('Input history is unavailable to this wallet');
							return proof.decodeFile(file);
						},
						onError: report('service')
					});
				},
				stop() {
					made.close();
				}
			} as unknown as IExtensionAttachment;
		}
	};
	return {
		role,
		port,
		errors,
		get node(): BeignetNode {
			assert(node, role + ' has not started');
			return node;
		},
		get adapter(): Adapter {
			assert(adapter, role + ' has no asset wallet');
			return adapter;
		},
		get service(): Service {
			assert(host, role + ' has no asset wallet');
			const service = host.service();
			assert(service, role + "'s asset channels have not started");
			return service;
		},
		allow(from: string, id: Buffer): void {
			peer = from;
			wanted = id;
		},
		async start(): Promise<void> {
			// A final taproot wallet enrolled for revocable asset payouts. The
			// pinned engine's types do not name every option, so they pass
			// through a variable, as in lightning-dual-funding-regtest.ts.
			const options = {
				network: 'regtest' as const,
				finalTaprootWallet: true,
				assetSpliceRecovery: true,
				dataDir: join(dir, role),
				listenPort: port,
				electrumHost: '127.0.0.1',
				electrumPort: Number(process.env.TAP_ELECTRUM_PORT ?? 60701),
				electrumTls: false,
				autoBootstrap: false,
				autoReconnect: false,
				autoGossipSync: false,
				extensions: [extension]
			};
			node = await BeignetNode.create(options);
			const features = node.lightningNode.getLocalFeatures();
			// 461: the profile; 465: its payments; 467: its cooperative close.
			for (const bit of [461, 465, 467])
				assert(features.hasBit(bit), role + ' does not advertise bit ' + bit);
			node.lightningNode
				.getChannelManager()
				.on('error', (_channel, reason) => report('engine')(reason));
			node.lightningNode.on('node:error', (event) =>
				report('node')(event.message)
			);
		},
		async close(): Promise<void> {
			try {
				await node?.gracefulShutdown();
			} finally {
				durable.close();
			}
		}
	};
}

async function refresh(o: Owner): Promise<void> {
	unwrap(await o.node.getWallet().refreshWallet({}));
}
async function balance(o: Owner, id: string): Promise<bigint> {
	return (
		(await o.adapter.freighter.listBalances()).find((b) => b.assetId === id)
			?.balance ?? 0n
	);
}
async function owned(
	o: Owner,
	id: string
): Promise<tapgarden.OwnedAssetRecord[]> {
	return (await o.adapter.freighter.listAssets()).filter(
		(r) => r.assetId === id && !r.watchOnly && !r.spent && BigInt(r.amount) > 0n
	);
}
const txidOf = (tx: proof.MsgTx): string =>
	Buffer.from(proof.txid(tx)).reverse().toString('hex');

/** `amount` units from `from` to `to`, through tapd's courier; resolves the transfer's txid. */
async function spend(
	from: Owner,
	to: Owner,
	genesis: Genesis,
	amount: bigint
): Promise<string> {
	await refresh(from);
	const receive = await to.adapter.freighter.createAddress({
		genesis,
		amount,
		version: 1,
		proofCourierAddr: COURIER_URI
	});
	const parcel = await from.adapter.freighter.send({
		addresses: [receive],
		feeRate: 1
	});
	await mine();
	assert.equal(
		(await from.adapter.freighter.advance(parcel.id)).state,
		tapfreighter.SendState.Complete
	);
	await to.adapter.freighter.receive(receive);
	assert(parcel.signedTx);
	return txidOf(proof.decodeTx(Buffer.from(parcel.signedTx, 'hex')));
}

/** The channel's row in a holder's listing of its asset channels. */
function row(
	o: Owner,
	channelId: Buffer
): ReturnType<Service['channels']>[number] | undefined {
	return o.service
		.channels()
		.find((r) => r.channelId?.equals(channelId) && r.kind === 'profile');
}

/**
 * Each of `o`'s records at the close's outputs: its proof exported and
 * verified by tapd, which reads the record's units on its close output and
 * an exclusion proof for each of the close's `taprootOutputs` but that one;
 * the last anchor of its history the close and an earlier one the
 * channel's funding. Resolves the units they hold.
 */
async function verifyAtClose(
	o: Owner,
	id: string,
	fundingTxid: string,
	closeTxid: string,
	taprootOutputs: number
): Promise<{ units: bigint; outpoints: string[] }> {
	let total = 0n;
	const outpoints: string[] = [];
	for (const record of await owned(o, id)) {
		const [hash, n] = record.anchorOutPoint.split(':');
		if (hash !== closeTxid) continue;
		assert(
			await bitcoin('gettxout', [hash, Number(n)]),
			'The close output is unspent'
		);
		const file = await o.adapter.freighter.exportProof(
			Buffer.from(id, 'hex'),
			Buffer.from(record.scriptKey, 'hex'),
			record.anchorOutPoint
		);
		const verified = await tapd<{
			valid: boolean;
			decoded_proof?: {
				asset?: {
					amount?: string | number;
					chain_anchor?: { anchor_outpoint?: string };
				};
				exclusion_proofs?: unknown[];
			};
		}>('/v1/taproot-assets/proofs/verify', {
			raw_proof_file: file.toString('hex')
		});
		assert.equal(
			verified.valid,
			true,
			o.role + "'s proof at the close is valid"
		);
		// tapd's own reading of the proof, beside this wallet's record: the
		// units, the close output they sit on, and an exclusion proof for
		// every other taproot output of the close, so every taproot key of
		// the close reached this holder.
		const decoded = verified.decoded_proof?.asset;
		assert(decoded, o.role + "'s proof is decoded by tapd");
		assert.equal(
			BigInt(String(decoded.amount)),
			BigInt(record.amount),
			o.role + "'s units at the close, as tapd reads them"
		);
		assert.equal(
			decoded.chain_anchor?.anchor_outpoint,
			record.anchorOutPoint,
			o.role + "'s proof is anchored at its close output, as tapd reads it"
		);
		assert.equal(
			verified.decoded_proof?.exclusion_proofs?.length,
			taprootOutputs - 1,
			o.role + "'s proof excludes every other taproot output of the close"
		);
		const chain = proof
			.decodeFile(file)
			.proofs.map((p) => txidOf(proof.decodeProof(p.proofBytes).anchorTx));
		assert.equal(chain[chain.length - 1], closeTxid);
		assert(
			chain.indexOf(fundingTxid) >= 0 &&
				chain.indexOf(fundingTxid) < chain.length - 1,
			o.role + "'s history passes through the channel's funding"
		);
		total += BigInt(record.amount);
		outpoints.push(record.anchorOutPoint);
	}
	return { units: total, outpoints };
}

async function main(): Promise<void> {
	if (!capable()) throw Error('Beignet must name ' + SURFACES.join(', '));
	if (process.argv.includes('--check')) return;
	await configureTapd();
	const dir = mkdtempSync(join(tmpdir(), 'asset-close-'));
	const a = owner(dir, 'initiator', await freePort());
	const b = owner(dir, 'acceptor', await freePort());
	const owners = [a, b];
	try {
		for (const o of owners) {
			await o.start();
			// Fee coins of the wallet, apart from the asset inputs.
			for (let i = 0; i < 3; i++)
				await bitcoin('sendtoaddress', [await o.node.getNewAddress(), 0.02]);
		}
		await mine(6);
		for (const o of owners) await refresh(o);
		await a.adapter.minter.queue({
			name: 'Cooperative close regtest',
			type: asset.AssetType.Normal,
			amount: 1000n
		});
		const batch = await a.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		assert.equal(
			(await a.adapter.minter.waitForConfirmation(batch.batchId)).state,
			tapgarden.BatchState.Finalized
		);
		const [coin] = await a.adapter.minter.listAssets();
		const id = coin.assetId;
		const genesis = asset.decodeAsset(Buffer.from(coin.asset, 'hex')).genesis;
		await spend(a, b, genesis, 400n);
		for (const o of owners) {
			assert.equal(await balance(o, id), before[o.role]);
			o.allow((o === a ? b : a).node.getInfo().nodeId, Buffer.from(id, 'hex'));
			await refresh(o);
		}

		console.log('opening the channel');
		await a.node.connectPeer(b.node.getInfo().nodeId, '127.0.0.1', b.port);
		const open = {
			fundingSatoshis: sats.initiator,
			dualFundedAssets: true,
			fundingFeeratePerkw: 1000,
			commitmentFeeratePerkw: 1000
		};
		a.node.lightningNode.openChannelV2(b.node.getInfo().nodeId, open);
		let fundingTxid = '';
		await until('Core holds the funding from both wallets', async () => {
			fundingTxid =
				a.node.listChannels().find((c) => c.fundingTxid)?.fundingTxid ?? '';
			return (
				!!fundingTxid &&
				(await bitcoin<string[]>('getrawmempool')).includes(fundingTxid)
			);
		});
		await mine(6);
		await until('both wallets list the channel ready', () =>
			owners.every((o) =>
				o.node
					.listChannels()
					.some(
						(c) =>
							c.fundingTxid === fundingTxid &&
							String(c.state) === 'CHANNEL_READY'
					)
			)
		);
		const [view] = a.node.listChannels();
		const channelId = Buffer.from(view.channelId, 'hex');
		const fundingOutpoint = fundingTxid + ':' + view.fundingOutputIndex;
		for (const o of owners)
			assert.equal(await balance(o, id), before[o.role] - units[o.role]);
		// A close needs the live funding verified at both ends, and each
		// holder's ledger at the opening's units.
		// The engine's update height of the channel, set once its live funding
		// is verified.
		const updateHeight = (o: Owner): number | undefined =>
			(
				o.node.lightningNode.getChannelManager() as unknown as {
					assetUpdateHeight(id: string): number | undefined;
				}
			).assetUpdateHeight(view.channelId);
		await until('both wallets verify the live funding', () =>
			owners.every((o) => updateHeight(o) !== undefined)
		);
		for (const o of owners) {
			const ledger = o.service.profileChannel(channelId);
			assert(ledger, o.role + ' reads the channel of the profile');
			const own = ledger.fundings[0].balances.find((x) =>
				x.assetId.equals(Buffer.from(id, 'hex'))
			);
			assert.equal(own?.local, units[o.role]);
			assert.equal(row(o, channelId)?.recovery, 'none');
		}

		// The acceptor's bitcoin goes to its engine's own close script, the
		// wallet's sweep destination. Make it one of the acceptor wallet's
		// taproot change addresses, as a wallet with taproot addresses has
		// it, so both bitcoin outputs are taproot and each holder's proof
		// must carry the other's key.
		const acceptorKey = await b.adapter.anchor.taprootInternalKey();
		const acceptorScript = Buffer.concat([
			Buffer.from([0x51, 0x20]),
			proof.taprootOutputKey(acceptorKey, Buffer.alloc(0)).subarray(1)
		]);
		b.node.lightningNode.setSweepDestinationScript(acceptorScript);

		console.log('closing the channel cooperatively');
		await a.service.closeChannel({ channelId });
		let closeTxid = '';
		await until('Core holds the cooperative close', async () => {
			for (const txid of await bitcoin<string[]>('getrawmempool')) {
				const tx = await bitcoin<{ vin: { txid: string; vout: number }[] }>(
					'getrawtransaction',
					[txid, true]
				);
				if (tx.vin.some((v) => v.txid + ':' + v.vout === fundingOutpoint))
					closeTxid = txid;
			}
			return !!closeTxid;
		});
		const close = await bitcoin<{
			version: number;
			locktime: number;
			vin: { txid: string; vout: number; sequence: number }[];
			vout: { value: number; scriptPubKey: { type: string; hex: string } }[];
		}>('getrawtransaction', [closeTxid, true]);
		assert.deepEqual(
			close.vin.map((v) => v.txid + ':' + v.vout),
			[fundingOutpoint],
			'The close spends the funding alone'
		);
		// The engine's cooperative form: version 2, no locktime and its one
		// input at 0xfffffffd. A commitment of the channel carries an
		// obscured commitment number in both instead.
		assert.equal(close.version, 2, 'The close is version 2');
		assert.equal(close.locktime, 0, 'The close has no locktime');
		assert.equal(
			close.vin[0].sequence,
			0xfffffffd,
			'The close is the cooperative one, not a commitment'
		);
		const taprootOutputs = close.vout.filter(
			(v) => v.scriptPubKey.type === 'witness_v1_taproot'
		).length;
		for (const o of owners)
			assert.equal(row(o, channelId)?.recovery, 'pending', o.role);
		await mine();
		await mine(CLOSE_DEPTH - 1);
		// The engine asks for the import only 6 blocks above the close.
		await new Promise<void>((resolve) => setTimeout(resolve, 3000));
		for (const o of owners) {
			assert.equal(row(o, channelId)?.recovery, 'pending', o.role);
			assert.equal(await balance(o, id), before[o.role] - units[o.role]);
		}
		await mine();
		await until('both wallets bring their units home', async () => {
			for (const o of owners)
				if (
					row(o, channelId)?.recovery !== 'complete' ||
					(await balance(o, id)) !== before[o.role]
				)
					return false;
			return true;
		});

		console.log("verifying each holder's close proof with tapd");
		const recovered = new Map<Role, string[]>();
		for (const o of owners) {
			const at = await verifyAtClose(
				o,
				id,
				fundingTxid,
				closeTxid,
				taprootOutputs
			);
			assert.equal(at.units, units[o.role], o.role + "'s units at the close");
			recovered.set(o.role, at.outpoints);
			for (const outpoint of at.outpoints) {
				const n = Number(outpoint.split(':')[1]);
				assert.equal(
					close.vout[n].scriptPubKey.type,
					'witness_v1_taproot',
					'Every asset output of the close is taproot'
				);
			}
		}
		// Both bitcoin outputs are taproot: the initiator's from its host's
		// close, the acceptor's its engine's own script.
		const assetOutputs = new Set([...recovered.values()].flat());
		const bitcoinOutputs = close.vout.filter(
			(_v, n) => !assetOutputs.has(closeTxid + ':' + n)
		);
		assert.equal(bitcoinOutputs.length, 2, 'Each holder has a bitcoin output');
		for (const v of bitcoinOutputs)
			assert.equal(
				v.scriptPubKey.type,
				'witness_v1_taproot',
				'Every bitcoin output of the close is taproot'
			);
		assert(
			bitcoinOutputs.some(
				(v) => v.scriptPubKey.hex === acceptorScript.toString('hex')
			),
			"The acceptor's bitcoin is paid to its own taproot address"
		);

		// Each holder spends what it brought home: the initiator all of its
		// units to the acceptor, then the acceptor all 1000 back.
		const spentA = await spend(a, b, genesis, before.initiator);
		const spentB = await spend(b, a, genesis, 1000n);
		for (const [role, txid] of [
			['initiator', spentA],
			['acceptor', spentB]
		] as const) {
			const tx = await bitcoin<{ vin: { txid: string; vout: number }[] }>(
				'getrawtransaction',
				[txid, true]
			);
			for (const outpoint of recovered.get(role)!) {
				assert(
					tx.vin.some((v) => v.txid + ':' + v.vout === outpoint),
					role + ' spent its units from the close'
				);
				const [hash, n] = outpoint.split(':');
				assert.equal(await bitcoin('gettxout', [hash, Number(n)]), null);
			}
		}
		assert.equal(await balance(a, id), 1000n);
		assert.equal(await balance(b, id), 0n);
		// Each wallet's own refresh after the last block ends before the nodes
		// stop, so none is cut off by the shutdown.
		for (const o of owners) await refresh(o);
		for (const o of owners)
			assert.deepEqual(o.errors, [], o.role + ' reported no error');
		console.log(
			JSON.stringify({
				cooperativeClose: closeTxid,
				funding: fundingOutpoint,
				outputs: close.vout.map((v) => ({
					sats: Math.round(v.value * 1e8),
					type: v.scriptPubKey.type
				})),
				recovered: Object.fromEntries(recovered),
				tapdVerified: roles.length,
				spent: { initiator: spentA, acceptor: spentB }
			})
		);
		console.log('cooperative close passed, close ' + closeTxid);
	} finally {
		// One node after the other, each with nothing of its own in flight.
		for (const o of owners) await o.close().catch(() => undefined);
		rmSync(dir, { force: true, recursive: true });
	}
}
if (require.main === module)
	main().catch((error) => {
		console.error(describe(error));
		process.exitCode = 1;
	});
