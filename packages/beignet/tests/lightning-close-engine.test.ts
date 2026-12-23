import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { createRequire } from 'module';
import path from 'path';
import { proof, type tapgarden } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { createAssetLightningHost } from '../src/lightning';
import { importedChannels } from '../src/lightning-close-store';
import { hex, ownedScript } from '../src/lightning-dual-funding-data';
import type { AssetLightningService } from '../src/lightning-service';
import {
	CANDIDATE,
	copyOf,
	paidRounds,
	pair,
	recordFunding,
	revocable,
	rowsOf,
	world
} from './lightning-conversion-era-world';
import { CLOSE, closePolicy } from './lightning-close-service-fixture';
import {
	allRows,
	bip86,
	eraParent,
	importParent,
	lockedUnits,
	NAMESPACE,
	NO_HISTORY,
	openedParent,
	seedAt,
	Session,
	watchedWallet,
	type ImportSide,
	type Parent
} from './lightning-close-world';
import { fakeNode } from './lightning-fakes';

/*
 * A whole cooperative close by the engine's own code (#202 TC3): its
 * transport, agreement and signing steps over a storage held in memory, its
 * hosts made by `createAssetLightningHost` with the option on, and its own
 * call to confirm.
 */

interface Port {
	start(id: string, script: Buffer): void;
	shutdown(peer: string, id: string, payload: Buffer): boolean;
	frame(peer: string, subtype: number, raw: Buffer): void;
	destroy(): void;
}
interface Engine {
	Transport: new (runtime: unknown, host: unknown, ports: unknown) => Port;
	Steps: new (...args: unknown[]) => unknown;
	funding(store: unknown, id: string): unknown;
	matches(close: unknown, raw: Buffer): boolean;
	complete(host: unknown): boolean;
	confirm(
		this: unknown,
		id: string,
		spender: () => Promise<Buffer>
	): Promise<void>;
	decode(payload: Buffer): { subtype: number; payload: Buffer };
	SHUTDOWN: number;
	CUSTOM: number;
}
/** The engine's modules, or nothing on an engine without the close. */
const engine = (): Engine | undefined => {
	// Read from the engine and not through the adapter, whose own reading of
	// it is what these cases test: a fault there must fail them, not skip them.
	const api = (
		native.channel as unknown as {
			AUXILIARY_CHANNELS_API?: { surfaces: string[]; declared?: string[] };
		}
	).AUXILIARY_CHANNELS_API;
	if (![...(api?.declared ?? []), ...(api?.surfaces ?? [])].includes(CLOSE))
		return undefined;
	const load = createRequire(__filename);
	const lib = path.dirname(load.resolve('beignet/lightning'));
	const from = (file: string): Record<string, never> =>
		load(path.join(lib, file)) as Record<string, never>;
	const steps = from('storage/asset-close.js');
	const custom = from('message/custom.js') as unknown as {
		BEIGNET_CUSTOM_MESSAGE_TYPE: number;
		decodeCustomMessage: Engine['decode'];
	};
	return {
		Transport: from('channel/asset-close-transport.js').AssetCloseTransport,
		Steps: steps.AssetCloseSteps,
		funding: steps.assetCloseFunding,
		matches: from('storage/final-simple-close.js').matchFinalSimpleCloseSpend,
		complete: from('channel/asset-close-provider.js').completeAssetCloseHost,
		confirm: (
			from('channel/channel-manager.js').ChannelManager as unknown as {
				prototype: { confirmAssetClose: Engine['confirm'] };
			}
		).prototype.confirmAssetClose,
		decode: custom.decodeCustomMessage,
		SHUTDOWN: (
			from('message/types.js') as unknown as {
				MessageType: { SHUTDOWN: number };
			}
		).MessageType.SHUTDOWN,
		CUSTOM: custom.BEIGNET_CUSTOM_MESSAGE_TYPE
	};
};

/** One device of the engine: its storage, its host with the option on, its service. */
interface Device {
	port: Port;
	storage: Record<string, unknown>;
	root: unknown;
	hook: Record<string, unknown>;
	service: AssetLightningService;
	broadcast: Buffer[];
	reports: string[];
	/** The host's calls, by name. */
	calls: string[];
}

