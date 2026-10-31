import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { keys } from 'ts-tap';
import {
	BeignetLightningStore,
	type BeignetLightningMetadataStore
} from '../src/lightning-store';
import { hash, publicKey } from './native-channel-fixture';

/** Deterministic Bitcoin collateral and durable fee reservations for node tests. */
export function feeFixture(
	seed: number,
	storage: BeignetLightningMetadataStore
) {
	const store = new BeignetLightningStore(storage);
	const prefix = `fixture-bitcoin/${seed}/`;
	const secret = hash(`fixture-fees:${seed}`),
		pubkey = publicKey(secret);
	const script = bitcoin.payments.p2wpkh({ pubkey }).output!;
	const scriptCode = bitcoin.payments.p2pkh({ pubkey }).output!;
	type Lease = { owner: string; spent: boolean };
	const coins = Array.from({ length: 32 }, (_value, index) => {
		const tx = new bitcoin.Transaction();
		tx.addInput(hash(`fixture-fee-parent:${seed}`), index);
		tx.addOutput(script, 5000);
		return tx;
	});
	const retain = (tx: bitcoin.Transaction): void =>
		store.transaction((db) => db.put(prefix + 'tx/' + tx.getId(), tx.toHex()));
	const sign = (
		tx: bitcoin.Transaction,
		index: number,
		value: bigint
	): Buffer[] => [
		bitcoin.script.signature.encode(
			Buffer.from(
				keys.ecc.sign(
					tx.hashForWitnessV0(
						index,
						scriptCode,
						Number(value),
						bitcoin.Transaction.SIGHASH_ALL
					),
					secret
				)
			),
			bitcoin.Transaction.SIGHASH_ALL
		),
		pubkey
	];
	const input = (
		tx: bitcoin.Transaction,
		sequence = 0xfffffffd
	): native.channel.ISpliceWalletInput => ({
		prevTx: tx.toBuffer(),
		prevOutputIndex: 0,
		value: BigInt(tx.outs[0].value),
		sequence,
		confirmed: true,
		signWitness: sign
	});
	const leaseKey = (index: number): string => prefix + 'lease/' + index;
	const readLease = (index: number): Lease | undefined =>
		store.transaction((db) => {
			const raw = db.get(leaseKey(index));
			return raw ? (JSON.parse(raw) as Lease) : undefined;
		});
	const broadcast = async (raw: string): Promise<string> => {
		const tx = bitcoin.Transaction.fromHex(raw);
		retain(tx);
		store.transaction((db) => {
			for (const spend of tx.ins) {
				const index = coins.findIndex(
					(coin) => coin.getHash().equals(spend.hash) && spend.index === 0
				);
				if (index < 0) continue;
				const rawLease = db.get(leaseKey(index));
				const lease = rawLease ? (JSON.parse(rawLease) as Lease) : undefined;
				db.put(
					leaseKey(index),
					JSON.stringify({ owner: lease?.owner ?? tx.getId(), spent: true })
				);
			}
		});
		return tx.getId();
	};
	const fundingProvider = {
		supportsFixedOutputFees: (): boolean => true,
		buildFundingTransaction: async (
			address: string,
			amount: bigint
		): Promise<{ txHex: string; txid: Buffer; outputIndex: number }> => {
			const number = store.transaction((db) => {
				const next = Number(db.get(prefix + 'funding-count') ?? '0');
				db.put(prefix + 'funding-count', String(next + 1));
				return next;
			});
			const previous = new bitcoin.Transaction();
			previous.addInput(hash(`fixture-funding:${seed}`), number);
			previous.addOutput(script, Number(amount + 1000n));
			retain(previous);
			const tx = new bitcoin.Transaction();
			tx.addInput(previous.getHash(), 0, 0xfffffffd);
			tx.addOutput(
				bitcoin.address.toOutputScript(address, bitcoin.networks.regtest),
				Number(amount)
			);
			tx.setWitness(0, sign(tx, 0, amount + 1000n));
			retain(tx);
			return { txHex: tx.toHex(), txid: tx.getHash(), outputIndex: 0 };
		},
		broadcastTransaction: broadcast,
		selectFeeBumpInputs: async (
			target: bigint,
			rate: number,
			opts?: native.node.IFeeBumpSelectionOpts & {
				fixedOutputs?: boolean;
				feeActionId?: string;
				maxFeeSatoshis?: bigint;
			}
		) => {
			if (opts?.maxFeeSatoshis !== undefined && opts.maxFeeSatoshis < 5000n)
				throw new Error('Fixture fee coin exceeds the requested action cap');
			if (target + BigInt(Math.ceil((rate * 400) / 1000)) > 5000n)
				throw new Error('Fixture no-change fee cap exceeded');
			const selected = store.transaction((db) => {
				const owner =
					opts?.feeActionId ??
					`selection:${db.get(prefix + 'selection-count') ?? '0'}`;
				const reuse = coins.findIndex((_coin, index) => {
					const raw = db.get(leaseKey(index));
					return raw && (JSON.parse(raw) as Lease).owner === owner;
				});
				if (reuse >= 0) return reuse;
				const index = coins.findIndex(
					(coin, i) =>
						!db.get(leaseKey(i)) && !opts?.excludeTxids?.includes(coin.getId())
				);
				if (index < 0) throw new Error('Fixture fee collateral exhausted');
				db.put(leaseKey(index), JSON.stringify({ owner, spent: false }));
				db.put(
					prefix + 'selection-count',
					String(Number(db.get(prefix + 'selection-count') ?? '0') + 1)
				);
				return index;
			});
			retain(coins[selected]);
			return {
				inputs: [input(coins[selected])],
				changeScript: script,
				maxFeeSatoshis: 5000n
			};
		},
		restoreFeeBumpInputs: async (
			descriptors: readonly {
				prevTx: Buffer;
				prevOutputIndex: number;
				sequence: number;
			}[]
		) =>
			descriptors.map((entry) => {
				const index = coins.findIndex(
					(coin) =>
						coin.toBuffer().equals(entry.prevTx) && entry.prevOutputIndex === 0
				);
				if (index < 0 || !readLease(index))
					throw new Error('Unknown fixture fee reservation');
				return input(coins[index], entry.sequence);
			}),
		pledgeTransactionInputs: async (raw: string): Promise<void> => {
			const tx = bitcoin.Transaction.fromHex(raw);
			store.transaction((db) => {
				for (const spend of tx.ins) {
					const index = coins.findIndex(
						(coin) => coin.getHash().equals(spend.hash) && spend.index === 0
					);
					if (index >= 0 && !db.get(leaseKey(index)))
						db.put(
							leaseKey(index),
							JSON.stringify({ owner: tx.getId(), spent: false })
						);
				}
			});
		},
		releaseInputPledges: async (
			points: readonly { txid: string; vout: number }[]
		): Promise<void> => {
			store.transaction((db) => {
				for (const point of points) {
					const index = coins.findIndex(
						(coin) => coin.getId() === point.txid && point.vout === 0
					);
					if (
						index >= 0 &&
						!(JSON.parse(db.get(leaseKey(index)) ?? '{"spent":false}') as Lease)
							.spent
					)
						db.remove(leaseKey(index));
				}
			});
		}
	} satisfies native.node.IFundingProvider & {
		supportsFixedOutputFees(): boolean;
	};
	return {
		fundingProvider,
		broadcast,
		getTransaction: async (id: string): Promise<Buffer> => {
			const raw = store.transaction((db) => db.get(prefix + 'tx/' + id));
			if (!raw) throw new Error('Unknown fixture transaction');
			return Buffer.from(raw, 'hex');
		}
	};
}
