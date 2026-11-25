import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	symlinkSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import type { BeignetNode } from 'beignet/node';

interface NativePeerEngine {
	node: typeof BeignetNode;
	client: { getConnectedPeer(network: string): { host?: string } | undefined };
}

/** Each peer owns its engine's network-scoped Electrum sockets and subscriptions. */
export function stageNativePeerEngine(dir: string): NativePeerEngine {
	const primary = require.resolve('beignet/node');
	const source = dirname(require.resolve('beignet/package.json'));
	const fromEngine = createRequire(primary);
	const network = dirname(
		fromEngine.resolve('rn-electrum-client/package.json')
	);
	const modules = join(dir, 'native-peer', 'node_modules');
	mkdirSync(modules, { recursive: true });
	cpSync(source, join(modules, 'beignet'), { recursive: true });
	cpSync(network, join(modules, 'rn-electrum-client'), { recursive: true });
	// Reuse the signed installation's resolved dependencies. The two copied
	// packages must resolve from the private directory on every wallet restart.
	for (const search of fromEngine.resolve.paths('rn-electrum-client') ?? []) {
		if (basename(search) !== 'node_modules' || !existsSync(search)) continue;
		for (const name of readdirSync(search)) {
			const destination = join(modules, name);
			if (name.startsWith('.') || existsSync(destination)) continue;
			const installed = join(search, name);
			if (existsSync(installed))
				symlinkSync(realpathSync(installed), destination, 'dir');
		}
	}
	const entry = join(modules, 'beignet', relative(source, primary));
	const fromPeer = createRequire(entry);
	const first = fromEngine.resolve('rn-electrum-client/helpers');
	const second = fromPeer.resolve('rn-electrum-client/helpers');
	if (realpathSync(first) === realpathSync(second))
		throw Error('Peer wallets must have independent Electrum clients');
	return {
		node: (fromPeer(entry) as typeof import('beignet/node')).BeignetNode,
		client: fromPeer(second) as NativePeerEngine['client']
	};
}
