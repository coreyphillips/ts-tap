import type { NativeRecoveryHtlc } from './lightning-splice-htlc-recovery';
import assert from 'assert/strict';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { asset, isTapError, lightning, proof } from 'ts-tap';
import { bitcoin, mine, tapd, waitForElectrum } from './helpers';
import { NativeMixedUpdate } from './lightning-asset-splice-updates';
import type { NativeOwner, Role } from './lightning-dual-funding-regtest';

export type PendingExit = 'parent' | 'candidate';
type Move = 'deposit' | 'withdrawal' | 'bitcoin';
interface NativeSpliceCase {
	move: Move;
	exercise?: 'reorg' | 'restart' | 'mixed';
}
type WaitFor = (
	label: string,
	poll: () => boolean | Promise<boolean>,
	timeout?: number
) => Promise<void>;

export async function startNativeSpliceWhenReady(
	wait: WaitFor,
	ready: () => boolean,
	begins: () => number,
	start: () => Promise<void>
): Promise<void> {
	let failure: { error: unknown } | undefined;
	const before = begins();
	await wait(
		'both wallets admitted the splice on the confirmed funding',
		async () => {
			if (!ready()) return false;
			if (begins() !== before) {
				failure = {
					error: Error('A splice attempt started while awaiting funding')
				};
				return true;
			}
			try {
				await start();
			} catch (error) {
				// A new block can invalidate the snapshot between the two public calls.
				// The engine journals peer-splice before sending its first stfu.
				if (
					error instanceof Error &&
					error.message ===
						'Asset splice requires an active, confirmed original wallet funding output' &&
					begins() === before
				)
					return false;
				failure = { error };
			}
			return true;
		},
		60000
	);
	if (failure) throw failure.error;
}
export function nativeSpliceCases(updates: boolean): NativeSpliceCase[] {
	if (updates)
		return [{ move: 'deposit' }, { move: 'bitcoin', exercise: 'mixed' }];
	return [
		{ move: 'deposit', exercise: 'reorg' },
		{ move: 'withdrawal', exercise: 'restart' },
		{ move: 'bitcoin' }
	];
}
const roles = ['initiator', 'acceptor'] as const;
const amounts = {
	deposit: { initiator: 47n, acceptor: 25n },
	withdrawal: { initiator: -23n, acceptor: -17n },
	bitcoin: { initiator: 0n, acceptor: 0n }
};
const capacityChanges = {
	deposit: { initiator: -1200n, acceptor: -1200n },
	withdrawal: { initiator: -2200n, acceptor: -2200n },
	bitcoin: { initiator: -4600n, acceptor: 0n }
};
type Parent = { txid: string; index: number };
/** Where a run that publishes a retired commitment leaves the splice. */
export interface NativeBreachStop {
	/** 'broadcast' leaves the splice unconfirmed in the mempool after the held
	 * HTLC state revoked the opening. 'resolved' stops once that state is
	 * itself revoked across both funding outputs at one confirmation. */
	stop: 'broadcast' | 'resolved';
	/** Runs with the held state signed on both outputs, before it is revoked. */
	beforeResolve?: (candidate: Parent) => void | Promise<void>;
}
export interface NativeBreachPoint {
	parent: Parent;
	candidate: Parent;
	/** The block that holds the splice, for the resolved stop. */
	block?: string;
}
export interface NativeSpliceResult {
	parent: Parent;
	generations: string[];
	sats: Record<Role, bigint>;
	units: Record<Role, bigint>;
	settledUnits: Record<Role, bigint>;
	breach?: NativeBreachPoint;
}
type SelectContext = {
	channelId: string;
	peer: string;
	oldOutpoint: asset.OutPoint;
	isInitiator?: boolean;
};
interface AuthorizedMove {
	id: string;
	channelId: string;
	peer: string;
	parent: Parent;
	move: Move;
	started: boolean;
	bitcoinWithdrawalScript?: Buffer;
	wrongIssuance?: boolean;
}
export class NativeSplicePolicy {
	private move?: AuthorizedMove;
	refused = false;
	recordChannelRefusal(channelId: Buffer, reason: string | Error): boolean {
		const text = reason instanceof Error ? reason.message : reason;
		if (
			!this.move?.wrongIssuance ||
			this.move.channelId !== channelId.toString('hex') ||
			text !== 'Invalid owner or per-issuance splice movement'
		)
			return false;
		this.refused = true;
		return true;
	}
	recordRefusal(method: string, error: unknown): boolean {
		if (
			!this.move?.wrongIssuance ||
			!['describeSplice', 'prepareSplice', 'proposeSplice'].includes(method)
		)
			return false;
		if (
			!isTapError(error, lightning.FundingErrorCode.InvalidProof) ||
			error.message !==
				lightning.FundingErrorCode.InvalidProof +
					': unaccounted splice issuance'
		)
			return false;
		this.refused = true;
		return true;
	}
	constructor(private readonly owner: Role) {}
	authorize(move: AuthorizedMove): void {
		this.refused = false;
		this.move = move;
	}
	select = async (ctx: SelectContext) => {
		const m = this.move;
		assert(m, 'Wallet has no approved splice');
		assert.equal(ctx.channelId, m.channelId);
		assert.equal(ctx.peer, m.peer);
		assert.equal(ctx.isInitiator, m.started);
		assert.equal(
			Buffer.from(ctx.oldOutpoint.hash).reverse().toString('hex'),
			m.parent.txid
		);
		assert.equal(ctx.oldOutpoint.index, m.parent.index);
		const delta = m.wrongIssuance
			? this.owner === 'initiator'
				? -1n
				: 0n
			: amounts[m.move][this.owner];
		return {
			assets: delta ? [{ assetId: Buffer.from(m.id, 'hex'), delta }] : [],
			relativeSatoshis: capacityChanges[m.move][this.owner],
			maximumFeeSats: 5000n,
			bitcoinOutputs: m.bitcoinWithdrawalScript
				? [{ script: m.bitcoinWithdrawalScript, value: 3000n }]
				: []
		};
	};
}
interface SpliceNode {
	getChannelManager(): {
		isAssetSpliceFundingAvailable(
			channelId: string,
			fundingTxid: string
		): boolean;
	};
	startAssetSplice(
		id: Buffer,
		options: { fundingFeeratePerkw: number; minimumDepth: number }
	): Promise<void>;
}
export function spliceNode(owner: NativeOwner): SpliceNode {
	const n = owner.node.lightningNode as typeof owner.node.lightningNode &
		Partial<SpliceNode>;
	assert(
		typeof n.startAssetSplice === 'function',
		'Engine does not expose startAssetSplice'
	);
	return n as SpliceNode;
}
type SpliceJournalRecord = {
	kind: string;
	index?: number;
	field?: string;
};
function spliceRecords(
	owner: NativeOwner,
	id: string
): readonly SpliceJournalRecord[] {
	const store = owner.node.getStorage() as unknown as {
		readAssetSpliceJournal(id: string): { records: SpliceJournalRecord[] };
	};
	return store.readAssetSpliceJournal(id).records;
}
function startOnConfirmedParent(
	owners: [NativeOwner, NativeOwner],
	starter: NativeOwner,
	channelId: string,
	parent: Parent,
	opening: boolean,
	wait: WaitFor
): Promise<void> {
	return startNativeSpliceWhenReady(
		wait,
		() =>
			owners.every((owner) => {
				const info = owner.node
					.listChannels()
					.find((c) => c.channelId === channelId);
				return (
					info?.fundingTxid === parent.txid &&
					info.fundingOutputIndex === parent.index &&
					['CHANNEL_READY', 'NORMAL'].includes(String(info.state)) &&
					(opening ||
						spliceNode(owner)
							.getChannelManager()
							.isAssetSpliceFundingAvailable(channelId, parent.txid))
				);
			}),
		() =>
			owners.reduce(
				(sum, owner) =>
					sum +
					spliceRecords(owner, channelId).filter(
						(r) => r.kind === 'peer-splice'
					).length,
				0
			),
		() =>
			spliceNode(starter).startAssetSplice(Buffer.from(channelId, 'hex'), {
				fundingFeeratePerkw: 1000,
				minimumDepth: 3
			})
	);
}
type CoreTx = {
	txid: string;
	hex: string;
	vin: { txid: string; vout: number }[];
	vout: { n: number; value: number; scriptPubKey: { hex: string } }[];
	blockhash?: string;
	confirmations?: number;
};
async function outputProof(
	owner: NativeOwner,
	id: string,
	op: Parent,
	expected: bigint
) {
	const point = op.txid + ':' + op.index;
	const rows = (await owner.adapter.freighter.listAssets()).filter(
		(r) =>
			r.assetId === id && r.anchorOutPoint === point && r.watchOnly && !r.spent
	);
	assert.equal(
		rows.length,
		1,
		'Each wallet must import the joint output exactly once'
	);
	const row = rows[0];
	assert.equal(BigInt(row.amount), expected);
	const bytes = await owner.adapter.freighter.exportProof(
		Buffer.from(id, 'hex'),
		Buffer.from(row.scriptKey, 'hex'),
		point
	);
	const accepted = await tapd<{ valid: boolean }>(
		'/v1/taproot-assets/proofs/verify',
		{ raw_proof_file: bytes.toString('hex') }
	);
	assert.equal(accepted.valid, true);
	const end = proof.fileLastProof(proof.decodeFile(bytes));
	assert.equal(
		Buffer.from(proof.txid(end.anchorTx)).reverse().toString('hex'),
		op.txid
	);
	assert.equal(end.inclusionProof.outputIndex, op.index);
	await owner.adapter.chain.verifyHeader(end.blockHeader, end.blockHeight);
	return end.blockHeight;
}

