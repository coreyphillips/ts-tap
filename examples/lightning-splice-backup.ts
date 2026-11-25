// Exercise the shipped offline restore on one disposable regtest wallet after
// a confirmed opening. Its device files and on-chain asset wallet survive.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac, hkdfSync, pbkdf2Sync } from 'node:crypto';
import {
	createReadStream,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	lstatSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { BeignetNode } from 'beignet/node';
import type { lightning } from 'ts-tap';
import {
	assetLightningBackup,
	restoreAssetLightningBackup,
	type AssetLightningBackup
} from '@ts-tap/beignet/lightning';
import type { Role } from './lightning-dual-funding-regtest';

type SnapshotStage = 'before-splices' | 'after-signed-splice';
/** Advance the regtest watcher while both owners are waiting and no later spend can consume payout output zero. */
export async function advanceEmptyPayoutBlock(
	rpc: typeof import('./helpers').bitcoin,
	closeTxid: string,
	payoutTxid?: string
): Promise<{ hash: string; height: number } | undefined> {
	const tip = await rpc<{
		chain: string;
		blocks: number;
		bestblockhash: string;
	}>('getblockchaininfo');
	assert.equal(tip.chain, 'regtest');
	const close = await rpc<{ txid: string; confirmations: number }>(
		'getrawtransaction',
		[closeTxid, true]
	);
	assert.equal(close.txid, closeTxid);
	assert(close.confirmations > 0, 'The selected close must be confirmed');
	if (payoutTxid && (await rpc('gettxout', [payoutTxid, 0, true]))) return;
	const address = await rpc<string>('getnewaddress');
	const { hash } = await rpc<{ hash: string }>('generateblock', [address, []]);
	const block = await rpc<{
		hash: string;
		previousblockhash: string;
		height: number;
		tx: { vin: { coinbase?: string }[] }[];
	}>('getblock', [hash, 2]);
	assert.equal(block.hash, hash);
	assert.equal(block.previousblockhash, tip.bestblockhash);
	assert.equal(block.height, tip.blocks + 1);
	assert.equal(block.tx.length, 1);
	assert.equal(block.tx[0].vin.length, 1);
	assert(
		block.tx[0].vin[0].coinbase,
		'The empty block must contain only the coinbase'
	);
	return { hash, height: block.height };
}

interface FrameHeader {
	sequence: number;
	previousHash: string;
	hash: string;
	sha256: string;
}
interface NativeRestoreResult {
	channelId: string;
	openingRestored: boolean;
	frameSequence?: number;
	snapshotSequence: number;
	currentSequence: number;
}
function readFrameHeader(file: string): FrameHeader {
	const bytes = readFileSync(file);
	assert(bytes.length > 80);
	assert.equal(bytes.subarray(0, 8).toString('ascii'), 'BGNACRF1');
	const sequence = Number(bytes.readBigUInt64BE(8));
	assert(Number.isSafeInteger(sequence) && sequence > 0);
	return {
		sequence,
		previousHash: bytes.subarray(16, 48).toString('hex'),
		hash: bytes.subarray(48, 80).toString('hex'),
		sha256: createHash('sha256').update(bytes).digest('hex')
	};
}

interface Frame {
	channelId: string;
	stage: SnapshotStage;
	databaseFile: string;
	frameFile: string;
	hostFile: string;
	header: FrameHeader;
	previousSequence?: number;
	deviceFiles: ReturnType<typeof originalDeviceFiles>;
}

function originalDeviceFiles(
	walletPath: string
): { dev: bigint; ino: bigint }[] {
	return [walletPath, walletPath + '.opening-signer'].map((file) => {
		const info = lstatSync(file, { bigint: true });
		assert(info.isFile() && info.ino !== 0n);
		return { dev: info.dev, ino: info.ino };
	});
}

export async function captureNativeFrame(
	dir: string,
	role: Role,
	stage: SnapshotStage,
	channelId: string,
	node: BeignetNode,
	store: lightning.LightningStore,
	previous?: Frame
): Promise<Frame> {
	const databaseFile = join(dir, role + '-' + stage + '.db');
	const frameFile = join(dir, role + '-' + stage + '.frame');
	const hostFile = join(dir, role + '-' + stage + '.json');
	const deviceFiles = originalDeviceFiles(join(dir, role, 'regtest.db'));
	const backup = assetLightningBackup(store);
	assert(
		backup.rows.some(
			(r) => r.key === 'tap/recovery/v1/dual-opening/' + channelId
		)
	);
	writeFileSync(hostFile, JSON.stringify(backup), { mode: 0o600, flag: 'wx' });
	const enrolled = node as BeignetNode & {
		backupAssetChannelFrame?(id: string, file: string): Promise<void>;
	};
	assert(
		typeof enrolled.backupAssetChannelFrame === 'function',
		'The enrolled engine must support local asset channel recovery frames'
	);
	await enrolled.backupAssetChannelFrame(channelId, frameFile);
	const header = readFrameHeader(frameFile);
	if (stage === 'after-signed-splice') {
		assert(previous);
		assert.equal(previous.channelId, channelId);
		assert.equal(previous.stage, 'before-splices');
		assert.deepEqual(previous.deviceFiles, deviceFiles);
		assert.equal(header.sequence, previous.header.sequence + 1);
		assert.equal(header.previousHash, previous.header.hash);
	} else {
		assert.equal(header.sequence, 1);
		assert.equal(header.previousHash, Buffer.alloc(32).toString('hex'));
	}
	console.log(
		JSON.stringify({
			owner: role,
			capturedFrame: stage,
			frameSequence: header.sequence,
			frameHash: header.hash,
			previousFrameHash: header.previousHash
		})
	);
	await node.backup(databaseFile);
	return {
		channelId,
		stage,
		databaseFile,
		frameFile,
		hostFile,
		header,
		deviceFiles,
		previousSequence: previous?.header.sequence
	};
}

function removeChannelRows(walletPath: string, channelId: string): void {
	const db = new DatabaseSync(walletPath);
	try {
		db.exec('BEGIN IMMEDIATE');
		for (const table of [
			'final_opening_candidates',
			'channel_key_indices',
			'final_lifecycle_log'
		]) {
			const deleted = db
				.prepare('DELETE FROM ' + table + ' WHERE channel_id = ?')
				.run(channelId);
			assert(
				deleted.changes > 0,
				'Expected the original channel record in ' + table
			);
		}
		db.exec('COMMIT');
	} finally {
		db.close();
	}
}

async function authenticateDatabase(
	file: string,
	words: string
): Promise<string> {
	const seed = pbkdf2Sync(
		words.normalize('NFKD'),
		'mnemonic',
		2048,
		64,
		'sha512'
	);
	const key = Buffer.from(
		hkdfSync('sha256', seed, '', 'beignet-db-backup-mac-v1', 32)
	);
	seed.fill(0);
	const mac = createHmac('sha256', key);
	key.fill(0);
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) {
		hash.update(chunk);
		mac.update(chunk);
	}
	assert(
		readFileSync(file + '.hmac', 'utf8').trim() ===
			'beignet-db-mac-v1:' + mac.digest('hex'),
		'SQLite snapshot failed independent HMAC authentication'
	);
	return hash.digest('hex');
}

