import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { lightning } from 'ts-tap';
import {
	prepareNativeAssetChildRemedy,
	normalizeNativeAssetChildPayload
} from './lightning-recovery';
import {
	AssetTowerSponsor,
	type NativeAssetTowerChildAncestry
} from './lightning-tower-sponsor';

interface Backup {
	key: string;
	peer: string;
	blob: string;
}
interface ChildRecord {
	version: 1;
	backup: string;
	peer: string;
	parent: string;
	child: string;
	authorityId: string;
	sweep: ReturnType<typeof native.watchtower.buildAuxiliaryChildRemedy>;
	confirmation?: { height: number; blockHash: string };
}
interface ChildChain {
	getTransaction(txid: string): Promise<Buffer | undefined>;
	isUnspent(txid: string, index: number): Promise<boolean>;
	broadcast(transaction: Buffer): Promise<unknown>;
}

/** Breach-bound ancestry and exact child remedies survive while the wallet is offline. */
export class AssetTowerChildren {
	constructor(
		private readonly options: {
			store: lightning.LightningStore;
			prefix: string;
			chain: ChildChain;
			sponsor: AssetTowerSponsor;
			closed(): boolean;
			backups(parentHash: Buffer): readonly Backup[];
			maxClientBytes: number;
		}
	) {}
	private read(key: string, raw: string): ChildRecord {
		const record = JSON.parse(raw) as ChildRecord;
		if (
			!record ||
			record.version !== 1 ||
			!/^(02|03)[0-9a-f]{64}$/.test(record.peer) ||
			!/^[0-9a-f]{64}$/.test(record.authorityId) ||
			typeof record.backup !== 'string' ||
			typeof record.sweep?.auxiliaryData !== 'string' ||
			typeof record.sweep?.transaction !== 'string' ||
			(record.confirmation !== undefined &&
				(!Number.isSafeInteger(record.confirmation.height) ||
					record.confirmation.height < 0 ||
					!/^[0-9a-f]{64}$/i.test(record.confirmation.blockHash)))
		)
			throw new Error('Corrupt tower child ancestry');
		const parent = bitcoin.Transaction.fromHex(record.parent),
			child = bitcoin.Transaction.fromHex(record.child);
		if (
			key !==
				`${this.options.prefix}${record.peer}/${
					record.authorityId
				}/${child.getId()}` ||
			!child.ins.some((input) => input.hash.equals(parent.getHash()))
		)
			throw new Error('Tower child ancestry identity changed');
		return record;
	}
	async replay(): Promise<string[]> {
		const records = this.options.store.transaction((tx) =>
			tx.keys(this.options.prefix).map((key) => this.read(key, tx.get(key)!))
		);
		const sent: string[] = [];
		for (const record of records) {
			if (this.options.closed()) break;
			sent.push(
				...(await this.observe(bitcoin.Transaction.fromHex(record.child)))
			);
		}
		return sent;
	}
	async observe(
		child: bitcoin.Transaction,
		confirmation?: NativeAssetTowerChildAncestry['confirmation']
	): Promise<string[]> {
		if (
			this.options.closed() ||
			child.weight() > 4_000_000 ||
			child.outs.length !== 1
		)
			return [];
		const sent: string[] = [],
			seen = new Set<string>();
		for (const source of child.ins) {
			const parentId = Buffer.from(source.hash).reverse().toString('hex');
			if (seen.has(parentId)) continue;
			seen.add(parentId);
			const sourceIndexes = new Set(
				child.ins
					.filter((input) => input.hash.equals(source.hash))
					.map((input) => input.index)
			);
			const backups = this.options.backups(source.hash);
			if (!backups.length) continue;
			const raw = await this.options.chain.getTransaction(parentId);
			if (this.options.closed()) return sent;
			if (!raw) throw new Error('Revoked child commitment is unavailable');
			const parent = bitcoin.Transaction.fromBuffer(raw);
			if (parent.getId() !== parentId)
				throw new Error('Revoked child commitment lookup changed its identity');
			for (const backup of backups) {
				let value: native.watchtower.IAuxiliaryJusticePackage;
				try {
					value = native.watchtower.decryptAuxiliaryJusticePackage(
						Buffer.from(backup.blob, 'hex'),
						parent
					);
				} catch {
					continue;
				}
				const authorities =
					value.childCustody?.filter((authority) =>
						sourceIndexes.has(authority.sourceOutputIndex)
					) ?? [];
				if (!authorities.length) continue;
				const previous: bitcoin.Transaction['outs'] = [];
				const cache = new Map<string, Promise<bitcoin.Transaction>>([
					[parentId, Promise.resolve(parent)]
				]);
				for (let offset = 0; offset < child.ins.length; offset += 16) {
					if (this.options.closed()) return sent;
					previous.push(
						...(await Promise.all(
							child.ins.slice(offset, offset + 16).map(async (input) => {
								const id = Buffer.from(input.hash).reverse().toString('hex');
								let pending = cache.get(id);
								if (!pending) {
									pending = this.options.chain
										.getTransaction(id)
										.then((bytes) => {
											if (!bytes)
												throw new Error(
													'Revoked child fee prevout is unavailable'
												);
											const transaction = bitcoin.Transaction.fromBuffer(bytes);
											if (transaction.getId() !== id)
												throw new Error(
													'Revoked child prevout lookup changed its identity'
												);
											return transaction;
										});
									cache.set(id, pending);
								}
								const output = (await pending).outs[input.index];
								if (!output)
									throw new Error(
										'Revoked child prevout lookup changed its identity'
									);
								return output;
							})
						))
					);
				}
				if (this.options.closed()) return sent;
				const scripts = previous.map((output) => output.script),
					values = previous.map((output) => output.value);
				for (const authority of authorities) {
					if (
						!native.watchtower.matchAuxiliaryJusticeChild(
							parent,
							authority,
							child,
							scripts,
							values
						)
					)
						continue;
					await this.options.sponsor.observeChildParent(child, {
						commitmentTransaction: parent,
						authority,
						prevoutScripts: scripts,
						prevoutValues: values,
						confirmation
					});
					// An authenticated template alone does not establish that external fee inputs were accepted.
					if (
						!(await this.options.chain.isUnspent(child.getId(), 0)) ||
						this.options.closed()
					)
						continue;
					let sweep = native.watchtower.buildAuxiliaryChildRemedy(
						parent,
						authority,
						child,
						scripts,
						prepareNativeAssetChildRemedy,
						values
					);
					const record: ChildRecord = {
						version: 1,
						backup: backup.key,
						peer: backup.peer,
						parent: parent.toHex(),
						child: child.toHex(),
						authorityId: authority.id,
						sweep
					};
					const confirmed = !!confirmation && (await confirmation.isCurrent());
					if (confirmation && confirmed)
						record.confirmation = {
							height: confirmation.height,
							blockHash: confirmation.blockHash
						};
					if (this.options.closed()) return sent;
					const key = `${this.options.prefix}${backup.peer}/${
						authority.id
					}/${child.getId()}`;
					this.options.store.transaction((tx) => {
						const old = tx.get(key);
						if (old) {
							const retained = this.read(key, old);
							const normalize = (candidate: typeof sweep): string =>
								JSON.stringify({
									...candidate,
									auxiliaryData: normalizeNativeAssetChildPayload(
										Buffer.from(candidate.auxiliaryData, 'hex'),
										child.getId()
									).toString('hex')
								});
							if (
								retained.backup !== record.backup ||
								bitcoin.Transaction.fromHex(retained.parent).getId() !==
									parent.getId() ||
								normalize(retained.sweep) !== normalize(sweep)
							)
								throw new Error('Retained tower child remedy changed');
							sweep = retained.sweep;
							record.sweep = sweep;
							// The txid commits the allocation, but not the owner's or fee
							// witnesses. Keep the latest fully authenticated witness evidence.
							if (!record.confirmation)
								record.confirmation = retained.confirmation;
						}
						const familyPrefix = `${this.options.prefix}${backup.peer}/${authority.id}/`;
						if (confirmed)
							for (const sibling of tx.keys(familyPrefix)) {
								if (sibling === key) continue;
								const prior = this.read(sibling, tx.get(sibling)!);
								if (!prior.confirmation) continue;
								delete prior.confirmation;
								tx.put(sibling, JSON.stringify(prior));
							}
						const encoded = JSON.stringify(record);
						const rows = tx
							.keys(this.options.prefix + backup.peer + '/')
							.filter((row) => row !== key)
							.sort(
								(a, b) =>
									Number(!!this.read(a, tx.get(a)!).confirmation) -
									Number(!!this.read(b, tx.get(b)!).confirmation)
							);
						const size = Buffer.byteLength(encoded);
						if (size > this.options.maxClientBytes)
							throw new Error('Tower child ancestry capacity exhausted');
						// These rows are replay hints, reproducible from the retained
						// encrypted backup and authenticated chain. Fee exposure lives in
						// the sponsor's independent durable family ledger.
						const family = rows.filter((row) => row.startsWith(familyPrefix));
						while (family.length >= 64) tx.remove(family.shift()!);
						let bytes = rows.reduce(
							(total, row) => total + Buffer.byteLength(tx.get(row) ?? ''),
							size
						);
						const remaining = rows.filter((row) => tx.get(row) !== undefined);
						while (
							remaining.length >= 10000 ||
							bytes > this.options.maxClientBytes
						) {
							const remove = remaining.shift()!;
							bytes -= Buffer.byteLength(tx.get(remove)!);
							tx.remove(remove);
						}
						tx.put(key, encoded);
					});
					const funded = await this.options.sponsor.prepare(
						child,
						sweep,
						() => this.options.chain.isUnspent(child.getId(), 0),
						{
							commitmentTransaction: parent,
							authority,
							prevoutScripts: scripts,
							prevoutValues: values,
							confirmation
						}
					);
					if (
						!funded ||
						this.options.closed() ||
						!(await this.options.chain.isUnspent(child.getId(), 0)) ||
						this.options.closed()
					)
						continue;
					await this.options.chain.broadcast(funded);
					sent.push(bitcoin.Transaction.fromBuffer(funded).getId());
				}
			}
		}
		return sent;
	}
}