export async function exerciseAssetSplices(
	owners: [NativeOwner, NativeOwner],
	id: string,
	channelId: string,
	opening: Parent,
	initialSats: Record<Role, bigint>,
	initialUnits: Record<Role, bigint>,
	before: Record<Role, bigint>,
	waitFor: (
		label: string,
		probe: () => boolean | Promise<boolean>,
		timeout?: number
	) => Promise<void>,
	pendingExit?: PendingExit,
	held?: NativeRecoveryHtlc,
	breach?: NativeBreachStop
): Promise<NativeSpliceResult> {
	const sats = { ...initialSats },
		units = { ...initialUnits };
	const generations = [opening.txid],
		settledUnits = { initiator: 0n, acceptor: 0n };
	let parent = opening;
	const cases: NativeSpliceCase[] = breach
		? [{ move: 'bitcoin', exercise: 'mixed' }]
		: pendingExit
			? [{ move: 'deposit' }, { move: 'bitcoin' }]
			: nativeSpliceCases(
					process.env.LIGHTNING_REGTEST_ASSET_SPLICE_UPDATES === '1'
				);
	for (const { move, exercise } of cases) {
		const starter = move === 'withdrawal' ? owners[1] : owners[0];
		const mixed =
			exercise === 'mixed'
				? new NativeMixedUpdate(
						owners,
						id,
						channelId,
						waitFor,
						{
							funding: parent,
							sats: { ...sats },
							units: { ...units }
						},
						parent.txid === opening.txid
					)
				: undefined;
		const walletAddress =
			move === 'bitcoin' ? await owners[0].node.getNewAddress() : undefined;
		const withdrawal = walletAddress
			? Buffer.from(
					(
						await bitcoin<{ scriptPubKey: string }>('validateaddress', [
							walletAddress
						])
					).scriptPubKey,
					'hex'
				)
			: undefined;
		if (withdrawal)
			assert.equal(withdrawal.subarray(0, 2).toString('hex'), '0014');
		if (held && move === 'bitcoin')
			await held.offer(owners, id, channelId, waitFor);
		if (mixed) await mixed.offer(await bitcoin<number>('getblockcount'));
		for (const [i, owner] of owners.entries()) {
			owner.step('negotiating ' + move + ' splice');
			owner.splicePolicy.authorize({
				move,
				id,
				channelId,
				parent,
				peer: owners[1 - i].node.getInfo().nodeId,
				started: owner === starter,
				bitcoinWithdrawalScript: i === 0 ? withdrawal : undefined
			});
		}
		await startOnConfirmedParent(
			owners,
			starter,
			channelId,
			parent,
			parent.txid === opening.txid,
			waitFor
		);
		let next: CoreTx | undefined;
		await waitFor(
			'Core accepted ' + move + ' spending the previous funding output',
			async () => {
				const [spend] = await bitcoin<{ spendingtxid?: string }[]>(
					'gettxspendingprevout',
					[[{ txid: parent.txid, vout: parent.index }]]
				);
				if (!spend.spendingtxid) return false;
				next = await bitcoin<CoreTx>('getrawtransaction', [
					spend.spendingtxid,
					true
				]);
				return true;
			},
			600000
		);
		assert(next);
		assert(
			next.vin.some((v) => v.txid === parent.txid && v.vout === parent.index)
		);
		assert(!generations.includes(next.txid));
		for (const role of roles) {
			sats[role] += capacityChanges[move][role];
			units[role] += amounts[move][role];
		}
		const op = next.vout.filter(
			(v) =>
				BigInt(Math.round(v.value * 1e8)) === sats.initiator + sats.acceptor
		);
		assert.equal(op.length, 1);
		assert.equal(op[0].scriptPubKey.hex.slice(0, 4), '5120');
		if (withdrawal)
			assert(
				next.vout.some(
					(v) =>
						Math.round(v.value * 1e8) === 3000 &&
						v.scriptPubKey.hex === withdrawal.toString('hex')
				)
			);
		const candidate = { txid: next.txid, index: op[0].n };
		console.log(
			JSON.stringify({ move, stage: 'Core accepted', parent, candidate })
		);
		if (breach?.stop === 'broadcast') {
			assert(mixed);
			const observed = await bitcoin<CoreTx>('getrawtransaction', [
				candidate.txid,
				true
			]);
			assert.equal(observed.confirmations ?? 0, 0);
			for (const owner of owners)
				assert(!owner.spliceAdoptions.has(candidate.txid));
			return {
				parent,
				generations,
				sats,
				units,
				settledUnits,
				breach: { parent, candidate }
			};
		}
		if (pendingExit && move === 'bitcoin') {
			held?.select(owners, channelId, pendingExit);
			if (pendingExit === 'candidate') await mine();
			const observed = await bitcoin<CoreTx>('getrawtransaction', [
				candidate.txid,
				true
			]);
			const confirmations = observed.confirmations ?? 0;
			assert.equal(confirmations, pendingExit === 'parent' ? 0 : 1);
			for (const owner of owners)
				assert(!owner.spliceAdoptions.has(candidate.txid));
			const parentOnChain = await bitcoin('gettxout', [
				parent.txid,
				parent.index,
				false
			]);
			assert.equal(!!parentOnChain, pendingExit === 'parent');
			console.log(
				JSON.stringify({ pendingExit, parent, candidate, confirmations })
			);
			if (pendingExit === 'parent') {
				for (const role of roles) sats[role] -= capacityChanges[move][role];
			} else generations.push(candidate.txid);
			return {
				parent: pendingExit === 'parent' ? parent : candidate,
				generations,
				sats,
				units,
				settledUnits
			};
		}
		await mine();
		const snapshot = await bitcoin<CoreTx>('getrawtransaction', [
			next.txid,
			true
		]);
		assert.equal(snapshot.confirmations, 1);
		console.log(
			JSON.stringify({
				move,
				stage: 'one confirmation',
				candidate,
				block: snapshot.blockhash
			})
		);
		for (const owner of owners) assert(!owner.spliceAdoptions.has(next.txid));
		if (exercise === 'reorg') {
			assert(snapshot.blockhash);
			await bitcoin('invalidateblock', [snapshot.blockhash]);
			await waitFor('orphaned splice returned to the mempool', async () =>
				(await bitcoin<string[]>('getrawmempool')).includes(candidate.txid)
			);
			const isolated = process.env.COMPOSE_PROJECT_NAME;
			assert(
				isolated && isolated !== 'docker' && isolated !== 'ts-tap-regtest',
				'The shallow reorg needs its own Compose project'
			);
			await bitcoin('generatetoaddress', [
				1,
				await bitcoin<string>('getnewaddress')
			]);
			// Reconnect the two original wallet subscriptions to an index rebuilt across a replaced tip.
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
			const replaced = await bitcoin<CoreTx>('getrawtransaction', [
				next.txid,
				true
			]);
			assert(replaced.blockhash && replaced.blockhash !== snapshot.blockhash);
			assert.equal(replaced.confirmations, 1);
			for (const owner of owners) assert(!owner.spliceAdoptions.has(next.txid));
			console.log(
				JSON.stringify({
					reorg: candidate.txid,
					orphan: snapshot.blockhash,
					replacement: replaced.blockhash
				})
			);
		}
		if (exercise === 'restart') {
			owners[0].node.disconnectPeer(owners[1].node.getInfo().nodeId);
			await owners[1].restart();
			await waitFor('both nodes observed the dropped connection', () =>
				owners.every((o) => !o.node.getInfo().peerCount)
			);
			await owners[0].node.connectPeer(
				owners[1].node.getInfo().nodeId,
				'127.0.0.1',
				owners[1].port
			);
		}
		for (const owner of owners) {
			owner.spliceObservations.minedSuccessor(
				channelId,
				parent,
				candidate,
				snapshot.vin
			);
		}
		if (mixed) {
			assert(snapshot.blockhash);
			const { height, confirmations } = await bitcoin<{
				height: number;
				confirmations: number;
			}>('getblockheader', [snapshot.blockhash]);
			assert.equal(confirmations, 1);
			await breach?.beforeResolve?.(candidate);
			const change = await mixed.resolve(
				{
					funding: candidate,
					sats: { ...sats },
					units: { ...units }
				},
				{ height, hash: snapshot.blockhash }
			);
			for (const role of roles) {
				settledUnits[role] += change.units[role];
				sats[role] += change.sats[role];
				units[role] += change.units[role];
			}
			assert.equal(
				(await bitcoin<CoreTx>('getrawtransaction', [candidate.txid, true]))
					.confirmations,
				1
			);
			if (breach?.stop === 'resolved')
				return {
					parent,
					generations,
					sats,
					units,
					settledUnits,
					breach: { parent, candidate, block: snapshot.blockhash }
				};
		}
		await mine(2);
		await waitFor(
			'both wallets imported ' + move + ' after matching locks',
			() =>
				owners.every((o) => {
					const info = o.node
						.listChannels()
						.find((channel) => channel.channelId === channelId);
					return (
						o.spliceAdoptions.has(candidate.txid) &&
						info?.fundingTxid === candidate.txid &&
						info.fundingOutputIndex === candidate.index &&
						info.localBalanceSats === Number(sats[o.role]) &&
						info.remoteBalanceSats ===
							Number(sats[o.role === 'initiator' ? 'acceptor' : 'initiator'])
					);
				}),
			180000
		);
		mixed?.adopted(candidate);
		for (const owner of owners) {
			const sums = await owner.adapter.freighter.listBalances();
			assert.equal(
				sums.find((b) => b.assetId === id)?.balance ?? 0n,
				before[owner.role] + settledUnits[owner.role] - units[owner.role]
			);
			await outputProof(owner, id, candidate, units.initiator + units.acceptor);
		}
		const get = await bitcoin<{ value: number; confirmations: number }>(
			'gettxout',
			[candidate.txid, candidate.index]
		);
		assert(get.confirmations >= 3);
		assert.equal(
			BigInt(Math.round(get.value * 1e8)),
			sats.initiator + sats.acceptor
		);
		console.log(
			JSON.stringify({
				move,
				parent,
				candidate,
				confirmations: get.confirmations,
				units: roles.map((r) => String(units[r])),
				satoshis: roles.map((r) => String(sats[r]))
			})
		);
		generations.push(candidate.txid);
		parent = candidate;
	}
	return {
		parent,
		generations,
		sats,
		units,
		settledUnits
	};
}