/** What the engine's storage answers a close of `s.parent` with, for side `i`. */
const storageOf = (
	e: Engine,
	s: Session,
	i: 0 | 1,
	fundingTx: Transaction,
	root: unknown,
	isEra: boolean
): Record<string, unknown> => {
	const { parent, bitcoin } = s;
	const [ours, theirs] = i
		? [bitcoin.fundingKeys[1], bitcoin.fundingKeys[0]]
		: bitcoin.fundingKeys;
	const [local, remote] = i
		? [bitcoin.balances[1], bitcoin.balances[0]]
		: bitcoin.balances;
	const index = Number(parent.outpoint.split(':')[1]);
	const funding = {
		fundingTxHex: fundingTx.toHex(),
		fundingOutputIndex: index,
		localFundingPubkey: hex(ours),
		remoteFundingPubkey: hex(theirs),
		localFundingKeyIndex: 0
	};
	const fundingRoot = hex(bitcoin.fundingRoot);
	const localRecovery = {
		localBalanceMsat: String(local * 1000n),
		remoteBalanceMsat: String(remote * 1000n)
	};
	let close: Record<string, unknown> | null = null;
	const claims = new Map<string, { transcript: string; result?: Buffer }>();
	const authority = {
		claimed: (slot: string): boolean => claims.has(slot),
		claim: (slot: string, transcript: string): Buffer | undefined => {
			const held = claims.get(slot);
			if (held && held.transcript !== transcript)
				throw Error('A slot was claimed for another challenge');
			if (!held) claims.set(slot, { transcript });
			return held?.result;
		},
		finish: (slot: string, transcript: string, result: Buffer): void => {
			claims.set(slot, { transcript, result });
		}
	};
	const storage: Record<string, unknown> = {
		canRecoverAssetSplice: true,
		loadFinalDaemonOpening: () => ({
			readyExchanged: true,
			funding: true,
			session: { assetEvidence: { fundingRoot }, channelKeyIndex: 0 },
			candidate: {
				...funding,
				isInitiator: i === 0,
				localContributionSats: String(local),
				remoteContributionSats: String(remote)
			}
		}),
		loadFinalOpeningSession: () => ({ peer: parent.sides[i].peer }),
		loadFinalChannelTypeRecords: () =>
			isEra ? [{ type: 'asset', stateNumber: '0' }] : [],
		loadAssetSpliceFundingInfo: () => ({
			...(isEra && {
				active: {
					candidate: { funding, fundingRoot, localRecovery },
					stateNumber: String(parent.state)
				}
			}),
			pending: []
		}),
		assetSpliceUpdateHead: () => ({
			...(parent.prior && {
				committed: {
					height: String(parent.state),
					digest: hex(parent.prior),
					members: [
						{
							fundingTxid: fundingTx.getId(),
							outputIndex: index,
							localRecovery
						}
					],
					htlcs: []
				}
			}),
			nextNumber: parent.state + 1n
		}),
		readAssetSpliceJournal: () => ({ records: [] }),
		loadFinalSimpleClose: () => close && structuredClone(close),
		matchFinalSimpleCloseSpend: (_id: string, raw: Buffer) =>
			e.matches(close, raw),
		assetCloseSigning: () => claims.size > 0,
		assetCloseStep: (
			id: string,
			_root: unknown,
			step: (steps: unknown) => unknown
		) => {
			const state = structuredClone(close ?? {});
			const result = step(
				new e.Steps(
					id,
					e.funding(storage, id),
					authority,
					Buffer.alloc(32, 0x50 + i),
					root,
					state
				)
			);
			close = state;
			return result;
		}
	};
	return storage;
};

const settled = async (done: () => boolean, name: string): Promise<void> => {
	for (let n = 0; n < 2000 && !done(); n++)
		await new Promise((resolve) => setTimeout(resolve, 5));
	expect(done(), name).to.equal(true);
};

