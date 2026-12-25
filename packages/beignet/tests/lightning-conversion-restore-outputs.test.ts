import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import {
	lightning,
	proof,
	tapfreighter,
	tapgarden,
	type TapError
} from 'ts-tap';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import {
	assetLightningBackup,
	restoreAssetLightningBackup,
	type AssetLightningBackup
} from '../src/lightning-backup';
import type * as owned from '../src/lightning-conversion-owned';
import { MAX_CONVERSION_PROOFS } from '../src/lightning-conversion-propose';
import * as dualBackup from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { hex, unbytes, unpack } from '../src/lightning-dual-funding-data';
import type { AssetLightningWallet } from '../src/lightning-service';
import {
	issuanceOf,
	nextAttempt,
	partOf,
	revocable,
	rowsOf,
	seedParents,
	storeOf,
	taker,
	without,
	world,
	type Era,
	type Rows
} from './lightning-conversion-era-world';
import { OUTPUT_PREFIX, ownedRowsOf } from './lightning-conversion-owned-row';
import {
	confirm,
	retract,
	staged,
	type Staged
} from './lightning-conversion-staging';
import type { ConvertedParent, World } from './lightning-conversion-world';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeNode,
	fakeWallet,
	withAssetEngine
} from './lightning-fakes';

// The proofs verify taproot outputs: this bitcoinjs-lib needs its curve
// when the file runs alone.
initEccLib(ecc);

/*
 * A restored primary brings home the outputs a conversion gave it (#2151
 * T7b, contract v1.2 section 7). Every row runs over REAL conversions in
 * which this side is the giver and confirms:
 * - to bitcoin, T5b4c's second conversions (a converted era converting
 *   back, both role worlds, at a seed of 0 and of 4) and a channel opened
 *   with an asset converting to bitcoin (T4a2's world);
 * - to an asset, T5b4b's era world 2 (the taker the acceptor, the giver
 *   with change), at a seed of 0 and of 4, staged as `world()` stages it.
 * Each restore is the giver's own `assetLightningBackup` taken after the
 * release (the attempt signed), restored into a fresh store with
 * `assetConversion`, under a host attached to a wallet over a REAL copy of
 * the giver's asset store: before the conversion's reservation (the
 * staging's `'verified'` step), after it (once signed), intact after the
 * confirm, and intact after the original retract quarantined the confirm's
 * records; or an empty one. The import is compared with the original
 * device's own confirm, from its intact copy. The chain is the world's
 * shared chain; only `spender`, which no fake chain answers, and the depth
 * and status cases are the case's own answers, each named.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const INVALID = 'ERR_BEIGNET_LN_INVALID';
/** The texts these cases pin, each the host's own. */
const T = {
	reader: 'Invalid conversion output row',
	invalidRow: `${INVALID} the backup holds an invalid conversion output row`,
	noChannel: `${INVALID} the backup holds a conversion output of no channel`,
	carry: `${INVALID} the backup holds a row that a backup may not carry`,
	notBackup: `${INVALID} this is not a backup of asset channels`,
	evidence: 'Incomplete dual funding recovery evidence',
	missing: 'Missing original asset channel record',
	candidate: `${R} Restored conversion output differs from its candidate`,
	store: `${R} Restored conversion output differs from the asset store`,
	unreadable: `${R} Unreadable restored conversion import`,
	quarantine: `${R} Asset conversion funding receipt quarantine failed`,
	row: `${R} Invalid conversion output row`,
	storage: `${R} Wallet needs atomic conversion receipt storage`
};
const IMPORT_PREFIX = 'tap/channel/v1/conversion-import/';
const RESTORED = 'tap/channel/v1/restored';
const ERA_PREFIX = 'tap/recovery/v1/conversion-locator/';
const OPENING_PREFIX = 'tap/recovery/v1/dual-opening/';
const NS = 'dual-conversion/v1/';
/** The depth the import reads: the larger of the binding's 3 and six. */
const DEPTH = 6;

