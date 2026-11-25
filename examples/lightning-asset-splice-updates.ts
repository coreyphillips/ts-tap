import assert from 'assert/strict';
import { createHash, randomBytes } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { message } from 'beignet/lightning';
import { tapchannelmsg } from 'ts-tap';
import type { NativeOwner, Role } from './lightning-dual-funding-regtest';
import type { UpdateChange } from '../packages/beignet/src/lightning-dual-update-types';

type Amounts = Record<Role, bigint>;
type Funding = { txid: string; index: number };
type Wait = (
	label: string,
	probe: () => boolean | Promise<boolean>,
	timeout?: number
) => Promise<void>;
interface Htlc {
	id: string;
	offeredBy: 'local' | 'peer';
	paymentHash: string;
	cltvExpiry: number;
	amountMsat: string;
	allocations: { assetId: string; units: string }[];
}
interface Branch {
	fundingTxid: string;
	fundingRoot: string;
	outputIndex: number;
	localCommitment: string;
	remoteCommitment: string;
	localProofs: string;
	remoteProofs: string;
	localRecovery: { localBalanceMsat: string; remoteBalanceMsat: string };
	remoteRecovery: { localBalanceMsat: string; remoteBalanceMsat: string };
}
interface Secured {
	height: string;
	digest: string;
	feerate: number;
	htlcs: Htlc[];
	members: Branch[];
	peerCommitments: string[];
	localCommitments: string[];
}
interface Reader {
	assetSpliceUpdateHead(id: string): {
		committed?: Secured;
		inProgress?: unknown;
		nextNumber: bigint;
		nextLocalId: bigint;
	};
	loadAssetSpliceFundingInfo(id: string): {
		active?: { candidate: Branch };
		awaitingImport: boolean;
		reconciliation: boolean;
		pending: {
			finalDigest: string;
			priorDigest?: string;
			parent: Branch;
			candidate: Branch;
		}[];
	};
	readAssetSpliceJournal(id: string): { hash: string; sequence: number };
	loadFinalFundingExits(id: string): { exit: Buffer }[];
}
interface Author {
	startAssetSpliceUpdate(
		id: Buffer,
		changes: readonly UpdateChange[]
	): Promise<void>;
}
interface ObservedFunding {
	assetUpdateHeight(id: string): number | undefined;
	assetSpliceConfirmation: {
		hasCurrentInclusion(id: string, txid: string, height: number): boolean;
	};
}
export async function startNativeMixedResolution(
	wait: Wait,
	watchesReady: () => boolean,
	observe: () => { stamp: string; ready: boolean },
	start: () => Promise<void>
): Promise<void> {
	const before = observe().stamp;
	let failure: { error: unknown } | undefined;
	await wait(
		'both original wallets verified the one-confirmation candidate',
		async () => {
			try {
				if (!watchesReady()) return false;
				const now = observe();
				assert.equal(
					now.stamp,
					before,
					'Mixed resolution funding or journal changed'
				);
				if (!now.ready) return false;
				try {
					await start();
				} catch (error) {
					if (
						!(error instanceof Error) ||
						error.message !==
							'Asset update is waiting for verified live funding'
					)
						throw error;
					assert.equal(
						observe().stamp,
						before,
						'Mixed resolution funding or journal changed'
					);
					return false;
				}
			} catch (error) {
				failure = { error };
			}
			return true;
		},
		60000
	);
	if (failure) throw failure.error;
}
const roles = ['initiator', 'acceptor'] as const;
const other = (r: Role): Role => (r === 'initiator' ? 'acceptor' : 'initiator');
const hash = (b: Buffer) => createHash('sha256').update(b).digest();
const allocatedSats = 4000n,
	plainSats = 3000n,
	unitsPaid = 7n,
	feerate = 1100;
