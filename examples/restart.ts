import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';
import { address, asset, store } from 'ts-tap';
import { EAddressType } from 'beignet';
import { connectAdapter, makeWallet } from './helpers';
import { openSqliteBackend } from './sqlite';

const MARKER = 'BROADCAST ';

/** Wallet B's durable stores, in one SQLite file. */
export const openDurable = (
	file: string
): store.KeyValueStores & { close(): void } => {
	const backend = openSqliteBackend(file);
	let open = true;
	const close = (): void => {
		if (open) backend.close();
		open = false;
	};
	return { ...store.keyValueStores(backend), close };
};

/**
 * Runs this file in a new process, which broadcasts a mint or a send from
 * wallet B's stores and exits before it confirms. Resolves with what it
 * broadcast.
 */
export const broadcastInChild = async (
	step: 'mint' | 'send',
	file: string,
	mnemonic: string,
	to?: string
): Promise<{ id: string; anchorTxid: string }> => {
	const { stdout: out } = await promisify(execFile)(
		process.execPath,
		[
			'--require',
			path.join(__dirname, '..', 'scripts', 'register-ts.cjs'),
			__filename,
			step,
			file,
			to ?? ''
		],
		{
			// The seed goes by environment, not argv, which other users can list.
			env: {
				...process.env,
				TS_REGISTER_PROJECT: path.join(__dirname, 'tsconfig.json'),
				TAP_EXAMPLE_MNEMONIC: mnemonic
			},
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024
		}
	);
	const line = out.split('\n').find((l) => l.startsWith(MARKER));
	if (!line) throw new Error(`the ${step} process broadcast nothing`);
	return JSON.parse(line.slice(MARKER.length));
};

const child = async (
	step: string,
	file: string,
	mnemonic: string,
	to: string
): Promise<never> => {
	const wallet = await makeWallet(
		'example-B',
		mnemonic,
		false,
		EAddressType.p2sh
	);
	const durable = openDurable(file);
	const b = connectAdapter(wallet, durable.stores, durable.keyIndexes);
	let result: { id: string; anchorTxid: string };
	if (step === 'mint') {
		await b.minter.queue({
			name: 'Restart asset',
			type: asset.AssetType.Normal,
			amount: 10n
		});
		const { batchId } = await b.minter.finalize({ feeRate: 1 });
		const batch = (await b.minter.listBatches()).find((x) => x.id === batchId);
		result = { id: batchId, anchorTxid: batch!.anchorTxid! };
	} else {
		const parcel = await b.freighter.send({
			addresses: [address.decodeAddress(to)],
			feeRate: 1
		});
		const sent = (await b.freighter.listTransfers()).find(
			(t) => t.id === parcel.id
		);
		result = { id: parcel.id, anchorTxid: sent!.anchorTxid! };
	}
	console.log(`${MARKER}${JSON.stringify(result)}`);
	// Exit at once, as a crash would: no close, no wallet shutdown.
	process.exit(0);
};

if (require.main === module) {
	const [step, file, to] = process.argv.slice(2);
	child(step, file, process.env.TAP_EXAMPLE_MNEMONIC ?? '', to).catch(
		(error) => {
			console.error(error);
			process.exit(1);
		}
	);
}