/** The code and text thrown, or 'answered'. */
const spoken = (error: unknown): string =>
	`${(error as TapError).code ? (error as TapError).code + ' ' : ''}${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
const outcome = (run: () => unknown): string => {
	try {
		run();
		return 'answered';
	} catch (error) {
		return spoken(error);
	}
};
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
const key = tapgarden.transitionAssetKey;
const sortedJson = <V extends object>(list: readonly V[]): V[] =>
	(JSON.parse(JSON.stringify(list)) as V[]).sort((a, b) =>
		key(a as never) < key(b as never) ? -1 : 1
	);

/**
 * This file's take of the shared attempt list, bounded as the restore
 * file's is: the era worlds' and T4a2's bytes. The second conversions take
 * the top of the second conversions' own range, 0xdf down, bounded too:
 * each is a second attempt in its own era's stores, above every first
 * conversion's byte. The second conversions' file takes 0xc0 to 0xde in
 * one process, so 0xdc to 0xde are taken by both files there: each in its
 * own era's stores, its candidate its own era's funding, the two sharing
 * only the giver coin a byte gives (`200_000 + 7a`), which the fake chain
 * never tracks. A case that reads that coin's spender from the chain must
 * first move this range.
 */
const OWN = 8;
let taken = 0;
const take = (): void => {
	if (taken++ >= OWN) throw Error('no restore-outputs attempt byte left');
};
let seconds = 0;
const nextSecond = (): number => {
	if (seconds >= 8) throw Error('no restore-outputs second byte left');
	return 0xdf - seconds++;
};
/** Each staging once a process, shared by the cases that read it. */
const cache = new Map<string, Promise<unknown>>();
const once = <V>(name: string, make: () => Promise<V>): Promise<V> => {
	if (!cache.has(name)) cache.set(name, make());
	return cache.get(name) as Promise<V>;
};

/** A real copy of an asset store: every record and proof file as stored. */
type Stores = tapfreighter.FreighterStores;
interface MemoryInnards {
	assets: {
		assets: { rows: Map<string, unknown> };
		groups: Map<string, string>;
	};
	proofs: { files: Map<string, Buffer> };
}
const copyStores = (from: Stores): Stores => {
	const to = tapfreighter.memoryFreighterStores();
	const src = from as unknown as MemoryInnards;
	const dst = to as unknown as MemoryInnards;
	for (const [k, v] of src.assets.assets.rows)
		dst.assets.assets.rows.set(k, JSON.parse(JSON.stringify(v)));
	for (const [k, v] of src.assets.groups) dst.assets.groups.set(k, v);
	for (const [k, v] of src.proofs.files)
		dst.proofs.files.set(k, Buffer.from(v));
	return to;
};
/** The asset records of `stores`, and each one's file, by its key. */
const contents = async (
	stores: Stores
): Promise<{ records: tapgarden.OwnedAssetRecord[]; files: Rows }> => {
	const records = sortedJson(await stores.assets.listAssets());
	const files: Rows = {};
	for (const r of records) {
		const f = await stores.proofs.getProofFile(
			r.assetId,
			r.scriptKey,
			r.anchorOutPoint
		);
		if (f) files[key(r)] = hex(f);
	}
	return { records, files };
};

/** A to-bitcoin world's parent over a converted era, as the second conversions' file builds it. */
const convertedOf = (era: Era): ConvertedParent & { env: Staged['env'] } => {
	const parents = seedParents(era);
	const p = parents[0];
	const value = BigInt(p.tx.outs[p.index].value);
	const opener = BigInt(era.x.w.terms.firstCommitment.balanceMsat.opener);
	return {
		devices: [
			{ store: era.seats[0].store, wallet: era.seats[0].p.s.wallet },
			{ store: era.seats[1].store, wallet: era.seats[1].p.s.wallet }
		],
		channelId: era.seats[0].channelId,
		assetId: issuanceOf(era),
		stateNumber: String(era.N),
		parent: {
			tx: proof.decodeTx(p.tx.toBuffer()),
			index: p.index,
			value,
			keys: {
				opener: Buffer.from(p.funding.localFundingPubkey!, 'hex'),
				acceptor: Buffer.from(p.funding.remoteFundingPubkey!, 'hex')
			},
			root: Buffer.from(p.fundingRoot)
		},
		holders: [
			[parents[0].local, parents[0].remote],
			[parents[1].local, parents[1].remote]
		],
		keyIndex: [
			parents[0].funding.localFundingKeyIndex!,
			parents[1].funding.localFundingKeyIndex!
		],
		balanceMsat: {
			opener: String(opener),
			acceptor: String(value * 1000n - opener)
		},
		env: era.x.env
	};
};

/** The asset store states of section 7, each a real copy of the giver's. */
type StoreState = 'before' | 'after' | 'intact' | 'retracted';
/** A conversion this side gave and confirmed, with what its restores take. */
interface Staging {
	name: string;
	/** The owned output the conversion gave: to bitcoin the withdrawal, to an asset the change. */
	kind: 'withdrawal' | 'change';
	x: Staged;
	/** A second conversion's era, whose first conversion's candidate the import may also read. */
	era?: Era;
	/** The giver's Lightning rows at the backup, and at the `'prepared'` step. */
	rows: Rows;
	prepared: Rows;
	/** The giver's own backup after the release, and after its confirm. */
	backup: AssetLightningBackup;
	confirmedBackup: AssetLightningBackup;
	copies: Record<StoreState, Stores>;
	/** The giver's ring seed. */
	seed: Buffer<ArrayBuffer>;
}
const seedOfRing = (keys: unknown): Buffer<ArrayBuffer> =>
	Buffer.from((keys as { seed: Buffer }).seed);

/**
 * `run` staged with the copies section 7 names: the giver's asset store at
 * `'verified'` (before the reservation), once signed (after it, and the
 * backup), after its confirm (intact) and after the original retract
 * quarantined that confirm (retracted).
 */
const stage = async (
	name: string,
	kind: Staging['kind'],
	run: (
		at: (step: 'verified' | 'prepared', w: World) => void
	) => Promise<Staged>,
	era?: Era
): Promise<Staging> => {
	let before: Stores | undefined;
	let prepared: Rows | undefined;
	const x = await run((step, w) => {
		if (step === 'verified') before = copyStores(w.giver.wallet.stores);
		else prepared = rowsOf(w.giver.store);
	});
	const g = x.giver;
	const after = copyStores(g.s.wallet.stores);
	const rows = rowsOf(g.s.store);
	const backup = assetLightningBackup(g.s.store);
	await confirm(x, g);
	const intact = copyStores(g.s.wallet.stores);
	const confirmedBackup = assetLightningBackup(g.s.store);
	await retract(x, g);
	const retracted = copyStores(g.s.wallet.stores);
	return {
		name,
		kind,
		x,
		...(era && { era }),
		rows,
		prepared: prepared!,
		backup,
		confirmedBackup,
		copies: { before: before!, after, intact, retracted },
		seed: seedOfRing(g.s.ring)
	};
};
const takerRole = (era: Era): 'opener' | 'acceptor' =>
	taker(era).me === 0 ? 'opener' : 'acceptor';
/** A converted era's conversion back to bitcoin at its seed, its giver the era's giver. */
const toBitcoinOf = (w: 1 | 2, N: '0' | '4'): Promise<Staging> =>
	once(`second ${w} ${N}`, async () => {
		take();
		const era = await world(w, N);
		return stage(
			`to bitcoin from world ${w} at a seed of ${N}`,
			'withdrawal',
			(at) =>
				staged({
					toAsset: false,
					takerRole: takerRole(era),
					attempt: nextSecond(),
					converted: convertedOf(era),
					at
				}),
			era
		);
	});
/** A channel opened with an asset converting to bitcoin: T4a2's world. */
const opening = (): Promise<Staging> =>
	once('opening', () => {
		take();
		const attempt = nextAttempt();
		return stage('to bitcoin from an asset opening', 'withdrawal', (at) =>
			staged({ toAsset: false, attempt, at })
		);
	});
/** Era world 2 to an asset: the taker the acceptor, the giver with change. */
const toAssetOf = (N: '0' | '4'): Promise<Staging> =>
	once(`change ${N}`, () => {
		take();
		const attempt = nextAttempt();
		return stage(`to an asset at a seed of ${N}`, 'change', (at) =>
			staged({
				toAsset: true,
				change: true,
				takerRole: 'acceptor',
				attempt,
				parentState: N,
				at
			})
		);
	});
const SECONDS = [
	[1, '0'],
	[1, '4'],
	[2, '0'],
	[2, '4']
] as const;
// Stagings one after another, never at once: each mines on a shared chain.
const each = async (): Promise<Staging[]> => {
	const out: Staging[] = [];
	for (const [w, N] of SECONDS) out.push(await toBitcoinOf(w, N));
	out.push(await opening(), await toAssetOf('0'), await toAssetOf('4'));
	return out;
};

/** The candidates whose inputs the spender answers: the staging's, and a second conversion's era's first. */
const candidatesOf = (s: Staging): proof.MsgTx[] => [
	s.x.tx,
	...(s.era ? [s.era.x.tx] : [])
];
const txidOf = (tx: proof.MsgTx): string =>
	hex(Buffer.from(proof.txid(tx)).reverse());
/** Another transaction than the candidate: its spender in a case's chain answers. */
const conflictOf = (tx: proof.MsgTx, n: number): proof.MsgTx => ({
	...tx,
	lockTime: 500_000_000 + n
});
/** The owned row of the staging in a restored store, rewritten by `change`: a planted row, named where used. */
const plant = (
	r: Restored,
	s: Staging,
	change: (v: owned.ConversionOutputRow) => owned.ConversionOutputRow
): void => {
	const row = ownRow(s);
	r.store.transaction((tx) =>
		tx.put(row.key, JSON.stringify(change(parsed(row))))
	);
};
/** The reads of a restored host's chain since `from`, by name. */
const readsOf = (r: Restored, from = 0): string[] =>
	r.answers.reads.slice(from).map((x) => x.name);
const parentOf = (s: Staging): string => {
	const record = JSON.parse(s.rows[NS + 'attempt/' + hex(s.x.w.attempt)]) as {
		parent: { txid: string; outputIndex: number };
	};
	return record.parent.txid + ':' + record.parent.outputIndex;
};
/** Mines until each of the staging's candidates is `depth` deep on its shared chain. */
const bury = async (s: Staging, depth = DEPTH): Promise<void> => {
	for (const tx of candidatesOf(s)) {
		const height = await s.x.env.chain.txBlockHeight(proof.txid(tx));
		const tip = await s.x.env.chain.currentHeight();
		if (tip - height + 1 < depth) s.x.env.chain.mine(height + depth - 1 - tip);
	}
};
/** The staging's owned rows as its backup carries them. */
const outputRows = (
	backup: AssetLightningBackup
): { key: string; value: string }[] =>
	backup.rows.filter((r) => r.key.startsWith(OUTPUT_PREFIX));
/** The owned row of the staging's own conversion. */
const ownRow = (s: Staging): { key: string; value: string } =>
	outputRows(s.backup).find((r) => r.key.endsWith('/' + s.x.digest))!;
const parsed = (row: { value: string }): owned.ConversionOutputRow =>
	JSON.parse(row.value) as owned.ConversionOutputRow;

/** What the chain answers a restored host, beside the shared chain's own. */
interface Answers {
	/** The tip, when set; the shared chain's otherwise. */
	tip?: number;
	/** The candidate's status, when set. */
	status?: 'confirmed' | 'unconfirmed' | 'absent';
	/** A spender for an outpoint `txid:vout`, `'throw'` for a read that fails. */
	spends: Map<string, { transaction: proof.MsgTx; height: number } | 'throw'>;
	/** Every chain read by name, and whether the wallet lock was held. */
	reads: { name: string; locked: boolean }[];
	/** Called at each chain read, after it is counted. */
	onRead?: (name: string) => void;
	/** What the block of each wait is changed to, when set. */
	block?: (b: proof.AnchorBlock) => proof.AnchorBlock;
}
/** A host over a restored store, attached to a wallet over an asset store. */
interface Restored {
	name: string;
	host: DualConversionHost;
	store: lightning.LightningStore;
	stores: Stores;
	wallet: AssetLightningWallet;
	errors: unknown[];
	/** The watched wallet calls, in order: store writes, protections, reservations and releases. */
	calls: string[];
	transitions: tapgarden.AssetTransition[];
	suspended: tapgarden.OwnedAssetRecord[][];
	answers: Answers;
}
/**
 * A fresh store restored from `backup` (the staging's own by default) with
 * `assetConversion`, its host attached to a wallet over `stores`, the
 * giver's ring seed (or `seed`), its verifier and its shared chain, its own
 * lock, every chain read and wallet call watched.
 */
const restoredOf = async (
	s: Staging,
	stores: Stores,
	o: {
		backup?: AssetLightningBackup;
		seed?: Buffer<ArrayBuffer>;
		name?: string;
		network?: string;
		attach?: boolean;
	} = {}
): Promise<Restored> => {
	const store = lightningStore(fakeBackend());
	restoreAssetLightningBackup(store, o.backup ?? s.backup, {
		assetConversion: true,
		now: () => 1_000n
	});
	const env = s.x.env;
	const base = s.x.giver.s.wallet.chain;
	const answers: Answers = { spends: new Map(), reads: [] };
	let held = 0;
	const read = (name: string): void => {
		answers.reads.push({ name, locked: held > 0 });
		answers.onRead?.(name);
	};
	const candidates = candidatesOf(s);
	const calls: string[] = [];
	const transitions: tapgarden.AssetTransition[] = [];
	const suspended: tapgarden.OwnedAssetRecord[][] = [];
	const chain: Record<string, unknown> = {
		waitForConfirmation: async (
			t: proof.MsgTx,
			depth: number
		): Promise<proof.AnchorBlock> => {
			read('wait');
			const b = await env.chain.waitForConfirmation(t, depth);
			return answers.block ? answers.block(b) : b;
		},
		verifyHeader: async (
			header: proof.BlockHeader,
			height: number
		): Promise<void> => {
			read('header');
			return env.chain.verifyHeader(header, height);
		},
		currentHeight: async (): Promise<number> => {
			read('tip');
			return answers.tip ?? env.chain.currentHeight();
		},
		isAnchorUnspent: async (
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean> => {
			read('unspent');
			return base.isAnchorUnspent(op, script);
		},
		txBlockHeight: async (txid: Buffer): Promise<number> => {
			read('height');
			return env.chain.txBlockHeight(txid);
		}
	};
	chain.transactionStatus = async (
		txid: Buffer
	): Promise<'confirmed' | 'unconfirmed' | 'absent'> => {
		read('status');
		if (answers.status) return answers.status;
		try {
			await env.chain.txBlockHeight(txid);
			return 'confirmed';
		} catch {
			return 'unconfirmed';
		}
	};
	chain.spender = async (op: {
		hash: Buffer;
		index: number;
	}): Promise<{ transaction: proof.MsgTx; height: number } | undefined> => {
		read('spender');
		const at = hex(Buffer.from(op.hash).reverse()) + ':' + op.index;
		const set = answers.spends.get(at);
		if (set === 'throw') throw Error('the spender read failed');
		if (set) return set;
		for (const tx of candidates)
			if (
				tx.txIn.some(
					(i) => i.prevOut.hash.equals(op.hash) && i.prevOut.index === op.index
				)
			)
				try {
					return {
						transaction: tx,
						height: await env.chain.txBlockHeight(proof.txid(tx))
					};
				} catch {
					return undefined;
				}
		return undefined;
	};
	const lock = tapgarden.storesLock(stores);
	// Each write is named with the anchors it writes at, in order.
	const commit = stores.commitAssetTransition!.bind(stores);
	stores.commitAssetTransition = async (
		t: tapgarden.AssetTransition
	): Promise<boolean> => {
		transitions.push(JSON.parse(JSON.stringify(t)));
		const done = await commit(t);
		calls.push(
			'commitAssetTransition ' +
				t.outputs.map((x) => x.record.anchorOutPoint).join(' ')
		);
		return done;
	};
	const suspend = stores.suspendAssetOutputs!.bind(stores);
	stores.suspendAssetOutputs = async (
		records: readonly tapgarden.OwnedAssetRecord[]
	): Promise<boolean> => {
		suspended.push(JSON.parse(JSON.stringify(records)));
		const done = await suspend(records);
		calls.push(
			'suspendAssetOutputs ' + records.map((r) => r.anchorOutPoint).join(' ')
		);
		return done;
	};
	const put = stores.assets.putAsset.bind(stores.assets);
	stores.assets.putAsset = async (
		a: tapgarden.OwnedAssetRecord
	): Promise<void> => {
		await put(a);
		calls.push('putAsset ' + a.anchorOutPoint);
	};
	const putFile = stores.proofs.putProofFile.bind(stores.proofs);
	stores.proofs.putProofFile = async (
		assetId: string,
		scriptKey: string,
		file: Buffer,
		anchorOutPoint: string
	): Promise<void> => {
		await putFile(assetId, scriptKey, file, anchorOutPoint);
		calls.push('putProofFile ' + anchorOutPoint);
	};
	const reserve = stores.assets.reserveAssets!.bind(stores.assets);
	stores.assets.reserveAssets = async (
		...args: Parameters<typeof reserve>
	): Promise<boolean> => {
		calls.push('reserveAssets ' + args[0]);
		return reserve(...args);
	};
	const release = stores.assets.releaseAssets!.bind(stores.assets);
	stores.assets.releaseAssets = async (tag: string): Promise<void> => {
		calls.push('releaseAssets ' + tag);
		await release(tag);
	};
	const freighter = s.x.giver.s.wallet.freighter;
	const wallet = {
		network: o.network ?? 'regtest',
		keys: new TestKeys(o.seed ?? s.seed),
		anchor: {
			protectAnchor: async (at: string): Promise<void> => {
				calls.push('protectAnchor ' + at);
			},
			releaseFunding: async (tag: string): Promise<void> => {
				calls.push('releaseFunding ' + tag);
			}
		},
		chain,
		stores,
		freighter: {
			verifierContext: (): unknown => freighter.verifierContext()
		},
		lock: async <V>(scope: string, fn: () => Promise<V>): Promise<V> =>
			lock(scope, async () => {
				held++;
				try {
					return await fn();
				} finally {
					held--;
				}
			})
	} as unknown as AssetLightningWallet;
	const errors: unknown[] = [];
	const host = new DualConversionHost(
		store,
		{ feerateMarginPerKw: 250 },
		(error) => errors.push(error)
	);
	if (o.attach !== false) await host.attach(wallet);
	return {
		name: o.name ?? s.name + ' restored',
		host,
		store,
		stores,
		wallet,
		errors,
		calls,
		transitions,
		suspended,
		answers
	};
};
/** A copy of one of the staging's asset stores, or a fresh empty one. */
const storesOf = (s: Staging, state: StoreState | 'empty'): Stores =>
	state === 'empty'
		? tapfreighter.memoryFreighterStores()
		: copyStores(s.copies[state]);
/** The pass at `r`, raced against twenty seconds: a pass that waits fails here. */
const pass = async (r: Restored): Promise<void> => {
	let late = false;
	await Promise.race([
		r.host.importPass(),
		sleep(20_000).then(() => {
			late = true;
		})
	]);
	expect(late, r.name + ': the pass did not resolve').to.equal(false);
};
/** Every row of a store, by key. */
const allRows = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(
			tx.keys('').map((k): [string, string] => [k, tx.get(k)!])
		)
	);
/** The import rows of a restored store, parsed, by key. */
const importsOf = (r: Restored): Record<string, Record<string, unknown>> =>
	Object.fromEntries(
		Object.entries(allRows(r.store))
			.filter(([k]) => k.startsWith(IMPORT_PREFIX))
			.map(([k, v]) => [k, JSON.parse(v) as Record<string, unknown>])
	);
const importKey = (s: Staging): string =>
	IMPORT_PREFIX + s.x.w.giver.ctx.channelId + '/' + s.x.digest;
/** What the errors said, as code and text. */
const said = (r: Restored, from = 0): string[] =>
	r.errors.slice(from).map(spoken);

/**
 * The owned records at the staging's candidate and their files, the
 * records at the parent and at the giver's input anchors, in `stores`.
 */
const outcomeOf = async (
	s: Staging,
	stores: Stores
): Promise<{
	owned: tapgarden.OwnedAssetRecord[];
	files: Rows;
	joint: tapgarden.OwnedAssetRecord[];
	inputs: tapgarden.OwnedAssetRecord[];
}> => {
	const { records, files } = await contents(stores);
	const row = parsed(ownRow(s));
	const anchors = new Set(row.inputs.map((i) => i.anchorOutPoint));
	const own = records.filter(
		(r) => r.anchorOutPoint.startsWith(s.x.txid + ':') && !r.watchOnly
	);
	return {
		owned: own,
		files: Object.fromEntries(own.map((r) => [key(r), files[key(r)]])),
		joint: records.filter((r) => r.anchorOutPoint === parentOf(s)),
		inputs: records.filter((r) => anchors.has(r.anchorOutPoint))
	};
};

/**
 * Section 7's comparison: the outputs, their files and key descriptors are
 * the original device's confirm's owned records; to bitcoin the joint
 * records' state is confirm's; to an asset the inputs are quarantined where
 * confirm marks them spent, and confirm's watch-only funding records are
 * not written.
 */
const comparesWithConfirm = async (
	s: Staging,
	r: Restored,
	state: StoreState | 'empty'
): Promise<void> => {
	const confirmed = await outcomeOf(s, s.copies.intact);
	const restored = await outcomeOf(s, r.stores);
	const name = `${r.name} (${state})`;
	expect(confirmed.owned.length, name + ' confirm imported').to.be.above(0);
	expect(restored.owned, name).to.deep.equal(confirmed.owned);
	expect(restored.files, name).to.deep.equal(confirmed.files);
	if (s.kind === 'withdrawal') {
		if (state !== 'empty')
			expect(restored.joint, name).to.deep.equal(confirmed.joint);
		else expect(restored.joint, name).to.deep.equal([]);
	} else {
		const watchOnly = (await contents(r.stores)).records.filter(
			(x) => x.anchorOutPoint.startsWith(s.x.txid + ':') && x.watchOnly
		);
		expect(watchOnly, name + ' no funding record').to.deep.equal([]);
		const spent = confirmed.inputs.filter((x) => x.spent).map(key);
		expect(spent.length, name + ' confirm spent').to.be.above(0);
		if (state === 'empty') expect(restored.inputs, name).to.deep.equal([]);
		else
			expect(
				restored.inputs.filter((x) => x.spentExternally && !x.spent).map(key),
				name + ' inputs quarantined'
			).to.deep.equal(spent);
	}
};

describe('a restored primary brings home the outputs a conversion gave it (#2151 T7b)', function () {
	this.timeout(900000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	describe('RO1: the projection', () => {
		it("one row per giver conversion, both kinds, each the parts' own, after the era rows in key order; none at a taker; none before the final digest; the builder is confirm's entries; world 2's change row holds no funding file", async () => {
			for (const s of await each()) {
				const own = ownRow(s);
				expect(own, s.name).not.to.equal(undefined);
				expect(parsed(own).kind, s.name).to.equal(s.kind);
				// Every owned row of the giver's records, each as its parts give it.
				expect(outputRows(s.backup), s.name).to.deep.equal(ownedRowsOf(s.rows));
				// After the era rows, in key order, and the backup taken after the
				// confirm the same.
				const keys = s.backup.rows.map((r) => r.key);
				const first = keys.findIndex((k) => k.startsWith(OUTPUT_PREFIX));
				expect(
					keys.slice(first).every((k) => k.startsWith(OUTPUT_PREFIX)),
					s.name
				).to.equal(true);
				expect(keys.slice(first), s.name).to.deep.equal(
					[...keys.slice(first)].sort()
				);
				expect(s.backup.version, s.name).to.equal(2);
				expect(s.confirmedBackup, s.name).to.deep.equal(s.backup);
				// None at the taker.
				expect(
					outputRows(assetLightningBackup(s.x.taker.s.store)),
					s.name + ' taker'
				).to.deep.equal([]);
				// None before the final digest: at `'prepared'` the conversion has
				// no row (a second conversion's era keeps its first's).
				expect(
					outputRows(assetLightningBackup(storeOf(s.prepared))).filter((r) =>
						r.value.includes('"attempt":"' + hex(s.x.w.attempt) + '"')
					),
					s.name + ' prepared'
				).to.deep.equal([]);
				// The builder's entries are confirm's owned records, field by field.
				const row = parsed(own);
				const confirmed = await outcomeOf(s, s.copies.intact);
				expect(row.expected, s.name).to.deep.equal(
					confirmed.owned.map((r) => ({
						outputIndex: Number(r.anchorOutPoint.split(':')[1]),
						assetId: r.assetId,
						amount: r.amount,
						script: r.scriptKey,
						internal: r.anchorKeyDescriptor!.pubKey,
						...(r.groupKey && { group: r.groupKey })
					}))
				);
				expect([row.script, row.anchor], s.name).to.deep.equal([
					confirmed.owned[0].scriptKeyDescriptor,
					confirmed.owned[0].anchorKeyDescriptor
				]);
				// Each file at the owned output, anchored in the candidate.
				for (const f of row.files) {
					const tip = proof.fileLastProof(
						proof.decodeFile(Buffer.from(f, 'hex'))
					);
					expect(tip.inclusionProof.outputIndex, s.name).to.equal(
						row.expected[0].outputIndex
					);
				}
				if (s.kind === 'change') {
					// World 2's bundle holds the funding output's files too, which the
					// row leaves out.
					const final = JSON.parse(
						s.rows[partOf(hex(s.x.w.attempt), 'final')]
					) as { proofs: string; fundingIndex: number };
					const bundle = unpack<{ files: string[] }>(unbytes(final.proofs));
					const at = bundle.files.map(
						(f) =>
							proof.fileLastProof(proof.decodeFile(unbytes(f))).inclusionProof
								.outputIndex
					);
					expect(at, s.name).to.include(final.fundingIndex);
					expect(row.expected[0].outputIndex, s.name).not.to.equal(
						final.fundingIndex
					);
					expect(row.files.length, s.name).to.equal(
						at.filter((i) => i === row.expected[0].outputIndex).length
					);
					expect(row.inputs.length, s.name).to.be.above(0);
				} else expect(row.inputs, s.name).to.deep.equal([]);
			}
		});

		it('a world 1 era has no change row and a world 2 era its change row beside the withdrawal; a store whose only conversion it gave to bitcoin now backs up as version 2, its opening row then its withdrawal row, and its taker as version 1, byte for byte', async () => {
			for (const [w, N] of SECONDS) {
				const s = await toBitcoinOf(w, N);
				const kinds = outputRows(s.backup).map((r) => parsed(r).kind);
				expect(kinds, s.name).to.deep.equal(
					w === 1
						? ['withdrawal']
						: ownedRowsOf(s.rows).map((r) => parsed(r).kind)
				);
				if (w === 2)
					expect(kinds.sort(), s.name).to.deep.equal(['change', 'withdrawal']);
			}
			const b = await opening();
			const openingRows = b.backup.rows.filter((r) =>
				r.key.startsWith(OPENING_PREFIX)
			);
			expect(openingRows.length).to.equal(1);
			expect(
				b.backup.rows.filter(
					(r) =>
						r.key.startsWith(OPENING_PREFIX) ||
						r.key.startsWith(ERA_PREFIX) ||
						r.key.startsWith(OUTPUT_PREFIX)
				)
			).to.deep.equal([...openingRows, ownRow(b)]);
			expect(b.backup.version).to.equal(2);
			// Without its owned row, the same store is version 1 as before.
			const bare = storeOf(
				without(
					b.rows,
					...Object.keys(b.rows).filter((k) => k.startsWith(NS + 'attempt/'))
				)
			);
			expect(assetLightningBackup(bare)).to.deep.equal({
				version: 1,
				rows: b.backup.rows.filter((r) => !r.key.startsWith(OUTPUT_PREFIX))
			});
			const t = assetLightningBackup(b.x.taker.s.store);
			expect(t.version).to.equal(1);
			expect(t.rows.every((r) => !r.key.startsWith(OUTPUT_PREFIX))).to.equal(
				true
			);
		});

		it("S6's refusals: a giver's part that does not read refuses the backup with the evidence text, to bitcoin each of its seven and to an asset each of its five (the plan, the pair and the terms first through the era row's texts); a to-asset giver's record with no change and an unreadable exits, and a to-bitcoin taker's with unreadable parts, back up with no refusal; a to-asset taker's refuses through its era row, unchanged", async () => {
			const backupOf = (rows: Rows): string =>
				outcome(() => assetLightningBackup(storeOf(rows)));
			const s = await toBitcoinOf(1, '0');
			const a = hex(s.x.w.attempt);
			for (const part of [
				'local',
				'terms',
				'paired',
				'binding',
				'final',
				'parent',
				'exits'
			])
				expect(backupOf(without(s.rows, partOf(a, part))), part).to.equal(
					T.evidence
				);
			// The terms by their digest, a pair of two and final's authorizations.
			const terms = JSON.parse(s.rows[partOf(a, 'terms')]) as Record<
				string,
				unknown
			>;
			expect(
				backupOf({
					...s.rows,
					[partOf(a, 'terms')]: JSON.stringify({ ...terms, lockDepth: 9 })
				}),
				'terms digest'
			).to.equal(T.evidence);
			const final = JSON.parse(s.rows[partOf(a, 'final')]) as Record<
				string,
				unknown
			>;
			expect(
				backupOf({
					...s.rows,
					[partOf(a, 'final')]: JSON.stringify({
						...final,
						authorizations: [(final.authorizations as string[])[0]]
					})
				}),
				'authorizations'
			).to.equal(T.evidence);
			// A to-asset giver's: the binding is this projection's alone; the
			// plan, the terms, the pair and final are read first by the era row.
			const c = await toAssetOf('0');
			const ca = hex(c.x.w.attempt);
			expect(
				Object.fromEntries(
					['local', 'terms', 'paired', 'binding', 'final'].map((part) => [
						part,
						backupOf(without(c.rows, partOf(ca, part)))
					])
				)
			).to.deep.equal({
				local: T.missing,
				terms: T.missing,
				paired: T.missing,
				binding: T.evidence,
				final: T.evidence
			});
			// World 1's first conversion: a giver to an asset with no change, its
			// exits unreadable, backs up as before, with no row of it.
			const first = s.era!.x;
			const fa = hex(first.w.attempt);
			const noExits = without(s.rows, partOf(fa, 'exits'));
			expect(outputRows(assetLightningBackup(storeOf(noExits)))).to.deep.equal(
				outputRows(s.backup)
			);
			// A to-bitcoin taker's record whose parts do not read.
			const t = rowsOf(s.x.taker.s.store);
			for (const part of ['local', 'paired', 'final', 'parent', 'exits'])
				expect(backupOf(without(t, partOf(a, part))), 'taker ' + part).to.equal(
					'answered'
				);
			// A to-asset taker's record refuses through its era row.
			expect(
				backupOf(without(rowsOf(c.x.taker.s.store), partOf(ca, 'paired')))
			).to.equal(T.missing);
		});

		it('the size bounds: the projected rows are under the bound, a value past it is refused before its parse, and files of more than the engine bound are refused within it', async () => {
			const s = await toBitcoinOf(1, '0');
			const row = ownRow(s);
			const BOUND = 2 * MAX_CONVERSION_PROOFS + 65_536;
			for (const st of await each())
				for (const r of outputRows(st.backup))
					expect(r.value.length, st.name).to.be.below(BOUND);
			expect(
				outcome(() =>
					dualBackup.readConversionOutputRow(row.key, ' '.repeat(BOUND + 1))
				)
			).to.equal(T.reader);
			expect(
				outcome(() =>
					dualBackup.readConversionOutputRow(
						row.key,
						row.value + ' '.repeat(BOUND + 1 - row.value.length)
					)
				)
			).to.equal(T.reader);
			expect(
				outcome(() =>
					dualBackup.readConversionOutputRow(
						row.key,
						row.value + ' '.repeat(BOUND - row.value.length)
					)
				)
			).to.equal('answered');
			// One file of just over the engine's 4 MiB: a large earlier proof
			// before the real last one, the value still under its bound.
			const v = parsed(row);
			const file = proof.decodeFile(Buffer.from(v.files[0], 'hex'));
			const length = proof.encodeFile(file).length;
			const padded = (pad: number): Buffer =>
				proof.encodeFile(
					proof.newFileRaw(0, [
						Buffer.alloc(pad),
						...file.proofs.map((p) => p.proofBytes)
					])
				);
			const big = padded(MAX_CONVERSION_PROOFS - length + 64);
			const fits = padded(MAX_CONVERSION_PROOFS - length - 64);
			expect(big.length).to.be.above(MAX_CONVERSION_PROOFS);
			expect(fits.length).to.be.at.most(MAX_CONVERSION_PROOFS);
			const withFile = (f: Buffer): string =>
				JSON.stringify({ ...v, files: [hex(f)] });
			expect(withFile(big).length).to.be.below(BOUND);
			expect(
				outcome(() =>
					dualBackup.readConversionOutputRow(row.key, withFile(big))
				)
			).to.equal(T.reader);
			expect(
				outcome(() =>
					dualBackup.readConversionOutputRow(row.key, withFile(fits))
				)
			).to.equal('answered');
		});
	});

	describe('RO2: the restore', () => {
		it("the strict reader refuses each rule, M4's, M5's and S5's included, and the restore says its own text; the reader gives each projected row back", async () => {
			const w = await toBitcoinOf(1, '0');
			const c = await toAssetOf('0');
			for (const st of [w, c])
				for (const r of outputRows(st.backup))
					expect(
						dualBackup.readConversionOutputRow(r.key, r.value),
						st.name
					).to.deep.equal(JSON.parse(r.value));
			expect(dualBackup.conversionOutputPrefix).to.equal(OUTPUT_PREFIX);
			const refusals = (
				st: Staging,
				cases: [string, (v: Record<string, unknown>) => unknown, string?][]
			): Record<string, string> => {
				const row = ownRow(st);
				return Object.fromEntries(
					cases.map(([name, change, k]) => {
						const value = change(
							JSON.parse(row.value) as Record<string, unknown>
						);
						return [
							name,
							outcome(() =>
								dualBackup.readConversionOutputRow(
									k ?? row.key,
									typeof value === 'string' ? value : JSON.stringify(value)
								)
							)
						];
					})
				);
			};
			const wv = parsed(ownRow(w));
			const cv = parsed(ownRow(c));
			const candidate = proof.decodeTx(Buffer.from(cv.candidate, 'hex'));
			const otherInput = (tx: proof.MsgTx): string =>
				hex(Buffer.from(tx.txIn[0].prevOut.hash).reverse()) +
				':' +
				((tx.txIn[0].prevOut.index + 1) % 10);
			const fundingFile = ((): string => {
				const final = JSON.parse(
					c.rows[partOf(hex(c.x.w.attempt), 'final')]
				) as { proofs: string; fundingIndex: number };
				const f = unpack<{ files: string[] }>(unbytes(final.proofs)).files.find(
					(x) =>
						proof.fileLastProof(proof.decodeFile(unbytes(x))).inclusionProof
							.outputIndex === final.fundingIndex
				)!;
				return hex(unbytes(f));
			})();
			const otherCandidateFile = parsed(
				outputRows((await toBitcoinOf(1, '4')).backup)[0]
			).files[0];
			const withdrawal = refusals(w, [
				['not JSON', (): string => '{'],
				['an array', (): string => '[]'],
				['a field more', (v): unknown => ({ ...v, more: 1 })],
				['a field less', ({ files: _f, ...v }): unknown => v],
				['version 2', (v): unknown => ({ ...v, version: 2 })],
				['another kind', (v): unknown => ({ ...v, kind: 'joint' })],
				[
					'another channel',
					(v): unknown => ({ ...v, channelId: 'ab'.repeat(32) })
				],
				[
					'another digest',
					(v): unknown => ({ ...v, finalDigest: 'ab'.repeat(32) })
				],
				[
					'a key of no channel',
					(v): unknown => v,
					OUTPUT_PREFIX + 'x/' + wv.finalDigest
				],
				[
					'a key of another prefix',
					(v): unknown => v,
					ERA_PREFIX + wv.channelId + '/' + wv.finalDigest
				],
				['an odd attempt', (v): unknown => ({ ...v, attempt: 'a'.repeat(63) })],
				[
					'an odd candidate',
					(v): unknown => ({ ...v, candidate: wv.candidate + 'a' })
				],
				['no transaction', (v): unknown => ({ ...v, candidate: '00' })],
				['a depth of 0', (v): unknown => ({ ...v, minimumDepth: 0 })],
				['a depth of 1.5', (v): unknown => ({ ...v, minimumDepth: 1.5 })],
				['a depth as text', (v): unknown => ({ ...v, minimumDepth: '3' })],
				[
					'a parent the candidate does not spend (M5)',
					(v): unknown => ({
						...v,
						parent: { txid: 'ab'.repeat(32), outputIndex: 0 }
					})
				],
				[
					'a parent of another output (M5)',
					(v): unknown => ({
						...v,
						parent: { ...wv.parent, outputIndex: wv.parent.outputIndex + 1 }
					})
				],
				[
					'a parent with a field more',
					(v): unknown => ({ ...v, parent: { ...wv.parent, more: 1 } })
				],
				[
					'a withdrawal with an input (M5)',
					(v): unknown => ({
						...v,
						inputs: [
							{
								anchorOutPoint: wv.parent.txid + ':' + wv.parent.outputIndex,
								assetId: wv.expected[0].assetId,
								scriptKey: wv.expected[0].script
							}
						]
					})
				],
				[
					'a script of another family (M4)',
					(v): unknown => ({ ...v, script: { ...wv.script, family: 211 } })
				],
				[
					'a script index of 2^31 (M4)',
					(v): unknown => ({
						...v,
						script: { ...wv.script, index: 0x80000000 }
					})
				],
				[
					'a script with a field more (M4)',
					(v): unknown => ({ ...v, script: { ...wv.script, more: 1 } })
				],
				[
					'a script of no compressed point (M4)',
					(v): unknown => ({
						...v,
						script: { ...wv.script, pubKey: '04' + wv.script.pubKey.slice(2) }
					})
				],
				[
					'an anchor of another family (M4)',
					(v): unknown => ({ ...v, anchor: { ...wv.anchor, family: 211 } })
				],
				[
					'entries at another script key (M4)',
					(v): unknown => ({ ...v, script: { ...wv.anchor } })
				],
				[
					'entries at another internal key (M4)',
					(v): unknown => ({ ...v, anchor: { ...wv.script } })
				],
				[
					'an entry naming another script (M4)',
					(v): unknown => ({
						...v,
						expected: [{ ...wv.expected[0], script: wv.expected[0].internal }]
					})
				],
				[
					'an entry naming another internal key (M4)',
					(v): unknown => ({
						...v,
						expected: [{ ...wv.expected[0], internal: wv.expected[0].script }]
					})
				],
				['no entry', (v): unknown => ({ ...v, expected: [] })],
				[
					'an amount of 0',
					(v): unknown => ({
						...v,
						expected: [{ ...wv.expected[0], amount: '0' }]
					})
				],
				[
					'an amount with a leading zero',
					(v): unknown => ({
						...v,
						expected: [
							{ ...wv.expected[0], amount: '0' + wv.expected[0].amount }
						]
					})
				],
				[
					'an amount as a number',
					(v): unknown => ({
						...v,
						expected: [{ ...wv.expected[0], amount: 5 }]
					})
				],
				[
					'an entry twice',
					(v): unknown => ({ ...v, expected: [wv.expected[0], wv.expected[0]] })
				],
				[
					'entries at two outputs (S5)',
					(v): unknown => ({
						...v,
						expected: [
							wv.expected[0],
							{
								...wv.expected[0],
								outputIndex: wv.expected[0].outputIndex + 1
							}
						]
					})
				],
				[
					'an entry with a group of odd hex',
					(v): unknown => ({
						...v,
						expected: [{ ...wv.expected[0], group: 'abc' }]
					})
				],
				['no file (S5)', (v): unknown => ({ ...v, files: [] })],
				[
					'a file twice (S5)',
					(v): unknown => ({ ...v, files: [wv.files[0], wv.files[0]] })
				],
				[
					'a file of odd hex',
					(v): unknown => ({ ...v, files: [wv.files[0] + 'a'] })
				],
				[
					'a file that does not decode',
					(v): unknown => ({ ...v, files: ['00'] })
				],
				[
					'a file of another candidate (S5)',
					(v): unknown => ({ ...v, files: [otherCandidateFile] })
				]
			]);
			for (const [name, text] of Object.entries(withdrawal))
				expect(text, 'withdrawal: ' + name).to.equal(T.reader);
			const changeRow = refusals(c, [
				[
					'an input the candidate does not spend (M5)',
					(v): unknown => ({
						...v,
						inputs: [{ ...cv.inputs[0], anchorOutPoint: otherInput(candidate) }]
					})
				],
				[
					'an input twice (M5)',
					(v): unknown => ({ ...v, inputs: [cv.inputs[0], cv.inputs[0]] })
				],
				[
					'an input with a field more',
					(v): unknown => ({ ...v, inputs: [{ ...cv.inputs[0], more: 1 }] })
				],
				[
					"a funding output's file in place of the change's (S5)",
					(v): unknown => ({ ...v, files: [fundingFile] })
				],
				[
					"a funding output's file beside the change's (S5)",
					(v): unknown => ({ ...v, files: [...cv.files, fundingFile] })
				],
				[
					'the kind withdrawal, which has no inputs (M5)',
					(v): unknown => ({ ...v, kind: 'withdrawal' })
				]
			]);
			for (const [name, text] of Object.entries(changeRow))
				expect(text, 'change: ' + name).to.equal(T.reader);
			// The restore says its own text for a row the reader refuses, and
			// writes nothing.
			const bad = {
				...w.backup,
				rows: w.backup.rows.map((r) =>
					r.key === ownRow(w).key
						? { ...r, value: JSON.stringify({ ...wv, minimumDepth: 0 }) }
						: r
				)
			};
			const store = lightningStore(fakeBackend());
			expect(
				outcome(() =>
					restoreAssetLightningBackup(store, bad, { assetConversion: true })
				)
			).to.equal(T.invalidRow);
			expect(allRows(store)).to.deep.equal({});
			// The backup's own self-check: a store whose projected row its restore
			// would refuse refuses the backup with the restore's text.
			const a = hex(w.x.w.attempt);
			const exits = JSON.parse(w.rows[partOf(a, 'exits')]) as {
				withdrawals: { proof: string }[];
			};
			const broken = {
				...w.rows,
				[partOf(a, 'exits')]: JSON.stringify({
					...exits,
					withdrawals: exits.withdrawals.map((x) => ({
						...x,
						proof: otherCandidateFile
					}))
				})
			};
			expect(outcome(() => assetLightningBackup(storeOf(broken)))).to.equal(
				T.invalidRow
			);
		});

		it('an owned row of no channel refuses the restore and the backup; a restored store backs up equal to its source, before and after the pass; a version 2 backup with era rows only still restores; version 1 with an owned row refuses with the row-carry text', async () => {
			const b = await opening();
			const noChannel = {
				version: 2 as const,
				rows: b.backup.rows.filter((r) => !r.key.startsWith(OPENING_PREFIX))
			};
			const store = lightningStore(fakeBackend());
			expect(
				outcome(() =>
					restoreAssetLightningBackup(store, noChannel, {
						assetConversion: true
					})
				)
			).to.equal(T.noChannel);
			expect(allRows(store)).to.deep.equal({});
			// The backup refuses a store whose rows would be refused so.
			const carried = storeOf(
				Object.fromEntries(noChannel.rows.map((r) => [r.key, r.value]))
			);
			expect(outcome(() => assetLightningBackup(carried))).to.equal(
				T.noChannel
			);
			// The round trip, before and after the pass.
			for (const s of await each()) {
				const r = await restoredOf(s, storesOf(s, 'after'));
				expect(assetLightningBackup(r.store), s.name).to.deep.equal(s.backup);
				await bury(s);
				await pass(r);
				expect(Object.keys(importsOf(r)).length, s.name).to.be.above(0);
				expect(assetLightningBackup(r.store), s.name).to.deep.equal(s.backup);
			}
			// A version 2 backup with era rows only: a to-asset taker's, and a
			// giver's with its owned rows taken out.
			const c = await toAssetOf('0');
			const t = assetLightningBackup(c.x.taker.s.store);
			expect(outputRows(t)).to.deep.equal([]);
			expect(t.version).to.equal(2);
			for (const backup of [
				t,
				{
					version: 2 as const,
					rows: c.backup.rows.filter((r) => !r.key.startsWith(OUTPUT_PREFIX))
				}
			])
				expect(
					outcome(() =>
						restoreAssetLightningBackup(lightningStore(fakeBackend()), backup, {
							assetConversion: true
						})
					)
				).to.equal('answered');
			// Version 1 with an owned row: the row-carry text.
			expect(
				outcome(() =>
					restoreAssetLightningBackup(
						lightningStore(fakeBackend()),
						{ version: 1, rows: b.backup.rows },
						{ assetConversion: true }
					)
				)
			).to.equal(T.carry);
			// Version 2 with neither an era row nor an owned row is no backup.
			expect(
				outcome(() =>
					restoreAssetLightningBackup(
						lightningStore(fakeBackend()),
						{
							version: 2,
							rows: b.backup.rows.filter(
								(r) => !r.key.startsWith(OUTPUT_PREFIX)
							)
						},
						{ assetConversion: true }
					)
				)
			).to.equal(T.notBackup);
		});
	});

	describe('RO3: the import, behind', () => {
		it('before the reservation and after it: to bitcoin one transition with the joint records, to an asset the inputs quarantined and then the outputs record by record; each equal to the original confirm; no reservation released; never twice', async () => {
			for (const s of await each())
				for (const state of ['before', 'after'] as const) {
					const r = await restoredOf(s, storesOf(s, state), {
						name: `${s.name} restored ${state}`
					});
					if (s.kind === 'withdrawal' && state === 'before') {
						// To bitcoin the giver reserves no unit: both copies hold the
						// same records.
						expect(await contents(s.copies.before)).to.deep.equal(
							await contents(s.copies.after)
						);
					}
					const reserved = (await contents(r.stores)).records.filter(
						(x) => x.reservedBy !== undefined
					);
					await bury(s);
					await pass(r);
					expect(said(r), r.name).to.deep.equal([]);
					await comparesWithConfirm(s, r, state);
					const row = parsed(ownRow(s));
					const outputs = row.expected.length;
					const out = s.x.txid + ':' + row.expected[0].outputIndex;
					const protect = r.calls.indexOf('protectAnchor ' + out);
					expect(protect, r.name + ' protected').to.be.at.least(0);
					if (s.kind === 'withdrawal') {
						expect(
							r.calls.indexOf('commitAssetTransition ' + out),
							r.name + ' protected first'
						).to.be.above(protect);
						const own = r.transitions.filter((t) =>
							t.outputs.some((o) =>
								o.record.anchorOutPoint.startsWith(s.x.txid + ':')
							)
						);
						expect(own.length, r.name).to.equal(1);
						expect(own[0].inputs, r.name).to.deep.equal([]);
						expect(own[0].reservationId, r.name).to.equal(
							'dual-conversion/' + hex(s.x.w.attempt)
						);
						expect(sortedJson(own[0].jointInputs ?? []), r.name).to.deep.equal(
							sortedJson(
								(await contents(s.copies[state])).records.filter(
									(x) => x.anchorOutPoint === parentOf(s)
								)
							)
						);
						expect(own[0].outputs.length, r.name).to.equal(outputs);
					} else {
						// The inputs leave, then the outputs come, record by record,
						// each file before its record: no transition.
						expect(r.transitions, r.name).to.deep.equal([]);
						const anchors = row.inputs.map((i) => i.anchorOutPoint).join(' ');
						const suspend = r.calls.indexOf('suspendAssetOutputs ' + anchors);
						expect(suspend, r.name).to.be.above(protect);
						const file = r.calls.indexOf('putProofFile ' + out);
						expect(file, r.name).to.be.above(suspend);
						expect(r.calls.indexOf('putAsset ' + out), r.name).to.be.above(
							file
						);
						expect(
							r.suspended[0].map(key),
							r.name + ' the inputs'
						).to.deep.equal(
							row.inputs.map(
								(i) => i.assetId + ':' + i.scriptKey + ':' + i.anchorOutPoint
							)
						);
					}
					// No reservation released, none taken: a reserved input keeps
					// its tag (#229).
					expect(
						r.calls.filter((c) =>
							/^(releaseFunding|releaseAssets|reserveAssets)/.test(c)
						),
						r.name
					).to.deep.equal([]);
					const after = (await contents(r.stores)).records;
					for (const x of reserved)
						expect(
							after.find((y) => key(y) === key(x))?.reservedBy,
							r.name + ' reserved'
						).to.equal(x.reservedBy);
					if (state === 'after' && s.kind === 'change')
						expect(reserved.length, r.name).to.be.above(0);
					// The import row, and never twice.
					const done = importsOf(r)[importKey(s)];
					expect(done, r.name).to.deep.include({
						version: 1,
						outcome: 'imported',
						channelId: s.x.w.giver.ctx.channelId
					});
					const stored = await contents(r.stores);
					const rows = allRows(r.store);
					const calls = r.calls.length;
					await pass(r);
					expect(r.calls.slice(calls), r.name).to.deep.equal([]);
					expect(await contents(r.stores), r.name).to.deep.equal(stored);
					expect(allRows(r.store), r.name).to.deep.equal(rows);
				}
		});
	});

	describe('RO4: the import, intact and empty', () => {
		it('intact: done, with only the import row written; intact with the records the original retract quarantined: written live again at the block; empty: record by record, each as the original confirm', async () => {
			for (const s of await each()) {
				await bury(s);
				const row = parsed(ownRow(s));
				const out = s.x.txid + ':' + row.expected[0].outputIndex;
				const writes = (r: Restored): string[] =>
					r.calls.filter((c) => !c.startsWith('protectAnchor '));
				// Intact: nothing to write but the import row.
				const i = await restoredOf(s, storesOf(s, 'intact'), {
					name: s.name + ' restored intact'
				});
				const before = await contents(i.stores);
				await pass(i);
				expect(said(i), i.name).to.deep.equal([]);
				expect(writes(i), i.name).to.deep.equal([]);
				expect(await contents(i.stores), i.name).to.deep.equal(before);
				expect(importsOf(i)[importKey(s)], i.name).to.deep.include({
					outcome: 'imported'
				});
				// Quarantined by the original retract: live again, at the block.
				const quarantined = (await outcomeOf(s, s.copies.retracted)).owned;
				expect(
					quarantined.length && quarantined.every((x) => x.spentExternally),
					s.name + ' retracted'
				).to.equal(true);
				const q = await restoredOf(s, storesOf(s, 'retracted'), {
					name: s.name + ' restored retracted'
				});
				await pass(q);
				expect(said(q), q.name).to.deep.equal([]);
				const confirmed = await outcomeOf(s, s.copies.intact);
				const again = await outcomeOf(s, q.stores);
				expect(again.owned, q.name).to.deep.equal(confirmed.owned);
				expect(again.files, q.name).to.deep.equal(confirmed.files);
				if (s.kind === 'withdrawal')
					expect(
						writes(q).filter((c) => c.includes(out)),
						q.name
					).to.deep.equal(['commitAssetTransition ' + out]);
				else
					expect(
						writes(q).filter((c) => c.includes(out)),
						q.name
					).to.deep.equal(['putProofFile ' + out, 'putAsset ' + out]);
				// Empty: the outputs record by record, each file before its record.
				const e = await restoredOf(s, storesOf(s, 'empty'), {
					name: s.name + ' restored empty'
				});
				await pass(e);
				expect(said(e), e.name).to.deep.equal([]);
				await comparesWithConfirm(s, e, 'empty');
				expect(e.transitions, e.name).to.deep.equal([]);
				expect(
					writes(e).filter((c) => c.includes(out)),
					e.name
				).to.deep.equal(['putProofFile ' + out, 'putAsset ' + out]);
			}
		});

		it("an intact store whose owned record's file is not the file built at the block (the row's own, at no block) is no import yet: the write runs and puts the file back, as confirm's (M3)", async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const stores = storesOf(s, 'intact');
				const row = parsed(ownRow(s));
				const files = (stores as unknown as MemoryInnards).proofs.files;
				const own = (await outcomeOf(s, stores)).owned;
				expect(own.length, s.name).to.equal(row.files.length);
				// The row's own file in place of each one confirm stored: the same
				// asset at the same output, at the placeholder block.
				for (const f of row.files) {
					const tip = proof.fileLastProof(
						proof.decodeFile(Buffer.from(f, 'hex'))
					);
					const at = own.find(
						(r) =>
							r.anchorOutPoint ===
							s.x.txid + ':' + tip.inclusionProof.outputIndex
					)!;
					files.set(key(at), Buffer.from(f, 'hex'));
				}
				const r = await restoredOf(s, stores, {
					name: s.name + ' restored over a stale file'
				});
				await pass(r);
				expect(said(r), r.name).to.deep.equal([]);
				const confirmed = await outcomeOf(s, s.copies.intact);
				const now = await outcomeOf(s, r.stores);
				expect(now.files, r.name).to.deep.equal(confirmed.files);
				expect(now.owned, r.name).to.deep.equal(confirmed.owned);
				expect(
					r.calls.filter((c) => !c.startsWith('protectAnchor ')).length,
					r.name + ' written'
				).to.be.above(0);
			}
		});

		it("a store holding every output as confirm wrote it while what the candidate spent is still live (planted: the copy after the reservation with the confirm's outputs and files copied in) is no import yet: the inputs leave, as confirm took them (M3)", async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const stores = storesOf(s, 'after');
				const to = stores as unknown as MemoryInnards;
				const from = s.copies.intact as unknown as MemoryInnards;
				const own = (await outcomeOf(s, s.copies.intact)).owned.map(key);
				for (const k of own) {
					to.assets.assets.rows.set(
						k,
						JSON.parse(JSON.stringify(from.assets.assets.rows.get(k)))
					);
					to.proofs.files.set(k, Buffer.from(from.proofs.files.get(k)!));
				}
				const before = await outcomeOf(s, stores);
				expect(before.owned, s.name).to.deep.equal(
					(await outcomeOf(s, s.copies.intact)).owned
				);
				const live = (x: tapgarden.OwnedAssetRecord): boolean =>
					!x.spent && !x.spentExternally;
				expect(
					(s.kind === 'withdrawal' ? before.joint : before.inputs).some(live),
					s.name + ' still live'
				).to.equal(true);
				const r = await restoredOf(s, stores, {
					name: s.name + ' restored over outputs beside live inputs'
				});
				await pass(r);
				expect(said(r), r.name).to.deep.equal([]);
				const after = await outcomeOf(s, r.stores);
				const confirmed = await outcomeOf(s, s.copies.intact);
				expect(after.owned, r.name).to.deep.equal(confirmed.owned);
				if (s.kind === 'withdrawal')
					expect(after.joint, r.name).to.deep.equal(confirmed.joint);
				else expect(after.inputs.filter(live), r.name).to.deep.equal([]);
			}
		});

		it("partly present inputs (planted: the real row with a second input at the giver coin, another of the candidate's inputs, which the asset store does not hold): imported, the input present quarantined, as confirm took it (M2)", async () => {
			const s = await toAssetOf('0');
			await bury(s);
			const coin = s.x.w.giver.funding.coins[0].outpoint;
			for (const state of ['before', 'after'] as const) {
				const r = await restoredOf(s, storesOf(s, state), {
					name: `${s.name} restored ${state}, one input not held`
				});
				plant(r, s, (v) => ({
					...v,
					inputs: [...v.inputs, { ...v.inputs[0], anchorOutPoint: coin }]
				}));
				const held = (await contents(r.stores)).records;
				expect(
					held.filter((x) => x.anchorOutPoint === coin),
					r.name + ' the second input not held'
				).to.deep.equal([]);
				await pass(r);
				expect(said(r), r.name).to.deep.equal([]);
				await comparesWithConfirm(s, r, state);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.include({
					outcome: 'imported'
				});
			}
		});

		it('a present record with other asset bytes refuses the row, said once, with nothing written and no import row', async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const stores = storesOf(s, 'intact');
				const row = parsed(ownRow(s));
				const at = s.x.txid + ':' + row.expected[0].outputIndex;
				const rows = (stores as unknown as MemoryInnards).assets.assets.rows;
				for (const [k, v] of rows) {
					const json = (v as { json: string }).json;
					const record = JSON.parse(json) as tapgarden.OwnedAssetRecord;
					if (record.anchorOutPoint !== at) continue;
					const other = {
						...record,
						asset:
							record.asset.slice(0, -2) +
							(record.asset.endsWith('00') ? '01' : '00')
					};
					rows.set(k, { json: JSON.stringify(other), record: other });
				}
				const r = await restoredOf(s, stores, {
					name: s.name + ' restored over other bytes'
				});
				const before = await contents(r.stores);
				await pass(r);
				await pass(r);
				expect(said(r), r.name).to.deep.equal([T.store]);
				expect(
					r.calls.filter((c) => !c.startsWith('protectAnchor ')),
					r.name
				).to.deep.equal([]);
				expect(await contents(r.stores), r.name).to.deep.equal(before);
				expect(importsOf(r), r.name).to.deep.equal({});
			}
		});
	});

	describe('RO5: the depth, the keys and a file', () => {
		it('nothing below the larger of the binding depth and six, and a pending row reads no wait; a row whose binding depth is above six (planted) waits for its own; without transactionStatus the row waits, said once', async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s, 8);
				const height = await s.x.env.chain.txBlockHeight(proof.txid(s.x.tx));
				const r = await restoredOf(s, storesOf(s, 'after'));
				const reads = r.answers.reads.length;
				// Unconfirmed: no height, tip or wait read.
				r.answers.status = 'unconfirmed';
				await pass(r);
				r.answers.status = undefined;
				for (const deep of [1, 3, 5]) {
					r.answers.tip = height + deep - 1;
					await pass(r);
				}
				expect(
					readsOf(r, reads).filter((n) => n === 'wait'),
					r.name
				).to.deep.equal([]);
				expect(r.calls, r.name).to.deep.equal([]);
				expect(importsOf(r), r.name).to.deep.equal({});
				expect(said(r), r.name).to.deep.equal([]);
				// Six deep: imported.
				r.answers.tip = height + DEPTH - 1;
				await pass(r);
				expect(said(r), r.name).to.deep.equal([]);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.include({
					outcome: 'imported',
					blockHeight: height
				});
				// A binding depth of 8, planted (the host binds 3): nothing at six or
				// seven, imported at eight.
				const p = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored at a depth of 8'
				});
				plant(p, s, (v) => ({ ...v, minimumDepth: 8 }));
				for (const deep of [6, 7]) {
					p.answers.tip = height + deep - 1;
					await pass(p);
				}
				expect(
					readsOf(p).filter((n) => n === 'wait'),
					p.name
				).to.deep.equal([]);
				expect(importsOf(p), p.name).to.deep.equal({});
				p.answers.tip = height + 7;
				await pass(p);
				expect(said(p), p.name).to.deep.equal([]);
				expect(Object.keys(importsOf(p)), p.name).to.deep.equal([importKey(s)]);
				// No transactionStatus: the row waits, said once.
				const n = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored with no status read'
				});
				delete (n.wallet.chain as { transactionStatus?: unknown })
					.transactionStatus;
				await pass(n);
				await pass(n);
				expect(said(n), n.name).to.deep.equal([T.candidate]);
				expect((n.errors[0] as TapError).details, n.name).to.deep.include({
					part: 'transactionStatus'
				});
				expect(importsOf(n), n.name).to.deep.equal({});
				expect(n.calls, n.name).to.deep.equal([]);
			}
		});

		it("a block whose merkle proof does not hold the candidate: the row waits, nothing said or written; the block's own: imported", async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const r = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored at a block of another transaction'
				});
				// The same header, the candidate's sibling another transaction: the
				// branch built from them leads to another root than the header's.
				const other = conflictOf(s.x.tx, 9);
				const id = proof.txid(s.x.tx);
				r.answers.block = (b): proof.AnchorBlock =>
					b.transactions?.some((t) => proof.txid(t).equals(id))
						? {
								...b,
								transactions: b.transactions.map((t) =>
									proof.txid(t).equals(id) ? t : other
								)
							}
						: b;
				await pass(r);
				await pass(r);
				expect(said(r), r.name).to.deep.equal([]);
				expect(r.calls, r.name).to.deep.equal([]);
				expect(importsOf(r), r.name).to.deep.equal({});
				r.answers.block = undefined;
				await pass(r);
				expect(said(r), r.name).to.deep.equal([]);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.include({
					outcome: 'imported'
				});
			}
		});

		it("another seed's backup imports nothing (M4), said once; a file that differs from its entry is refused, said once, retried at each pass, and imported once the row reads right", async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const other = await restoredOf(s, storesOf(s, 'after'), {
					seed: Buffer.alloc(32, 0x99),
					name: s.name + ' restored behind another seed'
				});
				const before = await contents(other.stores);
				await pass(other);
				await pass(other);
				expect(said(other), other.name).to.deep.equal([T.candidate]);
				expect(other.calls, other.name).to.deep.equal([]);
				expect(await contents(other.stores), other.name).to.deep.equal(before);
				expect(importsOf(other), other.name).to.deep.equal({});
				// No file is read before the keys are this wallet's.
				expect(
					readsOf(other).filter((n) => n === 'unspent'),
					other.name
				).to.deep.equal([]);
				// A file that differs: the entry's amount one more than the file's.
				const r = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored with an entry that differs'
				});
				plant(r, s, (v) => ({
					...v,
					expected: v.expected.map((e, i) =>
						i ? e : { ...e, amount: String(BigInt(e.amount) + 1n) }
					)
				}));
				await pass(r);
				const reads = r.answers.reads.length;
				await pass(r);
				expect(readsOf(r, reads), r.name + ' retried').to.include('wait');
				expect(said(r), r.name).to.deep.equal([T.candidate]);
				expect(r.calls, r.name).to.deep.equal([]);
				expect(importsOf(r), r.name).to.deep.equal({});
				r.store.transaction((tx) => tx.put(ownRow(s).key, ownRow(s).value));
				await pass(r);
				expect(said(r), r.name).to.deep.equal([T.candidate]);
				await comparesWithConfirm(s, r, 'after');
			}
		});
	});

	describe('RO6: the ending', () => {
		it('an input spent by another transaction, buried at the depth, ends the row: the parent, and a cancel of the giver coin; not buried, or the candidate itself, ends nothing; a binding depth above six (planted) ends nothing at six', async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const tip = await s.x.env.chain.currentHeight();
				const parent = parentOf(s);
				const coin = s.x.w.giver.funding.coins[0].outpoint;
				expect(
					s.x.tx.txIn.map(
						(i) =>
							hex(Buffer.from(i.prevOut.hash).reverse()) + ':' + i.prevOut.index
					),
					s.name
				).to.include.members([parent, coin]);
				for (const [name, input, n] of [
					['the parent', parent, 1],
					['a cancel of the giver coin', coin, 2]
				] as const) {
					const conflict = conflictOf(s.x.tx, n);
					const r = await restoredOf(s, storesOf(s, 'after'), {
						name: `${s.name} restored, ${name} spent`
					});
					// In the mempool (height 0), and five deep: nothing ends, and the
					// candidate is not confirmed.
					r.answers.status = 'unconfirmed';
					for (const height of [0, tip - 4]) {
						r.answers.spends.set(input, { transaction: conflict, height });
						await pass(r);
						expect(importsOf(r), `${r.name} at ${height}`).to.deep.equal({});
					}
					// Six deep: ended, with the spender and the input kept, and
					// nothing read past the ending.
					r.answers.spends.set(input, {
						transaction: conflict,
						height: tip - 5
					});
					const reads = r.answers.reads.length;
					await pass(r);
					expect(importsOf(r), r.name).to.deep.equal({
						[importKey(s)]: {
							version: 1,
							outcome: 'ended',
							channelId: s.x.w.giver.ctx.channelId,
							txid: txidOf(conflict),
							height: tip - 5,
							input
						}
					});
					expect(readsOf(r, reads), r.name).not.to.include('status');
					expect(r.calls, r.name).to.deep.equal([]);
					expect(said(r), r.name).to.deep.equal([]);
				}
				// The candidate itself as every input's spender ends nothing.
				const c = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored, spent by the candidate'
				});
				await pass(c);
				expect(importsOf(c)[importKey(s)], c.name).to.deep.include({
					outcome: 'imported'
				});
				// A binding depth of 8 (planted): six deep ends nothing, eight does.
				const d = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored at a depth of 8, its parent spent'
				});
				plant(d, s, (v) => ({ ...v, minimumDepth: 8 }));
				d.answers.status = 'unconfirmed';
				d.answers.spends.set(parent, {
					transaction: conflictOf(s.x.tx, 3),
					height: tip - 5
				});
				await pass(d);
				expect(importsOf(d), d.name).to.deep.equal({});
				d.answers.spends.set(parent, {
					transaction: conflictOf(s.x.tx, 3),
					height: tip - 7
				});
				await pass(d);
				expect(importsOf(d)[importKey(s)], d.name).to.deep.include({
					outcome: 'ended',
					height: tip - 7
				});
			}
		});

		it('an ended row is read again at each pass: a spender reorganised out reopens the row, which then imports; a spender still there keeps it; a read that throws keeps it ended, said once; a port without spender ends nothing, the row waiting, said once', async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				const tip = await s.x.env.chain.currentHeight();
				const parent = parentOf(s);
				const conflict = conflictOf(s.x.tx, 4);
				const r = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored, ended'
				});
				r.answers.spends.set(parent, {
					transaction: conflict,
					height: tip - 5
				});
				await pass(r);
				const ended = importsOf(r)[importKey(s)];
				expect(ended, r.name).to.deep.include({ outcome: 'ended' });
				// Still there, at another height of at least 1: kept.
				r.answers.spends.set(parent, {
					transaction: conflict,
					height: tip - 4
				});
				await pass(r);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.equal(ended);
				// A read that throws: kept, said once.
				r.answers.spends.set(parent, 'throw');
				await pass(r);
				await pass(r);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.equal(ended);
				expect(said(r), r.name).to.deep.equal([T.candidate]);
				expect((r.errors[0] as TapError).details, r.name).to.deep.include({
					part: 'spender'
				});
				// Unconfirmed again (height 0): reopened, then imported.
				r.answers.spends.set(parent, { transaction: conflict, height: 0 });
				await pass(r);
				expect(importsOf(r), r.name).to.deep.equal({});
				// Gone, the candidate the spender again: imported at the next pass.
				r.answers.spends.delete(parent);
				await pass(r);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.include({
					outcome: 'imported'
				});
				await comparesWithConfirm(s, r, 'after');
				// A port without spender: the row waits, said once.
				const n = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored with no spender read'
				});
				delete (n.wallet.chain as { spender?: unknown }).spender;
				await pass(n);
				await pass(n);
				expect(said(n), n.name).to.deep.equal([T.candidate]);
				expect((n.errors[0] as TapError).details, n.name).to.deep.include({
					part: 'spender'
				});
				expect(importsOf(n), n.name).to.deep.equal({});
				expect(readsOf(n), n.name).to.deep.equal([]);
			}
		});
	});

	describe('RO7: the pass', () => {
		// Spied here and put back after (never root hooks): the pass's order in
		// resume(), each call handed on.
		const proto = DualConversionHost.prototype as DualConversionHost & {
			reanchorPass(): Promise<void>;
			closedPass(cued: readonly string[]): Promise<void>;
		};
		const originals = {
			revertPass: proto.revertPass,
			settlePass: proto.settlePass,
			importPass: proto.importPass,
			// The re-anchor (#240), chained after the import.
			reanchorPass: proto.reanchorPass,
			// The settle of a candidate closed before its lock, after the re-anchor.
			closedPass: proto.closedPass
		};
		let order: string[] = [];
		let target: DualConversionHost | undefined;
		let last: Promise<void> | undefined;
		before(() => {
			proto.revertPass = function (this: DualConversionHost): Promise<void> {
				return originals.revertPass
					.call(this)
					.then(() => sleep(20))
					.then(() => {
						order.push('revert');
					});
			};
			proto.settlePass = function (
				this: DualConversionHost,
				held: readonly string[]
			): Promise<void> {
				order.push('settle');
				return originals.settlePass.call(this, held);
			};
			proto.importPass = function (this: DualConversionHost): Promise<void> {
				order.push('import');
				return (last = originals.importPass.call(target ?? this));
			};
			proto.reanchorPass = function (this: DualConversionHost): Promise<void> {
				order.push('reanchor');
				return originals.reanchorPass.call(target ?? this);
			};
			proto.closedPass = function (
				this: DualConversionHost,
				cued: readonly string[]
			): Promise<void> {
				order.push('closed');
				return originals.closedPass.call(target ?? this, cued);
			};
		});
		after(() => {
			Object.assign(proto, originals);
		});

		it('from resume(), chained after the revert pass and the settle and not awaited, it imports a restored row', async function () {
			const s = await toBitcoinOf(1, '0');
			await bury(s);
			const restore = withAssetEngine();
			try {
				const surfaces = (
					native.channel as {
						AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
					}
				).AUXILIARY_CHANNELS_API?.surfaces;
				if (
					!engineStatesItsOwnContract() ||
					!surfaces?.includes('assetConversion:v1')
				)
					return this.skip();
				const r = await restoredOf(s, storesOf(s, 'after'));
				const host = createAssetLightningHost({
					store: lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					dualFunding: {
						contribution: (): bigint => 50_000n,
						selectContribution: async (): Promise<{
							assets: [];
							maximumFeeSats: bigint;
						}> => ({ assets: [], maximumFeeSats: 700n }),
						selectSplice: async (): Promise<never> => {
							throw Error('No fixture spend');
						},
						assetSpliceRecovery: true,
						assetConversion: {}
					}
				});
				host.attachment.bind(fakeNode());
				const service = host.start(fakeWallet(), {
					fetchProvenance: async (): Promise<never> => {
						throw Error('no proof server in this test');
					}
				});
				try {
					target = r.host;
					order = [];
					last = undefined;
					let late = false;
					await Promise.race([
						service.resume(),
						sleep(5_000).then(() => {
							late = true;
						})
					]);
					expect(late, 'resume() awaited a pass').to.equal(false);
					for (let i = 0; i < 500 && last === undefined; i++) await sleep(10);
					await last;
					for (let i = 0; i < 500 && order.length < 5; i++) await sleep(10);
					expect(order).to.deep.equal([
						'revert',
						'settle',
						'import',
						'reanchor',
						'closed'
					]);
					expect(importsOf(r)[importKey(s)]).to.deep.include({
						outcome: 'imported'
					});
				} finally {
					target = undefined;
					service.close();
				}
			} finally {
				restore();
			}
		});

		it('one pass at a time; a detach stops it between rows; nothing with no wallet attached and nothing off regtest; it writes no conversion row and reads no chain under the wallet lock', async () => {
			const s = await toBitcoinOf(2, '0');
			await bury(s);
			expect(outputRows(s.backup).length, s.name).to.equal(2);
			// One pass at a time: a call while one runs returns that one.
			const twice = await restoredOf(s, storesOf(s, 'after'), {
				name: s.name + ' restored twice at once'
			});
			const a = twice.host.importPass();
			const b = twice.host.importPass();
			expect(b, twice.name).to.equal(a);
			await a;
			expect(
				twice.calls.filter((c) => c.startsWith('commitAssetTransition ')),
				twice.name
			).to.have.length(1);
			expect(Object.keys(importsOf(twice)), twice.name).to.have.length(2);
			// Detached during the first row: the second is never read.
			const d = await restoredOf(s, storesOf(s, 'empty'), {
				name: s.name + ' restored and detached'
			});
			d.answers.onRead = (name): void => {
				if (name === 'spender') d.host.detach();
			};
			await pass(d);
			expect(Object.keys(importsOf(d)).length, d.name).to.equal(1);
			// No wallet attached, and a wallet off regtest: nothing.
			for (const r of [
				await restoredOf(s, storesOf(s, 'after'), {
					attach: false,
					name: s.name + ' restored with no wallet'
				}),
				await restoredOf(s, storesOf(s, 'after'), {
					network: 'testnet',
					name: s.name + ' restored off regtest'
				})
			]) {
				await pass(r);
				expect(r.answers.reads, r.name).to.deep.equal([]);
				expect(r.calls, r.name).to.deep.equal([]);
				expect(importsOf(r), r.name).to.deep.equal({});
				expect(said(r), r.name).to.deep.equal([]);
			}
			// A full pass over both rows behind: no conversion row, no chain read
			// under the lock, the restored rows themselves untouched.
			const r = await restoredOf(s, storesOf(s, 'after'));
			const rows = allRows(r.store);
			await pass(r);
			await pass(r);
			expect(Object.keys(importsOf(r)).length, r.name).to.equal(2);
			expect(r.answers.reads.length, r.name).to.be.above(0);
			expect(
				r.answers.reads.filter((x) => x.locked),
				r.name
			).to.deep.equal([]);
			const now = allRows(r.store);
			expect(
				Object.keys(now).filter((k) => k.startsWith('dual-conversion/')),
				r.name
			).to.deep.equal([]);
			expect(
				Object.fromEntries(
					Object.entries(now).filter(([k]) => !k.startsWith(IMPORT_PREFIX))
				),
				r.name
			).to.deep.equal(rows);
		});

		it('a stored row that does not read is said once and skipped, the next row still imported (N8); an import row that does not read keeps its row from importing, said once', async () => {
			const s = await toBitcoinOf(2, '0');
			await bury(s);
			const [first, other] = outputRows(s.backup);
			const doneOf = (row: { value: string }): string =>
				IMPORT_PREFIX + parsed(row).channelId + '/' + parsed(row).finalDigest;
			const r = await restoredOf(s, storesOf(s, 'after'), {
				name: s.name + ' restored with a row that does not read'
			});
			r.store.transaction((tx) =>
				tx.put(first.key, first.value.replace('"version":1', '"version":3'))
			);
			await pass(r);
			await pass(r);
			expect(said(r), r.name).to.deep.equal([T.row]);
			expect(Object.keys(importsOf(r)), r.name).to.deep.equal([doneOf(other)]);
			for (const bad of ['{', JSON.stringify({ version: 2 })]) {
				const u = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' restored with an import row that does not read'
				});
				u.store.transaction((tx) => tx.put(doneOf(first), bad));
				await pass(u);
				await pass(u);
				expect(said(u), u.name).to.deep.equal([T.unreadable]);
				expect(
					JSON.parse(allRows(u.store)[doneOf(other)]),
					u.name
				).to.deep.include({ outcome: 'imported' });
				expect(
					allRows(u.store)[doneOf(first)],
					u.name + ' kept as it was'
				).to.equal(bad);
			}
		});

		it("S4's gates: a channel not in restored mode is skipped, said once, before any chain read; a wallet without the atomic writes waits, said once; each output's anchor is protected before the write", async () => {
			for (const s of [await toBitcoinOf(1, '0'), await toAssetOf('0')]) {
				await bury(s);
				// Not restored mode: the marker gone.
				const m = await restoredOf(s, storesOf(s, 'after'), {
					name: s.name + ' with no restored marker'
				});
				m.store.transaction((tx) => tx.remove(RESTORED));
				await pass(m);
				await pass(m);
				expect(said(m), m.name).to.deep.equal([T.candidate]);
				expect((m.errors[0] as TapError).details, m.name).to.deep.include({
					part: 'restored'
				});
				expect(m.answers.reads, m.name).to.deep.equal([]);
				expect(importsOf(m), m.name).to.deep.equal({});
				// Without suspendAssetOutputs (both kinds), or to bitcoin without
				// commitAssetTransition: the storage text, nothing written.
				for (const missing of [
					'suspendAssetOutputs',
					...(s.kind === 'withdrawal' ? ['commitAssetTransition'] : [])
				] as const) {
					const w = await restoredOf(s, storesOf(s, 'after'), {
						name: `${s.name} restored without ${missing}`
					});
					delete (w.stores as unknown as Record<string, unknown>)[missing];
					await pass(w);
					await pass(w);
					expect(said(w), w.name).to.deep.equal([T.storage]);
					expect(w.calls, w.name).to.deep.equal([]);
					expect(importsOf(w), w.name).to.deep.equal({});
				}
				// protectAnchor for each output's anchor, before any write.
				const p = await restoredOf(s, storesOf(s, 'after'));
				await pass(p);
				const row = parsed(ownRow(s));
				const anchors = [
					...new Set(row.expected.map((e) => s.x.txid + ':' + e.outputIndex))
				];
				const first = p.calls.findIndex((c) => !c.startsWith('protectAnchor '));
				expect(p.calls.slice(0, first), p.name).to.deep.equal(
					anchors.map((a) => 'protectAnchor ' + a)
				);
			}
		});
	});

	describe('RO5 (last, it moves blocks): a reorganisation after the import', () => {
		it('the block moved: the import is quarantined and its row removed, in that order, with the header read outside the lock; the next pass imports at the new block, the records live again with their files there', async () => {
			for (const s of [await toBitcoinOf(1, '4'), await toAssetOf('4')]) {
				await bury(s);
				const r = await restoredOf(s, storesOf(s, 'after'));
				await pass(r);
				const first = importsOf(r)[importKey(s)] as {
					blockHeader: string;
					imports: tapgarden.OwnedAssetRecord[];
				};
				expect(first, r.name).to.deep.include({ outcome: 'imported' });
				// The same height, another block. A quarantine that fails is said,
				// and the import row kept for the next pass.
				s.x.env.chain.replace(s.x.tx);
				const suspend = r.stores.suspendAssetOutputs!;
				r.stores.suspendAssetOutputs = async (): Promise<boolean> => false;
				await pass(r);
				await pass(r);
				r.stores.suspendAssetOutputs = suspend;
				expect(said(r), r.name).to.deep.equal([T.quarantine]);
				expect(importsOf(r)[importKey(s)], r.name).to.deep.equal(first);
				const calls = r.calls.length;
				const errors = r.errors.length;
				await pass(r);
				expect(importsOf(r), r.name).to.deep.equal({});
				expect(r.calls.slice(calls), r.name).to.deep.equal([
					'suspendAssetOutputs ' +
						first.imports.map((x) => x.anchorOutPoint).join(' ')
				]);
				expect(r.suspended[r.suspended.length - 1], r.name).to.deep.equal(
					first.imports
				);
				const moved = await outcomeOf(s, r.stores);
				expect(
					moved.owned.every((x) => x.spentExternally),
					r.name + ' quarantined'
				).to.equal(true);
				// The next pass: live again, at the new block.
				await pass(r);
				const second = importsOf(r)[importKey(s)] as {
					blockHeader: string;
					blockHeight: number;
				};
				expect(second, r.name).to.deep.include({ outcome: 'imported' });
				expect(second.blockHeader, r.name).not.to.equal(first.blockHeader);
				const again = await outcomeOf(s, r.stores);
				expect(
					again.owned.map((x) => x.spentExternally),
					r.name + ' live'
				).to.deep.equal(again.owned.map(() => false));
				for (const f of Object.values(again.files)) {
					const tip = proof.fileLastProof(
						proof.decodeFile(Buffer.from(f, 'hex'))
					);
					expect(
						hex(proof.encodeBlockHeader(tip.blockHeader)),
						r.name + ' file at the new block'
					).to.equal(second.blockHeader);
				}
				expect(
					r.answers.reads.filter((x) => x.locked),
					r.name
				).to.deep.equal([]);
				expect(said(r, errors), r.name).to.deep.equal([]);
			}
		});
	});
});
