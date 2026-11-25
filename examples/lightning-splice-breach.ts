// One wallet publishes a commitment it has already revoked, on the original
// funding output or on the successor of a splice that has not locked. The
// other wallet's own node must take every output with its own keys, import
// the proofs and spend the units it recovered.
//
//   LIGHTNING_REGTEST_ASSET_BREACH=1 LIGHTNING_REGTEST_ASSET_RECOVERY=1 \
//     BEIGNET_ENGINE_TARBALL=... npm run regtest:lightning
//
// LIGHTNING_REGTEST_ASSET_BREACH_CASES=A,C runs only the named cases.
import assert from 'assert/strict';
import { execFile } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { Transaction } from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { asset, proof, tapgarden } from 'ts-tap';
import { bitcoin, configureTapd, mine, tapd, waitForElectrum } from './helpers';
import { freePort, until } from './lightning-regtest';
import { stageNativePeerEngine } from './lightning-native-peer';
import {
	exerciseAssetSplices,
	spliceNode
} from './lightning-asset-splice-regtest';
import {
	balance,
	before,
	capable,
	describeError,
	owned,
	refresh,
	sats,
	spend,
	txid,
	units,
	wallet,
	type NativeOwner,
	type Role
} from './lightning-dual-funding-regtest';

interface BreachCase {
	name: 'A' | 'B' | 'C' | 'D' | 'E';
	/** 1 is the state holding an asset HTLC and a plain HTLC; 0 is the opening. */
	state: 0 | 1;
	branch: 'parent' | 'candidate';
	cheater: Role;
	/** The defending wallet is stopped while the commitment confirms. */
	offline: boolean;
}
const CASES: BreachCase[] = [
	{
		name: 'A',
		state: 1,
		branch: 'candidate',
		cheater: 'initiator',
		offline: false
	},
	{
		name: 'B',
		state: 1,
		branch: 'candidate',
		cheater: 'acceptor',
		offline: true
	},
	{
		name: 'C',
		state: 1,
		branch: 'parent',
		cheater: 'acceptor',
		offline: false
	},
	{
		name: 'D',
		state: 1,
		branch: 'parent',
		cheater: 'initiator',
		offline: true
	},
	{
		name: 'E',
		state: 0,
		branch: 'parent',
		cheater: 'initiator',
		offline: false
	}
];
const ANCHOR_SATS = 330;
const total = units.initiator + units.acceptor;
type Point = { txid: string; index: number };
interface Branch {
	fundingTxid: string;
	outputIndex: number;
	localCommitment: string;
}
interface Reader {
	loadFinalOpeningExit(id: string): Buffer | null;
	loadFinalFundingExits(id: string): { exit: Buffer }[];
	loadAssetSpliceFundingInfo(id: string): {
		pending: { parent: Branch; candidate: Branch }[];
	};
}
const reader = (o: NativeOwner) => o.node.getStorage() as unknown as Reader;
type CoreTx = {
	txid: string;
	hex: string;
	blockhash?: string;
	confirmations?: number;
	vin: {
		txid: string;
		vout: number;
		sequence: number;
		txinwitness?: string[];
	}[];
	vout: { n: number; value: number }[];
};
/** Mine at most one block every few seconds, and only a bounded number. */
function pacedMiner(limit: number) {
	let last = 0,
		mined = 0;
	return async () => {
		if (Date.now() - last < 5000) return;
		assert(mined < limit, 'Mined past the bound while waiting');
		last = Date.now();
		mined++;
		await mine();
	};
}

function signedExit(hex: string, funding: Point): Transaction {
	const tx = Transaction.fromHex(hex);
	assert.equal(tx.ins.length, 1);
	assert.equal(
		Buffer.from(tx.ins[0].hash).reverse().toString('hex'),
		funding.txid
	);
	assert.equal(tx.ins[0].index, funding.index);
	assert.equal(tx.ins[0].witness.length, 1);
	assert.equal(tx.ins[0].witness[0].length, 64);
	return tx;
}

