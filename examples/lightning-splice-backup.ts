// Exercise the shipped offline restore on one disposable regtest wallet after
// a confirmed opening. Its device files and on-chain asset wallet survive.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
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
interface Frame {
	channelId: string;
	stage: SnapshotStage;
	engineFile: string;
	hostFile: string;
}

export async function captureNativeFrame(
	dir: string,
	role: Role,
	stage: SnapshotStage,
	channelId: string,
	node: BeignetNode,
	store: lightning.LightningStore
): Promise<Frame> {
	const engineFile = join(dir, role + '-' + stage + '.db');
	const hostFile = join(dir, role + '-' + stage + '.json');
	const backup = assetLightningBackup(store);
	assert(
		backup.rows.some(
			(r) => r.key === 'tap/recovery/v1/dual-opening/' + channelId
		)
	);
	writeFileSync(hostFile, JSON.stringify(backup), { mode: 0o600, flag: 'wx' });
	await node.backup(engineFile);
	assert.match(
		readFileSync(engineFile + '.hmac', 'utf8').trim(),
		/^beignet-db-mac-v1:[a-f0-9]{64}$/
	);
	return { channelId, stage, engineFile, hostFile };
}

export async function restoreNativeFrame(
	dir: string,
	role: Role,
	frame: Frame,
	words: string
): Promise<AssetLightningBackup> {
	const dataDir = join(dir, role);
	const walletPath = join(dataDir, 'regtest.db');
	const inode = statSync(walletPath).ino;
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
				.run(frame.channelId);
			assert(
				deleted.changes > 0,
				'Expected the original channel record in ' + table
			);
		}
		db.exec('COMMIT');
	} finally {
		db.close();
	}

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
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[cli, 'restore', 'asset-channel', frame.channelId, frame.engineFile],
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
	const { snapshotSequence, currentSequence } = reply.result;
	assert(Number.isSafeInteger(currentSequence) && currentSequence > 0);
	assert(
		Number.isSafeInteger(snapshotSequence) &&
			snapshotSequence <= currentSequence
	);
	if (frame.stage === 'before-splices') assert.equal(snapshotSequence, 0);
	else assert(snapshotSequence > 0);
	assert.equal(statSync(walletPath).ino, inode);

	const backup: AssetLightningBackup = JSON.parse(
		readFileSync(frame.hostFile, 'utf8')
	);
	console.log(
		JSON.stringify({
			owner: role,
			restoredFrame: frame.stage,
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