export async function restoreNativeFrame(
	dir: string,
	role: Role,
	frame: Frame,
	words: string
): Promise<AssetLightningBackup> {
	const dataDir = join(dir, role);
	const walletPath = join(dataDir, 'regtest.db');
	assert.deepEqual(originalDeviceFiles(walletPath), frame.deviceFiles);
	const databaseSha256 = await authenticateDatabase(frame.databaseFile, words);
	const header = readFrameHeader(frame.frameFile);
	assert.deepEqual(header, frame.header);

	// The CLI reads enrollment from its own private config and the seed from
	// its process environment. Start it after the original node releases its lock.
	const cliHome = mkdtempSync(join(dir, role + '-restore-config-'));
	const configDir = join(cliHome, '.beignet');
	mkdirSync(configDir, { mode: 0o700 });
	writeFileSync(
		join(configDir, 'config.json'),
		JSON.stringify({
			finalTaprootWallet: true,
			assetSpliceRecovery: true
		}),
		{ flag: 'wx', mode: 0o600 }
	);
	const pkgPath = require.resolve('beignet/package.json');
	const cli = join(
		dirname(pkgPath),
		(JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin: { beignet: string } })
			.bin.beignet
	);
	const restore = async (file: string): Promise<NativeRestoreResult> => {
		removeChannelRows(walletPath, frame.channelId);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[cli, 'restore', 'asset-channel', frame.channelId, file],
			{
				env: {
					...process.env,
					HOME: cliHome,
					BEIGNET_NETWORK: 'regtest',
					BEIGNET_DATA_DIR: dataDir,
					BEIGNET_MNEMONIC: words
				},
				encoding: 'utf8',
				timeout: 120000
			}
		);
		const reply = JSON.parse(stdout);
		assert.equal(reply.ok, true);
		assert.equal(reply.result.channelId, frame.channelId);
		assert.equal(reply.result.openingRestored, true);
		assert.deepEqual(originalDeviceFiles(walletPath), frame.deviceFiles);
		return reply.result;
	};
	const database = await restore(frame.databaseFile);
	const recovery = await restore(frame.frameFile);
	assert.equal(database.frameSequence, undefined);
	assert.equal(recovery.frameSequence, header.sequence);
	const { snapshotSequence, currentSequence } = recovery;
	assert.equal(snapshotSequence, database.snapshotSequence);
	assert.equal(currentSequence, database.currentSequence);
	assert(Number.isSafeInteger(currentSequence) && currentSequence > 0);
	assert(
		Number.isSafeInteger(snapshotSequence) &&
			snapshotSequence <= currentSequence
	);
	if (frame.stage === 'before-splices') assert.equal(snapshotSequence, 0);
	else assert(snapshotSequence > 0);

	const backup: AssetLightningBackup = JSON.parse(
		readFileSync(frame.hostFile, 'utf8')
	);
	console.log(
		JSON.stringify({
			owner: role,
			restoredFrame: frame.stage,
			databaseSha256,
			frameSha256: header.sha256,
			frameSequence: header.sequence,
			frameHash: header.hash,
			previousFrameHash: header.previousHash,
			previousFrameSequence: frame.previousSequence,
			originalInodePreserved: true,
			originalSignerInodePreserved: true,
			snapshotSequence,
			currentSequence,
			hostRows: backup.rows.length
		})
	);
	return backup;
}

/** Write the recovery frame into a separate durable Lightning namespace. */
export function restoreNativeHost(
	store: lightning.LightningStore,
	backup: AssetLightningBackup
): void {
	assert.equal(restoreAssetLightningBackup(store, backup), backup.rows.length);
	assert.deepEqual(assetLightningBackup(store), backup);
}