/** The engine closes `parent`: side `starter` asks, both sign, the chain confirms, both import. */
const engineClose = async (
	e: Engine,
	parent: Parent,
	keys: [number, number],
	starter: 0 | 1,
	isEra = false
): Promise<void> => {
	const imported = (await importParent(parent)) as Parent & {
		imports: [ImportSide, ImportSide];
	};
	const s = await Session.of(imported);
	const id = parent.sides[0].channelId;
	const [asset] = Object.keys(parent.units);
	const at = parent.outpoint;
	const records = (i: number): Promise<tapgarden.OwnedAssetRecord[]> =>
		imported.imports[i].stores.assets.listAssets();
	const joint = (await records(0)).find((r) => r.anchorOutPoint === at)!;
	const history = proof.decodeFile(
		(await imported.imports[0].stores.proofs.getProofFile(
			joint.assetId,
			joint.scriptKey,
			at
		))!
	);
	const fundingTx = Transaction.fromBuffer(
		proof.encodeTx(proof.fileLastProof(history).anchorTx)
	);
	expect(fundingTx.getId()).to.equal(at.split(':')[0]);
	const taproot = [pub(61), pub(62)];
	const devices = [] as unknown as [Device, Device];
	for (const i of [0, 1] as const) {
		s.watched[i].taproot = [taproot[i]];
		s.watched[i].kept = [];
		const host = createAssetLightningHost<unknown>({
			store: s.stores[i],
			hrp: 'taprt',
			dualFunding: closePolicy({ assetClose: true })
		});
		host.attachment.bind(fakeNode());
		const service = host.start(
			watchedWallet(imported.sides[i].wallet, s.watched[i]),
			NO_HISTORY
		);
		const calls: string[] = [];
		const handed = host.attachment.auxiliaryChannels
			.dualFunding as unknown as Record<string, unknown>;
		const hook = Object.fromEntries(
			Object.entries(handed).map(([name, member]) => [
				name,
				typeof member === 'function'
					? (...args: unknown[]): unknown => {
							calls.push(name);
							return (member as (...given: unknown[]) => unknown)(...args);
						}
					: member
			])
		);
		expect(e.complete(hook)).to.equal(true);
		const root = {
			derivePath: (): unknown => ({
				derive: (n: number): unknown => ({
					privateKey: secret(n === 1 ? keys[i] : 99)
				})
			})
		};
		const storage = storageOf(e, s, i, fundingTx, root, isEra);
		const broadcast: Buffer[] = [];
		const reports: string[] = [];
		const { peer } = parent.sides[i];
		const port = new e.Transport({ storage, root }, hook, {
			peer: (): unknown => peer,
			knownPeer: (): unknown => peer,
			live: (): unknown => true,
			busy: (): unknown => false,
			splicing: (): unknown => false,
			terms: (): unknown => ({ script: bip86(taproot[i]), feeratePerKw: 253 }),
			height: (): unknown => 100,
			send: (_to: string, type: number, payload: Buffer): void => {
				const raw = Buffer.from(payload);
				// The other device reads it on a turn of its own, as from a socket.
				setImmediate(() => {
					const other = devices[1 - i].port;
					const from = parent.sides[1 - i].peer;
					if (type === e.SHUTDOWN) other.shutdown(from, id, raw);
					else {
						const { subtype, payload: body } = e.decode(raw);
						other.frame(from, subtype, body);
					}
				});
			},
			broadcast: (raw: Buffer): unknown => broadcast.push(Buffer.from(raw)),
			report: (_id: string, text: string): unknown => reports.push(text),
			closing: (): unknown => undefined
		});
		devices[i] = {
			port,
			storage,
			root,
			hook,
			service,
			broadcast,
			reports,
			calls
		};
	}
	try {
		devices[starter].port.start(id, bip86(taproot[starter]));
		await settled(
			() => devices.every((d) => d.broadcast.length || d.reports.length),
			parent.name
		);
		expect(
			devices.map((d) => d.reports),
			parent.name
		).to.deep.equal([[], []]);
		const [raw] = devices[0].broadcast;
		expect(devices[1].broadcast[0].equals(raw), parent.name).to.equal(true);
		const tx = proof.decodeTx(raw);
		expect(tx.txIn[0].witness.map((w) => w.length)).to.deep.equal([64]);
		for (const d of devices) expect(d.calls).to.include('retainClose');
		await parent.env.wallet.broadcast(tx);
		await parent.env.chain.waitForConfirmation(tx, 6);
		for (const i of [0, 1] as const) {
			const d = devices[i];
			const confirm = (): Promise<void> =>
				e.confirm.call(
					{
						config: {
							finalOpening: { storage: d.storage, root: d.root },
							auxiliaryChannels: { dualFunding: d.hook }
						}
					},
					id,
					async () => raw
				);
			await confirm();
			// The engine asks again at a later block, or after a restart.
			await confirm();
			expect(d.calls.filter((c) => c === 'confirmClose').length).to.equal(2);
			expect([...importedChannels(s.stores[i])]).to.deep.equal([id]);
			const mine = (await records(i)).filter((r) =>
				r.anchorOutPoint.startsWith(Transaction.fromBuffer(raw).getId())
			);
			const units = parent.units[asset][i];
			expect(
				mine.map((r) => [r.assetId, r.amount, r.watchOnly, r.spentExternally]),
				parent.name
			).to.deep.equal(units ? [[asset, String(units), false, false]] : []);
			for (const r of mine) {
				const row = JSON.parse(
					allRows(s.stores[i])[`${NAMESPACE}keys/${id}`]
				) as { script: tapgarden.KeyRecord };
				expect(r.scriptKey).to.equal(hex(ownedScript(row.script)));
			}
			expect(
				(await records(i))
					.filter((r) => r.anchorOutPoint === at)
					.every((r) => r.spentExternally),
				parent.name
			).to.equal(true);
			expect(s.watched[i].kept).to.deep.equal(
				mine.map((r) => r.anchorOutPoint)
			);
		}
	} finally {
		for (const d of devices) {
			d.port.destroy();
			d.service.close();
		}
	}
};

describe("E1: a cooperative close by the engine's own code (#202 TC3)", function () {
	this.timeout(600000);
	let e: Engine | undefined;
	before(function () {
		e = revocable() ? engine() : undefined;
		if (!e) this.skip();
	});

	it('an opening, started by either side: agreed, retained, signed, confirmed and imported at both', async () => {
		const { opening } = await openedParent();
		for (const starter of [0, 1] as const)
			await engineClose(e!, opening, [41, 42], starter);
	});

	it('a conversion era after rounds', async () => {
		const era = await world(1, '4');
		const record = recordFunding(era);
		const paid = {
			...era,
			seats: pair(era.seats.map((x) => copyOf(x, rowsOf(x.store))))
		};
		const last = await paidRounds(paid, record, 'the engine closes');
		await engineClose(
			e!,
			eraParent(
				paid,
				'after rounds, by the engine',
				{ ...seedAt(era), state: last.state, prior: last.digest },
				lockedUnits(record),
				70n
			),
			[CANDIDATE[0], CANDIDATE[1]],
			1,
			true
		);
	});
});
