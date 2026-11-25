import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { NativeOwner, Role } from './lightning-dual-funding-regtest';
import type { UpdateChange } from '../packages/beignet/src/lightning-dual-update-types';
import { bitcoin } from './helpers';

const units = 7n;
export const recoveryHtlcSats = 16000n;
type Wait = (
	label: string,
	probe: () => boolean | Promise<boolean>,
	timeout?: number
) => Promise<void>;
type HtlcRecord = {
	id: string;
	offeredBy: 'local' | 'peer';
	outputIndex: number | null;
	paymentHash: string;
};
interface HtlcStorage {
	assetSpliceUpdateHead(id: string): {
		nextNumber: bigint;
		nextLocalId: bigint;
		committed?: { height: string; htlcs: HtlcRecord[] };
	};
	loadAssetSpliceFundingInfo(id: string): {
		pending: { parent: Branch; candidate: Branch }[];
	};
	savePreimage(hash: string, preimage: Buffer): void;
}
interface Branch {
	localRecovery: { htlcs: HtlcRecord[] };
	remoteRecovery: { htlcs: HtlcRecord[] };
}
const storage = (o: NativeOwner) =>
	o.node.getStorage() as unknown as HtlcStorage;

export class NativeRecoveryHtlc {
	readonly units = units;
	readonly amountSats = recoveryHtlcSats;
	readonly succeeds: boolean;
	readonly receiver: Role;
	private hash = '';
	expiry = 0;
	outputIndex?: number;
	constructor(readonly closer: Role) {
		this.succeeds = closer === 'acceptor';
		this.receiver = this.succeeds ? 'acceptor' : 'initiator';
	}
	async offer(
		owners: [NativeOwner, NativeOwner],
		id: string,
		channel: string,
		wait: Wait
	) {
		const preimage = randomBytes(32);
		this.hash = createHash('sha256').update(preimage).digest('hex');
		this.expiry = (await bitcoin<number>('getblockcount')) + 144;
		const head = storage(owners[0]).assetSpliceUpdateHead(channel);
		if (this.succeeds) storage(owners[1]).savePreimage(this.hash, preimage);
		const sdk = owners[0].node.lightningNode as unknown as {
			startAssetSpliceUpdate(
				id: Buffer,
				changes: UpdateChange[]
			): Promise<void>;
		};
		await sdk.startAssetSpliceUpdate(Buffer.from(channel, 'hex'), [
			{
				kind: 'add',
				htlc: {
					id: head.nextLocalId,
					offeredBy: 'local',
					paymentHash: Buffer.from(this.hash, 'hex'),
					amountMsat: this.amountSats * 1000n,
					cltvExpiry: this.expiry,
					allocations: [{ assetId: id, units: this.units }]
				}
			}
		]);
		await wait(
			'both peers secured the HTLC before starting the splice',
			() =>
				owners.every((o) => {
					const signed = storage(o).assetSpliceUpdateHead(channel).committed;
					return (
						signed?.height === head.nextNumber.toString() &&
						signed.htlcs.some((h) => h.paymentHash === this.hash)
					);
				}),
			120000
		);
	}
	select(
		owners: [NativeOwner, NativeOwner],
		channel: string,
		funding: 'parent' | 'candidate'
	) {
		const holder = owners.find((o) => o.role === this.closer)!;
		const records = storage(holder).loadAssetSpliceFundingInfo(channel).pending;
		assert.equal(records.length, 1);
		const h = records[0][funding].localRecovery.htlcs.find(
			(row) => row.paymentHash === this.hash
		);
		assert(h && h.outputIndex !== null);
		this.outputIndex = h.outputIndex;
	}
	async waitForSuccess(closeTxid: string, wait: Wait): Promise<void> {
		if (!this.succeeds) return;
		assert(this.outputIndex !== undefined);
		await wait(
			'Core accepted the preimage child before advancing to the timeout',
			async () => {
				const [spent] = await bitcoin<{ spendingtxid?: string }[]>(
					'gettxspendingprevout',
					[[{ txid: closeTxid, vout: this.outputIndex }]]
				);
				if (!spent.spendingtxid) return false;
				const child = await bitcoin<{
					vin: { txid: string; vout: number; txinwitness: string[] }[];
				}>('getrawtransaction', [spent.spendingtxid, true]);
				const input = child.vin.find(
					(v) => v.txid === closeTxid && v.vout === this.outputIndex
				);
				assert(input);
				this.verifyChild(
					{ witness: input.txinwitness.map((w) => Buffer.from(w, 'hex')) },
					0
				);
				console.log(
					JSON.stringify({
						confirmedCommitment: closeTxid,
						successChildInMempool: spent.spendingtxid
					})
				);
				return true;
			},
			120000
		);
	}
	verifyChild(input: { witness: Buffer[] }, lockTime: number) {
		if (this.succeeds)
			assert(
				input.witness.some(
					(w) =>
						w.length === 32 &&
						createHash('sha256').update(w).digest('hex') === this.hash
				)
			);
		else assert.equal(lockTime, this.expiry);
	}
}