async function restartElectrs() {
	const isolated = process.env.COMPOSE_PROJECT_NAME;
	assert(
		isolated && isolated !== 'docker' && isolated !== 'ts-tap-regtest',
		'The reorg needs its own Compose project'
	);
	// Reconnect the wallet subscriptions to an index rebuilt across a replaced tip.
	await promisify(execFile)(
		'docker',
		[
			'compose',
			'-p',
			isolated,
			'-f',
			'docker/compose.yml',
			'restart',
			'electrs'
		],
		{ timeout: 30000 }
	);
	await waitForElectrum();
}

async function breach(c: BreachCase) {
	const dir = mkdtempSync(join(tmpdir(), 'asset-breach-'));
	const abort = new AbortController();
	const waitFor = (
		label: string,
		probe: () => boolean | Promise<boolean>,
		timeout?: number
	): Promise<void> => until(label, probe, timeout, undefined, abort.signal);
	const a = wallet(dir, 'initiator', await freePort(), abort);
	const b = wallet(
		dir,
		'acceptor',
		await freePort(),
		abort,
		stageNativePeerEngine(dir).node
	);
	const owners: [NativeOwner, NativeOwner] = [a, b];
	const cheater = c.cheater === 'initiator' ? a : b,
		honest = cheater === a ? b : a;
	try {
		for (const o of owners) {
			o.step('starting original wallet');
			await o.start();
			for (let i = 0; i < 3; i++)
				await bitcoin('sendtoaddress', [await o.node.getNewAddress(), 0.02]);
		}
		await mine(6);
		for (const o of owners) await refresh(o);
		a.step('minting initial issuance');
		await a.adapter.minter.queue({
			name: 'Retired commitment ' + c.name,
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
		const id = coin.assetId,
			idBytes = Buffer.from(id, 'hex');
		const genesis = asset.decodeAsset(Buffer.from(coin.asset, 'hex')).genesis;
		await spend(a, b, genesis, 400n);
		for (const o of owners) {
			assert.equal(await balance(o, id), before[o.role]);
			o.allow((o === a ? b : a).node.getInfo().nodeId, idBytes);
			await refresh(o);
		}
		for (const o of owners) o.step('negotiating dual funding');
		await a.node.connectPeer(b.node.getInfo().nodeId, '127.0.0.1', b.port);
		const options = {
			fundingSatoshis: sats.initiator,
			dualFundedAssets: true,
			fundingFeeratePerkw: 1000,
			commitmentFeeratePerkw: 1000
		};
		a.node.lightningNode.openChannelV2(b.node.getInfo().nodeId, options);
		for (const o of owners) o.step('waiting for signed funding in Core');
		let fundingTxid = '';
		await waitFor('Core accepted funding from both owners', async () => {
			fundingTxid =
				a.node.listChannels().find((v) => v.fundingTxid)?.fundingTxid ?? '';
			return (
				!!fundingTxid &&
				(await bitcoin<string[]>('getrawmempool')).includes(fundingTxid)
			);
		});
		await mine(6);
		for (const o of owners) o.step('waiting for confirmed channel_ready');
		await waitFor('both wallets confirmed and exchanged channel_ready', () =>
			owners.every((o) =>
				o.node
					.listChannels()
					.some(
						(v) =>
							v.fundingTxid === fundingTxid &&
							String(v.state) === 'CHANNEL_READY'
					)
			)
		);
		const [view] = a.node.listChannels();
		const channelId = view.channelId;
		assert(view.fundingOutputIndex !== undefined);
		assert.equal(view.isPrivate, true);
		const opening = { txid: fundingTxid, index: view.fundingOutputIndex };
		for (const o of owners) {
			o.step('watching the confirmed channel');
			spliceNode(o);
			await bitcoin('sendtoaddress', [await o.node.getNewAddress(), 0.02]);
		}
		await mine(2);
		for (const o of owners) await refresh(o);
		a.step('minting an unrelated issuance');
		await a.adapter.minter.queue({
			name: 'Unrelated beside retired ' + c.name,
			type: asset.AssetType.Normal,
			amount: 37n
		});
		const separate = await a.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		assert.equal(
			(await a.adapter.minter.waitForConfirmation(separate.batchId)).state,
			tapgarden.BatchState.Finalized
		);
		const unrelated = (await a.adapter.minter.listAssets()).find(
			(r) => r.assetId !== id && !r.spent && !r.watchOnly
		);
		assert(unrelated && BigInt(unrelated.amount) === 37n);

		// The cheater's own signed opening exit, before any update supersedes it.
		const openingExit = reader(cheater).loadFinalOpeningExit(channelId);
		assert(openingExit);
		signedExit(openingExit.toString('hex'), opening);
		let retiredHeld: { parent: string; candidate: string } | undefined;
		const result = await exerciseAssetSplices(
			owners,
			id,
			channelId,
			opening,
			sats,
			units,
			before,
			waitFor,
			undefined,
			undefined,
			{
				stop: c.state === 0 ? 'broadcast' : 'resolved',
				beforeResolve: (candidate) => {
					const info = reader(cheater).loadAssetSpliceFundingInfo(channelId);
					assert.equal(info.pending.length, 1);
					const [g] = info.pending;
					signedExit(g.parent.localCommitment, opening);
					signedExit(g.candidate.localCommitment, candidate);
					retiredHeld = {
						parent: g.parent.localCommitment,
						candidate: g.candidate.localCommitment
					};
				}
			}
		);
		const point = result.breach;
		assert(point);
		const funding = c.branch === 'parent' ? point.parent : point.candidate;
		const retiredHex =
			c.state === 0 ? openingExit.toString('hex') : retiredHeld?.[c.branch];
		assert(retiredHex, 'Missing the retired commitment');
		const retired = signedExit(retiredHex, funding);
		const retiredId = retired.getId();
		// The cheater now holds a later exit on every live output.
		const current = reader(cheater)
			.loadFinalFundingExits(channelId)
			.map((e) => Transaction.fromBuffer(e.exit).getId());
		assert(current.length >= 1 && !current.includes(retiredId));
		console.log(
			JSON.stringify({
				retiredCommitment: c.name,
				retired: retiredId,
				stateNumber: c.state,
				branch: c.branch,
				funding,
				splice: point.candidate,
				cheater: c.cheater,
				offline: c.offline,
				currentExits: current
			})
		);

		a.node.disconnectPeer(b.node.getInfo().nodeId);
		await waitFor('both wallets dropped the connection', () =>
			owners.every((o) => o.node.getInfo().peerCount === 0)
		);
		cheater.step('stopping before its retired commitment is published');
		const resumeCheater = await cheater.pause();
		const resumeHonest = c.offline ? await honest.pause() : undefined;
		if (resumeHonest) honest.step('stopped while the commitment confirms');
		let orphan: string | undefined;
		if (c.branch === 'parent' && c.state === 1) {
			assert(point.block);
			orphan = point.block;
			await bitcoin('invalidateblock', [orphan]);
			await waitFor('the orphaned splice returned to the mempool', async () =>
				(await bitcoin<string[]>('getrawmempool')).includes(
					point.candidate.txid
				)
			);
		}
		const [test] = await bitcoin<{ allowed: boolean }[]>('testmempoolaccept', [
			[retiredHex]
		]);
		if (c.branch === 'parent') {
			// The splice is still unconfirmed and spends the same output. A miner
			// paid out of band takes the retired commitment instead.
			assert.equal(test.allowed, false);
			await bitcoin('prioritisetransaction', [retiredId, 0, 1_000_000]);
		} else assert.equal(test.allowed, true);
		await bitcoin('sendrawtransaction', [retiredHex]);
		const pool = await bitcoin<string[]>('getrawmempool');
		assert(pool.includes(retiredId));
		if (c.branch === 'parent') assert(!pool.includes(point.candidate.txid));
		await mine();
		if (orphan) await restartElectrs();
		const confirmed = await bitcoin<CoreTx>('getrawtransaction', [
			retiredId,
			true
		]);
		assert.equal(confirmed.confirmations, 1);
		assert(confirmed.blockhash);
		const retiredHeight = (
			await bitcoin<{ height: number }>('getblockheader', [confirmed.blockhash])
		).height;
		if (orphan)
			console.log(
				JSON.stringify({
					breachReorg: point.candidate.txid,
					orphan,
					replacement: confirmed.blockhash,
					retired: retiredId
				})
			);
		if (resumeHonest) {
			await mine();
			honest.step('restarting its original wallet after the confirmation');
			await resumeHonest();
		}

		// Every output but the anchors belongs to the defender now.
		const owed = retired.outs
			.map((o, vout) => ({ vout, value: o.value }))
			.filter((o) => o.value !== ANCHOR_SATS);
		assert(owed.length >= (c.state === 1 ? 4 : 2));
		const spenders = new Map<number, string>();
		const paced = pacedMiner(30);
		honest.step('taking every output of the retired commitment');
		await waitFor(
			'the defender spent every output of the retired commitment',
			async () => {
				const spends = await bitcoin<{ vout: number; spendingtxid?: string }[]>(
					'gettxspendingprevout',
					[owed.map((o) => ({ txid: retiredId, vout: o.vout }))]
				);
				for (const s of spends)
					if (s.spendingtxid) spenders.set(s.vout, s.spendingtxid);
				if (spenders.size === owed.length) {
					const pending = await bitcoin<string[]>('getrawmempool');
					if (![...spenders.values()].some((t) => pending.includes(t)))
						return true;
				}
				await paced();
				return false;
			},
			600000
		);
		// A claim rebuilt at a later tip is logged again; the one Core holds counts.
		const claims = honest.providerClaims.filter(
			(p) =>
				p.parent === retiredId &&
				[...spenders.entries()].some(([v, t]) => v === p.vout && t === p.claim)
		);
		const outputsOf = (keep: (p: (typeof claims)[number]) => boolean) =>
			new Set(claims.filter(keep).map((p) => p.vout));
		const penalty = outputsOf(
			(p) => p.method === 'recoverOutput' && p.revocation && p.delay === 0
		);
		assert.equal(penalty.size, 1, 'Expected one asset penalty claim');
		const own = outputsOf((p) => p.method === 'recoverOutput' && !p.revocation);
		assert.equal(own.size, 1, 'Expected the defender to claim its balance');
		const htlcs = outputsOf(
			(p) => p.method === 'recoverHtlc' && p.kind === 'htlc_revocation'
		);
		assert.equal(htlcs.size, c.state === 1 ? 1 : 0);
		assert.equal(
			new Set(claims.map((p) => p.vout)).size,
			penalty.size + own.size + htlcs.size
		);
		const cheaterDelay = cheater.payoutDelay;
		assert(cheaterDelay && cheaterDelay > 1);
		for (const o of owed) {
			const spender = spenders.get(o.vout)!;
			const tx = await bitcoin<CoreTx>('getrawtransaction', [spender, true]);
			assert(tx.blockhash && (tx.confirmations ?? 0) >= 1);
			const height = (
				await bitcoin<{ height: number }>('getblockheader', [tx.blockhash])
			).height;
			assert(
				height < retiredHeight + cheaterDelay,
				'The defender claimed after the cheater could have swept'
			);
			const input = tx.vin.find(
				(v) => v.txid === retiredId && v.vout === o.vout
			);
			assert(input);
			const signed = claims.find((p) => p.vout === o.vout);
			const role = signed
				? signed.method === 'recoverHtlc'
					? 'asset htlc revocation'
					: signed.revocation
						? 'asset penalty'
						: 'own balance'
				: 'plain htlc revocation';
			if (role === 'asset penalty') assert.equal(input.sequence, 0);
			console.log(
				JSON.stringify({
					breachSpend: c.name,
					owner: honest.role,
					commitment: retiredId,
					vout: o.vout,
					value: o.value,
					role,
					spender,
					sequence: input.sequence,
					witnessItems: input.txinwitness?.length ?? 0,
					height,
					commitmentHeight: retiredHeight,
					cheaterDelay
				})
			);
		}
		assert.equal(
			owed.filter((o) => !claims.some((p) => p.vout === o.vout)).length,
			c.state === 1 ? 1 : 0,
			'Only the plain HTLC is swept without the host'
		);

		const honestChange = before[honest.role] - units[honest.role];
		honest.step('waiting for the recovered units');
		const importing = pacedMiner(30);
		await waitFor(
			'the defender imported every unit of the channel',
			async () => {
				if ((await balance(honest, id)) === honestChange + total) return true;
				await importing();
				return false;
			},
			600000
		);
		const recovered: Point[] = [];
		let credited = 0n;
		for (const record of await owned(honest, id)) {
			const bytes = await honest.adapter.freighter.exportProof(
				idBytes,
				Buffer.from(record.scriptKey, 'hex'),
				record.anchorOutPoint
			);
			assert.equal(
				(
					await tapd<{ valid: boolean }>('/v1/taproot-assets/proofs/verify', {
						raw_proof_file: bytes.toString('hex')
					})
				).valid,
				true
			);
			const chain = proof
				.decodeFile(bytes)
				.proofs.map((p) => txid(proof.decodeProof(p.proofBytes).anchorTx));
			if (!chain.includes(retiredId)) continue;
			const [hash, n] = record.anchorOutPoint.split(':');
			assert(await bitcoin('gettxout', [hash, Number(n)]));
			credited += BigInt(record.amount);
			recovered.push({ txid: hash, index: Number(n) });
			console.log(
				JSON.stringify({
					breachRecovered: c.name,
					owner: honest.role,
					commitment: retiredId,
					creditedAnchor: record.anchorOutPoint,
					amount: record.amount
				})
			);
		}
		assert.equal(
			credited,
			total,
			'Every channel unit must come from the claims'
		);

		cheater.step('restarting after the defender took the channel');
		await resumeCheater();
		const cheaterChange = before[cheater.role] - units[cheater.role];
		await waitFor(
			'the cheater reads the channel closed with none of its units',
			async () => {
				const open = cheater.node
					.listChannels()
					.some(
						(v) =>
							v.channelId === channelId &&
							['CHANNEL_READY', 'NORMAL'].includes(String(v.state))
					);
				return (
					!open &&
					cheater.node.getBalance().assetChannelClosingSats === undefined &&
					(await balance(cheater, id)) === cheaterChange
				);
			},
			180000
		);
		const [hash, n] = unrelated.anchorOutPoint.split(':');
		assert(
			await bitcoin('gettxout', [hash, Number(n)]),
			'The unrelated issuance must stay unspent'
		);

		honest.step('spending every recovered unit');
		const all = await balance(honest, id);
		const sent = await spend(honest, cheater, genesis, all);
		assert(sent);
		const spending = await bitcoin<CoreTx>('getrawtransaction', [sent, true]);
		assert((spending.confirmations ?? 0) >= 1);
		for (const prev of recovered) {
			assert(
				spending.vin.some((v) => v.txid === prev.txid && v.vout === prev.index)
			);
			assert.equal(await bitcoin('gettxout', [prev.txid, prev.index]), null);
			console.log(
				JSON.stringify({
					owner: honest.role,
					spentRecovered: { txid: prev.txid, vout: prev.index },
					spendingTxid: sent
				})
			);
		}
		assert.equal(await balance(honest, id), 0n);
		assert.equal(await balance(cheater, id), 1000n);
		console.log(
			'retired commitment case ' +
				c.name +
				' passed, funding ' +
				funding.txid +
				':' +
				funding.index +
				', retired ' +
				retiredId +
				', cheater ' +
				c.cheater
		);
	} finally {
		await Promise.allSettled(owners.map((o) => o.close()));
		rmSync(dir, { force: true, recursive: true });
	}
}

async function main() {
	if (!capable())
		throw Error('Beignet must advertise the dualFunding:v1 extension');
	assert.equal(
		process.env.LIGHTNING_REGTEST_ASSET_RECOVERY,
		'1',
		'A revocation claim needs the recovery enrollment'
	);
	assert.equal(process.env.LIGHTNING_REGTEST_ASSET_BREACH, '1');
	if (
		typeof (
			native.node as unknown as {
				LightningNode?: { prototype?: { startAssetSplice?: unknown } };
			}
		).LightningNode?.prototype?.startAssetSplice !== 'function'
	)
		throw Error('Engine does not expose the asset splice SDK entry');
	const only = process.env.LIGHTNING_REGTEST_ASSET_BREACH_CASES?.split(',');
	const cases = only ? CASES.filter((c) => only.includes(c.name)) : CASES;
	assert(cases.length, 'No retired commitment case selected');
	if (process.argv.includes('--check')) return;
	await configureTapd();
	for (const c of cases) await breach(c);
}
if (require.main === module)
	main().catch((error) => {
		console.error(describeError(error));
		process.exitCode = 1;
	});