const point = (f: Funding) => f.txid + ':' + f.index;
const source = (b: Branch) => b.fundingTxid + ':' + b.outputIndex;
const reader = (o: NativeOwner) => o.node.getStorage() as unknown as Reader;
const author = (o: NativeOwner) => o.node.lightningNode as unknown as Author;
interface Expected {
	funding: Funding;
	sats: Amounts;
	units: Amounts;
}
export function expectedMixedBalances(
	expected: Expected,
	stage: 'held' | 'resolved'
) {
	const sats = { ...expected.sats },
		units = { ...expected.units };
	sats.initiator -= allocatedSats;
	units.initiator -= unitsPaid;
	if (stage === 'held') sats.initiator -= plainSats;
	else {
		sats.acceptor += allocatedSats;
		units.acceptor += unitsPaid;
	}
	return { sats, units };
}
function checkBranch(
	b: Branch,
	role: Role,
	e: Expected,
	id: string,
	held: boolean
) {
	assert.equal(source(b), point(e.funding));
	const want = expectedMixedBalances(e, held ? 'held' : 'resolved');
	for (const s of ['local', 'remote'] as const) {
		const tx = Transaction.fromHex(
			s === 'local' ? b.localCommitment : b.remoteCommitment
		);
		assert.equal(tx.ins.length, 1);
		assert.equal(
			Buffer.from(tx.ins[0].hash).reverse().toString('hex'),
			b.fundingTxid
		);
		assert.equal(tx.ins[0].index, b.outputIndex);
		if (s === 'local') assert.equal(tx.ins[0].witness[0]?.length, 64);
		const r = s === 'local' ? b.localRecovery : b.remoteRecovery;
		assert.equal(BigInt(r.localBalanceMsat), want.sats[role] * 1000n);
		assert.equal(BigInt(r.remoteBalanceMsat), want.sats[other(role)] * 1000n);
		const c = tapchannelmsg.decodeCommitment(
			Buffer.from(s === 'local' ? b.localProofs : b.remoteProofs, 'hex')
		);
		const holder = s === 'local' ? role : other(role);
		for (const [assets, wanted] of [
			[c.localAssets, want.units[holder]],
			[c.remoteAssets, want.units[other(holder)]]
		] as const) {
			assert.equal(assets.length, 1);
			assert.equal(assets[0].assetId.toString('hex'), id);
			assert.equal(assets[0].amount, wanted);
		}
		const locked = [
			...c.outgoingHtlcAssets.values(),
			...c.incomingHtlcAssets.values()
		].flat();
		assert.equal(locked.length, held ? 1 : 0);
		if (held) {
			assert.equal(locked[0].assetId.toString('hex'), id);
			assert.equal(locked[0].amount, unitsPaid);
		}
	}
}
export function checkMixedRecords(
	records: readonly Buffer[],
	expected: readonly Funding[],
	id: string,
	held: boolean
) {
	assert.equal(records.length, expected.length);
	const pending = new Set(expected.map((f) => f.txid));
	for (const raw of records) {
		const d = message.decodeCommitmentSignedMessage(raw, {
			customRecords: true
		});
		assert(
			d.fundingTxid &&
				pending.delete(Buffer.from(d.fundingTxid).reverse().toString('hex'))
		);
		assert.equal(d.htlcSignatures.length, held ? 2 : 0);
		assert.equal(d.customRecords?.size, 1);
		const custom = d.customRecords!.get(65537n);
		assert(custom);
		const rows = tapchannelmsg.decodeHtlcPartialSigs(custom);
		assert.deepEqual(rows.map((a) => a.length).sort(), held ? [0, 1] : []);
		if (held) {
			const [sig] = rows.flat();
			assert.equal(sig.assetId.toString('hex'), id);
			assert.equal(sig.sigHashType, 0x83);
			assert.equal(sig.signature.length, 64);
		}
	}
	assert.equal(pending.size, 0);
}
export class NativeMixedUpdate {
	private readonly allocatedPreimage = randomBytes(32);
	private readonly plainHash = hash(randomBytes(32));
	private readonly heldHashes = [
		hash(this.allocatedPreimage).toString('hex'),
		this.plainHash.toString('hex')
	];
	private prior?: Secured;
	private settled?: Secured;
	private first = 0n;
	private initialHeight = 0n;
	private expiry = 0;
	constructor(
		private readonly owners: [NativeOwner, NativeOwner],
		private readonly id: string,
		private readonly channel: string,
		private readonly wait: Wait,
		private readonly parent: Expected,
		/** The splice spends the opening funding, so no splice was adopted yet. */
		private readonly fromOpening = false
	) {}
	private async state(height: bigint, expected: Expected[], held: boolean) {
		let result: Secured | undefined;
		await this.wait(
			'both original wallets revoked the preceding mixed HTLC state',
			() => {
				const states = this.owners.map((o) =>
					reader(o).assetSpliceUpdateHead(this.channel)
				);
				if (
					states.some(
						(h) => h.inProgress || h.committed?.height !== String(height)
					)
				)
					return false;
				const [a, b] = states.map((h) => h.committed!);
				assert.equal(a.digest, b.digest);
				for (const [i, st] of [a, b].entries()) {
					assert.equal(st.feerate, feerate);
					assert.equal(st.members.length, expected.length);
					assert.equal(st.htlcs.length, held ? 2 : 0);
					for (const [j, h] of st.htlcs.entries()) {
						assert.equal(h.id, String(this.first + BigInt(j)));
						assert.equal(h.offeredBy, i ? 'peer' : 'local');
						assert.equal(
							h.amountMsat,
							String((j ? plainSats : allocatedSats) * 1000n)
						);
						assert.equal(h.paymentHash, this.heldHashes[j]);
						assert.equal(h.cltvExpiry, this.expiry + j);
						assert.deepEqual(
							h.allocations,
							j ? [] : [{ assetId: this.id, units: String(unitsPaid) }]
						);
					}
					for (const e of expected) {
						const matches = st.members.filter(
							(m) => source(m) === point(e.funding)
						);
						assert.equal(matches.length, 1);
						checkBranch(matches[0], roles[i], e, this.id, held);
					}
					for (const wires of [st.localCommitments, st.peerCommitments])
						checkMixedRecords(
							wires.map((x) => Buffer.from(x, 'hex')),
							expected.map((e) => e.funding),
							this.id,
							held
						);
				}
				result = a;
				return true;
			},
			600000
		);
		assert(result);
		return result;
	}
	async offer(block: number) {
		const h = reader(this.owners[0]).assetSpliceUpdateHead(this.channel);
		this.first = h.nextLocalId;
		this.initialHeight = h.nextNumber;
		this.expiry = block + 144;
		this.owners[0].step(
			'offering an allocated HTLC and a plain HTLC on confirmed funding'
		);
		const changes: UpdateChange[] = [
			{ kind: 'fee', feeratePerKw: feerate },
			...[0, 1].map((j): UpdateChange => ({
				kind: 'add',
				htlc: {
					id: this.first + BigInt(j),
					offeredBy: 'local',
					amountMsat: (j ? plainSats : allocatedSats) * 1000n,
					paymentHash: Buffer.from(this.heldHashes[j], 'hex'),
					cltvExpiry: this.expiry + j,
					allocations: j ? [] : [{ assetId: this.id, units: unitsPaid }]
				}
			}))
		];
		await author(this.owners[0]).startAssetSpliceUpdate(
			Buffer.from(this.channel, 'hex'),
			changes
		);
		this.prior = await this.state(this.initialHeight, [this.parent], true);
	}
	async resolve(candidate: Expected, block: { height: number; hash: string }) {
		assert(this.prior);
		for (const [i, o] of this.owners.entries()) {
			assert(!o.spliceAdoptions.has(candidate.funding.txid));
			const info = reader(o).loadAssetSpliceFundingInfo(this.channel);
			assert.equal(info.pending.length, 1);
			const [g] = info.pending;
			assert.equal(g.priorDigest, this.prior.digest);
			checkBranch(g.parent, roles[i], this.parent, this.id, true);
			checkBranch(g.candidate, roles[i], candidate, this.id, true);
		}
		this.owners[1].step(
			'fulfilling allocated units and failing the plain HTLC across both funding outputs'
		);
		const changes: UpdateChange[] = [
			{
				kind: 'fulfill',
				offeredBy: 'peer',
				id: this.first,
				preimage: Buffer.from(this.allocatedPreimage)
			},
			{
				kind: 'fail',
				offeredBy: 'peer',
				id: this.first + 1n,
				reason: Buffer.of(0x20, 0x02)
			}
		];
		const inclusion = (o: NativeOwner): boolean => {
			const electrum = o.node.getWallet().electrum;
			const tip = electrum.getBlockHeader();
			assert(tip.height <= block.height, 'Mixed resolution height changed');
			if (tip.height !== block.height) return false;
			assert.equal(
				electrum.getBlockHashFromHex({ blockHex: tip.hex }),
				block.hash
			);
			const manager =
				o.node.lightningNode.getChannelManager() as unknown as ObservedFunding;
			return manager.assetSpliceConfirmation.hasCurrentInclusion(
				this.channel,
				candidate.funding.txid,
				block.height
			);
		};
		await startNativeMixedResolution(
			this.wait,
			() => this.owners.every(inclusion),
			() => {
				const states = this.owners.map((o) => {
					const storage = reader(o);
					const head = storage.assetSpliceUpdateHead(this.channel);
					const info = storage.loadAssetSpliceFundingInfo(this.channel);
					assert(
						!head.inProgress && head.nextNumber === this.initialHeight + 1n
					);
					assert.equal(head.committed?.digest, this.prior!.digest);
					assert(!info.awaitingImport && !info.reconciliation);
					assert.equal(!info.active, this.fromOpening);
					assert(!o.spliceAdoptions.has(candidate.funding.txid));
					assert.equal(info.pending.length, 1);
					const [pending] = info.pending;
					assert.equal(pending.priorDigest, this.prior!.digest);
					if (info.active) {
						assert.equal(
							source(info.active.candidate),
							point(this.parent.funding)
						);
						assert.equal(
							pending.parent.fundingRoot,
							info.active.candidate.fundingRoot
						);
					}
					assert.equal(source(pending.parent), point(this.parent.funding));
					assert.equal(source(pending.candidate), point(candidate.funding));
					const journal = storage.readAssetSpliceJournal(this.channel);
					const manager =
						o.node.lightningNode.getChannelManager() as unknown as ObservedFunding;
					return {
						stamp: [
							journal.sequence,
							journal.hash,
							pending.finalDigest,
							pending.parent.fundingRoot,
							pending.candidate.fundingRoot
						],
						ready:
							inclusion(o) &&
							manager.assetUpdateHeight(this.channel) === block.height
					};
				});
				assert.deepEqual(states[0].stamp.slice(2), states[1].stamp.slice(2));
				return {
					stamp: JSON.stringify(states.map((s) => s.stamp)),
					ready: states.every((s) => s.ready)
				};
			},
			() =>
				author(this.owners[1]).startAssetSpliceUpdate(
					Buffer.from(this.channel, 'hex'),
					changes
				)
		);
		this.settled = await this.state(
			this.initialHeight + 1n,
			[this.parent, candidate],
			false
		);
		console.log(
			JSON.stringify({
				stage: 'resolved below splice lock depth',
				funding: [point(this.parent.funding), point(candidate.funding)],
				fulfilledSats: String(allocatedSats),
				fulfilledUnits: String(unitsPaid),
				failedSats: String(plainSats),
				commitmentFeeratePerKw: feerate
			})
		);
		return {
			sats: { initiator: -allocatedSats, acceptor: allocatedSats },
			units: { initiator: -unitsPaid, acceptor: unitsPaid }
		};
	}
	adopted(funding: Funding) {
		assert(this.settled);
		for (const owner of this.owners) {
			const storage = reader(owner),
				state = storage.assetSpliceUpdateHead(this.channel).committed;
			assert.equal(state?.digest, this.settled.digest);
			const info = storage.loadAssetSpliceFundingInfo(this.channel);
			assert.equal(info.pending.length, 0);
			assert(info.active);
			assert.equal(source(info.active.candidate), point(funding));
			const matches = storage
				.loadFinalFundingExits(this.channel)
				.filter(({ exit }) => {
					const input = Transaction.fromBuffer(exit).ins[0];
					return (
						input.index === funding.index &&
						Buffer.from(input.hash).reverse().toString('hex') === funding.txid
					);
				});
			assert.equal(matches.length, 1);
			const [ex] = matches;
			assert.equal(
				ex.exit.toString('hex'),
				state!.members.find((m) => source(m) === point(funding))!
					.localCommitment
			);
		}
	}
}