export async function refuseUnrelatedWithdrawal(
	owners: [NativeOwner, NativeOwner],
	channelId: string,
	unrelatedId: string,
	parent: Parent,
	waitFor: WaitFor,
	unrelated: Parent,
	rpc = bitcoin
): Promise<void> {
	for (const [i, owner] of owners.entries()) {
		owner.step('refusing an unrelated withdrawal');
		owner.splicePolicy.authorize({
			move: 'withdrawal',
			id: unrelatedId,
			channelId,
			parent,
			peer: owners[1 - i].node.getInfo().nodeId,
			started: i === 0,
			wrongIssuance: true
		});
	}
	const before = owners.map((o) => spliceRecords(o, channelId).length);
	await startOnConfirmedParent(
		owners,
		owners[0],
		channelId,
		parent,
		false,
		waitFor
	);
	await waitFor(
		'the exact foreign issuance was refused and both attempts retired',
		() =>
			owners.some((o) => o.splicePolicy.refused) &&
			owners.every((o, i) => {
				const records = spliceRecords(o, channelId).slice(before[i]);
				const begin = records.find((r) => r.kind === 'peer-splice');
				return (
					begin?.index !== undefined &&
					records.some(
						(r) =>
							r.kind === 'peer-splice-stage' &&
							r.field === 'retired' &&
							r.index === begin.index
					)
				);
			})
	);
	for (const [i, owner] of owners.entries()) {
		const records = spliceRecords(owner, channelId).slice(before[i]);
		assert.equal(
			records.filter((r) => r.kind === 'peer-splice').length,
			1,
			'Each device must record a single splice attempt'
		);
		assert(
			!records.some(
				(r) =>
					[
						'splice-authorization-start',
						'wallet-inputs',
						'funding-reserved',
						'funding-released'
					].includes(r.kind) ||
					(r.kind === 'exchange' && r.field === 'authorization') ||
					(r.kind === 'peer-splice-stage' && r.field === 'assembled')
			),
			'The refused splice authorized a transfer or reserved inputs'
		);
	}
	const points = [parent, unrelated].map((p) => ({
		txid: p.txid,
		vout: p.index
	}));
	const spends = await rpc<
		{ txid: string; vout: number; spendingtxid?: string }[]
	>('gettxspendingprevout', [points]);
	assert.deepEqual(
		spends,
		points,
		'The channel funding and unrelated asset must both remain unspent'
	);
	for (const { txid, vout } of points)
		assert(
			await rpc('gettxout', [txid, vout]),
			'Expected an unspent output at ' + txid + ':' + vout
		);
}
