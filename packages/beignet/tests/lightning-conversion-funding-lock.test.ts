import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { proof, tapchannel, tapgarden, type TapError } from 'ts-tap';
import type {
	ConversionLocalPlan,
	ConversionProposal
} from '../src/lightning-conversion-propose';
import { dualRecoveryPrefix } from '../src/lightning-dual-backup';
import {
	conversionAttemptKey,
	conversionLocalKey,
	conversionNamespace,
	conversionReservation
} from '../src/lightning-dual-conversion-store';
import {
	bytes,
	encodeFundingEvidence,
	fundingFiles,
	hex,
	ownedScript,
	pack,
	point,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type { WalletSpliceLock } from '../src/lightning-dual-splice-adoption';
import type {
	IAssetConversionContext,
	IAssetConversionExitReceipt,
	IAssetConversionFundingConfirmation
} from '../src/lightning-engine';
import {
	conversionWorld,
	exactOf,
	exitViews,
	finalDigestOf,
	finalized,
	openedChannel,
	type Finalized,
	type World,
	type WorldSide
} from './lightning-conversion-world';
import { internals } from './lightning-engine-internals';

/*
 * The conversion's lock members of #2151 T4a2 over two hosts whose attempt
 * is signed (T4a1) and whose candidate is mined at its lock depth on the
 * chain its proofs' histories are on, as the splice's adopted staging mines
 * one (CW:1231-1264): verify (V1), which writes nothing; confirm (C1, C2),
 * which imports the conversion's outcome at the adoption block and writes
 * the `digest/` and `era/` rows; retract (R1), which quarantines and marks
 * and never deletes; and, on 0.47.0 to 0.47.4, the contexts the engine's
 * own lock coordinator builds over its splice lock (E7) and that lock's
 * one block per digest (E8). Every to-asset row runs with a giver change
 * and once without one (M3).
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	differs: 'Asset conversion funding confirmation differs from the attempt',
	regtest: 'Asset conversion funding confirmation requires regtest',
	depth: 'Asset conversion funding is not confirmed at its depth',
	proofs: 'Asset conversion funding proofs differ from the frozen funding',
	otherBlock: 'Asset conversion funding was confirmed at another block',
	retracted: 'Asset conversion funding was retracted',
	conflicts: 'Asset conversion funding receipt conflicts with wallet inventory',
	quarantine: 'Asset conversion funding receipt quarantine failed',
	storage: 'Wallet needs atomic conversion receipt storage',
	abandoned: 'Asset conversion attempt was abandoned',
	lock: 'Original device lock disagrees with the candidate or chain',
	restored: 'A restored payout locator cannot confirm or adopt channel funding',
	ended: 'the process ended'
};

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
const refused = (text: string): string => `${R} ${text}`;
/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());
const ctxOf = (s: WorldSide): IAssetConversionContext => ({
	...s.ctx,
	attempt: Buffer.from(s.ctx.attempt),
	parent: { ...s.ctx.parent }
});
const partKey = (w: World, name: string): string =>
	conversionAttemptKey(hex(w.attempt)) + '/' + name;
const digestKey = (digest: string): string =>
	conversionNamespace + 'digest/' + digest;
const eraKey = (channelId: string): string =>
	conversionNamespace + 'era/' + channelId;
const key = (
	r: Pick<
		tapgarden.OwnedAssetRecord,
		'assetId' | 'scriptKey' | 'anchorOutPoint'
	>
): string => r.assetId + ':' + r.scriptKey + ':' + r.anchorOutPoint;
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
/** Waits, at most four seconds, until `done`. */
const until = async (done: () => boolean): Promise<void> => {
	for (let i = 0; i < 400 && !done(); i++) await sleep(10);
	expect(done(), 'waited four seconds').to.equal(true);
};
/** The keys whose rows differ between two listings. */
const changedKeys = (
	before: Record<string, string>,
	after: Record<string, string>
): string[] =>
	[...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((k) => before[k] !== after[k])
		.sort();

/** A side of a staged world, its chain and wallet watched. */
interface Party {
	s: WorldSide;
	/** The depth of every chain wait, in order. */
	depths: number[];
	/** Chain reads: waits, header checks, tip and unspent reads. */
	reads: number;
	/** The watched wallet calls, in order: store writes, protections and releases. */
	calls: string[];
	/** Every transition handed to the asset store. */
	transitions: tapgarden.AssetTransition[];
	/** The records each quarantine was handed. */
	suspended: tapgarden.OwnedAssetRecord[][];
	/** Whether the candidate's outputs read unspent. */
	unspent: boolean;
	/** The tip this side's chain answers; the chain's own when undefined. */
	tip?: number;
	/** Runs before and after each watched store write: a throw there is a process that ended. */
	hook?: (call: string, phase: 'before' | 'after') => void;
}

/** A world whose attempt is signed at both sides and whose candidate is mined at its lock depth. */
interface Staged {
	w: World;
	f: Finalized;
	giver: Party;
	taker: Party;
	/** The candidate, its txid in display order and its funding output. */
	tx: proof.MsgTx;
	txid: string;
	index: number;
	/** The final digest, hex. */
	digest: string;
	/** The binding's depth: the terms' lock depth. */
	depth: number;
	/** The candidate's block, display order. */
	block: { hash: string; height: number };
	/** The giver's proposal has an asset change. */
	change: boolean;
	/** The shared chain the candidate is mined on. */
	env: Chain;
}

/**
 * The engine's arguments for `s`'s funding signature (T4a1): this side's
 * proposal inputs of the candidate, and each input's previous output.
 */
const fundingArgs = (
	w: World,
	f: Finalized,
	s: WorldSide
): {
	unsigned: Transaction;
	indices: number[];
	prevouts: { scripts: Buffer[]; values: bigint[] };
} => {
	const unsigned = Transaction.fromBuffer(f.funding.transaction);
	const parent = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
	const mine = s.ctx.isInitiator ? 0 : 1;
	const inputs = f.pair.flatMap((raw, side) =>
		(JSON.parse(raw.toString('utf8')) as ConversionProposal).inputs.map(
			(input) => {
				const prev = Transaction.fromBuffer(unbytes(input.prevTx));
				return {
					at: point({ hash: prev.getHash(), index: input.vout }),
					out: prev.outs[input.vout],
					own: side === mine
				};
			}
		)
	);
	const indices: number[] = [];
	const scripts: Buffer[] = [];
	const values: bigint[] = [];
	unsigned.ins.forEach((input, n) => {
		const found = inputs.find((i) => i.at === point(input));
		const out = found
			? found.out
			: parent.getHash().equals(input.hash)
				? parent.outs[input.index]
				: undefined;
		if (!out) throw Error('an input of no proposal');
		if (found?.own) indices.push(n);
		scripts.push(Buffer.from(out.script));
		values.push(BigInt(out.value));
	});
	return { unsigned, indices, prevouts: { scripts, values } };
};

/** The chain a world's proofs' histories are on: FX's to an asset, the opened channel's to bitcoin. */
type Chain = World['minted']['env'];

/**
 * Watches `s`'s chain and wallet: the chain's waits, header checks and tip
 * go to the shared chain, the candidate's outputs read unspent unless the
 * party says, and the store's writes and the wallet's protections and
 * releases are recorded, each write with the party's hook around it.
 */
const party = (s: WorldSide, env: Chain, tx: proof.MsgTx): Party => {
	const p: Party = {
		s,
		depths: [],
		reads: 0,
		calls: [],
		transitions: [],
		suspended: [],
		unspent: true
	};
	const chain = s.wallet.chain as unknown as Record<string, unknown>;
	const before = s.wallet.chain.isAnchorUnspent.bind(s.wallet.chain);
	const id = proof.txid(tx);
	Object.assign(chain, {
		waitForConfirmation: async (
			t: proof.MsgTx,
			depth: number
		): ReturnType<typeof env.chain.waitForConfirmation> => {
			p.reads++;
			p.depths.push(depth);
			return env.chain.waitForConfirmation(t, depth);
		},
		verifyHeader: async (
			header: proof.BlockHeader,
			height: number
		): Promise<void> => {
			p.reads++;
			return env.chain.verifyHeader(header, height);
		},
		currentHeight: async (): Promise<number> => {
			p.reads++;
			return p.tip ?? env.chain.currentHeight();
		},
		isAnchorUnspent: async (
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean> => {
			p.reads++;
			return op.hash.equals(id)
				? p.unspent && !!tx.txOut[op.index]?.pkScript.equals(script)
				: before(op, script);
		}
	});
	const anchor = s.wallet.anchor as unknown as Record<
		string,
		((...args: unknown[]) => Promise<unknown>) | undefined
	>;
	const releaseFunding = anchor.releaseFunding;
	anchor.protectAnchor = async (at: unknown): Promise<void> => {
		p.calls.push('protectAnchor ' + String(at));
	};
	anchor.releaseFunding = async (tag: unknown): Promise<unknown> => {
		p.calls.push('releaseFunding ' + String(tag));
		return releaseFunding?.(tag);
	};
	const stores = s.wallet.stores;
	const watch =
		<A extends unknown[], V>(
			name: string,
			run: (...args: A) => Promise<V>
		): ((...args: A) => Promise<V>) =>
		async (...args: A): Promise<V> => {
			p.hook?.(name, 'before');
			const value = await run(...args);
			p.calls.push(name);
			p.hook?.(name, 'after');
			return value;
		};
	const commit = stores.commitAssetTransition!;
	stores.commitAssetTransition = watch(
		'commitAssetTransition',
		async (t: tapgarden.AssetTransition): Promise<boolean> => {
			p.transitions.push(JSON.parse(JSON.stringify(t)));
			return commit(t);
		}
	);
	const suspend = stores.suspendAssetOutputs!;
	stores.suspendAssetOutputs = watch(
		'suspendAssetOutputs',
		async (
			records: readonly tapgarden.OwnedAssetRecord[]
		): Promise<boolean> => {
			p.suspended.push(JSON.parse(JSON.stringify(records)));
			return suspend(records);
		}
	);
	stores.assets.putAsset = watch(
		'putAsset',
		stores.assets.putAsset.bind(stores.assets)
	);
	stores.proofs.putProofFile = watch(
		'putProofFile',
		stores.proofs.putProofFile.bind(stores.proofs)
	);
	const releaseAssets = stores.assets.releaseAssets?.bind(stores.assets);
	stores.assets.releaseAssets = async (tag: string): Promise<void> => {
		p.calls.push('releaseAssets ' + tag);
		await releaseAssets?.(tag);
	};
	return p;
};

/** To an asset, the taker the opener, the balances that buy exactly the giver's 600 units: no asset change (CPR:362-363). */
const ALL_UNITS = { opener: '614000000', acceptor: '386000000' };

/**
 * A plan world through retain at both sides (T3), signed at both (T4a1):
 * the taker by its own member, which answers `[]`, and the giver's record
 * and `funding` part as its member writes them (a wallet that signs is
 * T4a1's tests'). Then its candidate is broadcast and mined at the
 * binding's depth on the chain of its proofs' histories. The giver's coin
 * has a value of the attempt's own, so each world's candidate is its own
 * transaction on that shared chain.
 */
const staged = async (o: {
	toAsset: boolean;
	attempt: number;
	change?: boolean;
	takerRole?: 'opener' | 'acceptor';
}): Promise<Staged> => {
	const takerRole = o.takerRole ?? 'opener';
	const w = await conversionWorld({
		plan: true,
		toAsset: o.toAsset,
		takerRole,
		attempt: o.attempt,
		coins: [
			{
				kind: 'p2wpkh',
				value: (o.toAsset ? 50_000n : 200_000n) + 7n * BigInt(o.attempt)
			}
		],
		...(o.toAsset &&
			o.change === false && { facts: { balanceMsat: ALL_UNITS } })
	});
	const f = await finalized(w);
	const shares: [Buffer, Buffer] = [
		await w.initiator.host.signConversionExits(
			ctxOf(w.initiator),
			exitViews(w, w.initiator, f)
		),
		await w.acceptor.host.signConversionExits(
			ctxOf(w.acceptor),
			exitViews(w, w.acceptor, f)
		)
	];
	for (const s of [w.initiator, w.acceptor]) {
		const views = exitViews(w, s, f);
		const evidence = await s.host.verifyConversionExits(
			ctxOf(s),
			exitViews(w, s, f),
			[Buffer.from(shares[0]), Buffer.from(shares[1])]
		);
		await s.host.retainConversionExits(
			ctxOf(s),
			exitViews(w, s, f),
			exactOf(w, s, f, evidence, views)
		);
	}
	const digest = finalDigestOf(w, f);
	const t = fundingArgs(w, f, w.taker);
	expect(
		await w.taker.host.signConversionFunding(
			ctxOf(w.taker),
			Buffer.from(digest),
			t.unsigned,
			t.indices,
			t.prevouts
		)
	).to.deep.equal([]);
	const g = fundingArgs(w, f, w.giver);
	w.giver.store.transaction((tx) => {
		const at = conversionAttemptKey(hex(w.attempt));
		tx.put(at, JSON.stringify({ ...JSON.parse(tx.get(at)!), state: 'signed' }));
		tx.put(
			partKey(w, 'funding'),
			JSON.stringify({
				version: 1,
				finalDigest: hex(digest),
				txid: g.unsigned.getId(),
				indices: g.indices,
				stacks: g.indices.map(() => ['00'.repeat(64)])
			})
		);
	});
	for (const s of [w.giver, w.taker])
		expect(
			JSON.parse(s.conversionRows()[conversionAttemptKey(hex(w.attempt))])
		).to.include({ state: 'signed' });
	const env = o.toAsset ? w.minted.env : (await openedChannel()).env;
	const tx = proof.decodeTx(f.funding.transaction);
	const rows = w.giver.conversionRows();
	const depth = unpack<{ minimumDepth: number }>(
		unbytes(rows[partKey(w, 'binding')])
	).minimumDepth;
	expect(depth).to.equal(w.terms.lockDepth);
	const index = (
		JSON.parse(rows[partKey(w, 'final')]) as { fundingIndex: number }
	).fundingIndex;
	await env.wallet.broadcast(tx);
	const mined = await env.chain.waitForConfirmation(tx, depth);
	const change = proposalsOf(f).some((p) =>
		p.outputs.some((out) => out.role === 'asset-change')
	);
	expect(change).to.equal(o.toAsset && o.change !== false);
	return {
		w,
		f,
		giver: party(w.giver, env, tx),
		taker: party(w.taker, env, tx),
		tx,
		txid: display(proof.txid(tx)),
		index,
		digest: hex(digest),
		depth,
		block: {
			hash: display(proof.blockHash(mined.header)),
			height: mined.height
		},
		change,
		env
	};
};

const proposalsOf = (f: Finalized): ConversionProposal[] =>
	f.pair.map((raw) => JSON.parse(raw.toString('utf8')) as ConversionProposal);

type Mode = 'verify' | 'adopt' | 'reconcile';
type Confirmation = Omit<IAssetConversionFundingConfirmation, 'currentLock'>;
type Lock = (c: Confirmation) => WalletSpliceLock | undefined;
/**
 * The engine's lock in `mode` for the context it hands: before the
 * adoption (with this side's lock or the peer's when `o` says), adopted at
 * the context's block, or reconciled after it.
 */
const lockIn =
	(mode: Mode, o: { local?: boolean; peer?: boolean } = {}): Lock =>
	(c) => ({
		channelId: c.channelId,
		finalDigest: c.finalDigest,
		fundingTxid: c.fundingTxid,
		fundingOutputIndex: c.fundingOutputIndex,
		...((mode !== 'verify' || o.local) && { localBlockHash: c.blockHash }),
		...((mode !== 'verify' || o.peer) && { peerFundingTxid: c.fundingTxid }),
		adopted: mode !== 'verify',
		needsReconciliation: mode === 'reconcile'
	});
/** The context the engine hands `p`'s member, each field as `over` changes it. */
const confirmation = (
	x: Staged,
	p: Party,
	lock: Lock,
	over: Partial<Confirmation> = {}
): IAssetConversionFundingConfirmation => {
	const c: Confirmation = {
		channelId: p.s.ctx.channelId,
		finalDigest: x.digest,
		fundingTxid: x.txid,
		fundingOutputIndex: x.index,
		blockHash: x.block.hash,
		blockHeight: x.block.height,
		peer: p.s.ctx.peer,
		attempt: Buffer.from(x.w.attempt),
		direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
		...over
	};
	return { ...c, currentLock: () => lock(c) };
};
const verify = (
	x: Staged,
	p: Party,
	over: Partial<Confirmation> = {},
	lock: Lock = lockIn('verify')
): Promise<void> =>
	p.s.host.verifyConversionFunding(confirmation(x, p, lock, over));
const confirm = (
	x: Staged,
	p: Party,
	over: Partial<Confirmation> = {},
	lock: Lock = lockIn('adopt')
): Promise<void> =>
	p.s.host.confirmConversionFunding(confirmation(x, p, lock, over));
const retract = (
	x: Staged,
	p: Party,
	over: Partial<Confirmation> = {},
	lock: Lock = lockIn('reconcile')
): Promise<void> =>
	p.s.host.retractConversionFunding(confirmation(x, p, lock, over));

/** A side's conversion rows and asset records. */
const snapshot = async (
	p: Party
): Promise<{
	rows: Record<string, string>;
	assets: tapgarden.OwnedAssetRecord[];
}> => ({
	rows: p.s.conversionRows(),
	assets: JSON.parse(
		JSON.stringify(await p.s.wallet.stores.assets.listAssets())
	)
});
const byKey = (
	records: readonly tapgarden.OwnedAssetRecord[]
): Map<string, tapgarden.OwnedAssetRecord> =>
	new Map(records.map((r) => [key(r), r]));

/**
 * `call` refused with `text` and said to `onError` once, with no row,
 * record, store write, protection or release.
 */
const refuses = async (
	p: Party,
	name: string,
	call: () => Promise<unknown>,
	text: string
): Promise<void> => {
	const before = await snapshot(p);
	const calls = p.calls.length;
	const said = p.s.errors.length;
	expect(await outcome(call), name).to.equal(refused(text));
	expect(await snapshot(p), name).to.deep.equal(before);
	expect(p.calls.slice(calls), name).to.deep.equal([]);
	expect(p.s.errors.length, name).to.equal(said + 1);
	expect((p.s.errors[said] as Error).message, name).to.equal(`${R}: ${text}`);
};
/** Runs `call` with `p`'s store row `at` as `value` (undefined removes it), then puts it back. */
const withRow = async <V>(
	p: Party,
	at: string,
	value: string | undefined,
	call: () => Promise<V>
): Promise<V> => {
	const was = p.s.store.transaction((tx) => tx.get(at));
	const put = (v: string | undefined): void =>
		p.s.store.transaction((tx) =>
			v === undefined ? tx.remove(at) : tx.put(at, v)
		);
	put(value);
	try {
		return await call();
	} finally {
		put(was);
	}
};
const rowOf = (p: Party, at: string): string => p.s.conversionRows()[at];
const recordOf = (x: Staged, p: Party): Record<string, unknown> =>
	JSON.parse(rowOf(p, conversionAttemptKey(hex(x.w.attempt))));
const localOf = (x: Staged, p: Party): ConversionLocalPlan =>
	unpack<ConversionLocalPlan>(
		unbytes(rowOf(p, conversionLocalKey(hex(x.w.attempt))))
	);
const finalOf = (x: Staged, p: Party): Record<string, unknown> =>
	JSON.parse(rowOf(p, partKey(x.w, 'final')));
const exitsOf = (x: Staged, p: Party): IAssetConversionExitReceipt =>
	JSON.parse(rowOf(p, partKey(x.w, 'exits')));

interface DigestRow {
	version: 1;
	status: string;
	from?: string;
	blockHash: string;
	blockHeight: number;
	imports: tapgarden.OwnedAssetRecord[];
	spends: tapgarden.OwnedAssetRecord[];
}
const digestOf = (x: Staged, p: Party): DigestRow | undefined => {
	const raw = rowOf(p, digestKey(x.digest));
	return raw === undefined ? undefined : JSON.parse(raw);
};
const eraOf = (x: Staged, p: Party): Record<string, unknown> | undefined => {
	const raw = rowOf(p, eraKey(p.s.ctx.channelId));
	return raw === undefined ? undefined : JSON.parse(raw);
};
/** The fields of a record the tests name, without those it lacks. */
const fields = (r: tapgarden.OwnedAssetRecord): Record<string, unknown> =>
	JSON.parse(
		JSON.stringify({
			assetId: r.assetId,
			scriptKey: r.scriptKey,
			anchorOutPoint: r.anchorOutPoint,
			amount: r.amount,
			watchOnly: r.watchOnly,
			spentExternally: r.spentExternally,
			scriptKeyDescriptor: r.scriptKeyDescriptor,
			anchorKeyDescriptor: r.anchorKeyDescriptor
		})
	);
const sorted = (
	list: readonly Record<string, unknown>[]
): Record<string, unknown>[] =>
	[...list].sort((a, b) => (key(a as never) < key(b as never) ? -1 : 1));

/**
 * What `p` imports at confirm, written out from the parts and the terms:
 * to an asset the funding output under the joint script of both joint
 * keys, initiator first, holding the first commitment's units, and at the
 * giver its change of the rest of its 600 units; to bitcoin at the giver
 * one withdrawal per output and issuance at its own withdrawal keys,
 * holding all the parent's units.
 */
const expectedImports = (
	x: Staged,
	p: Party,
	spentExternally = false
): Record<string, unknown>[] => {
	const proposals = proposalsOf(x.f);
	const local = localOf(x, p);
	if (!x.w.toAsset) {
		if (p === x.taker) return [];
		const exits = exitsOf(x, p);
		const units = new Map<string, bigint>();
		for (const r of exits.withdrawals) {
			const at = r.outputIndex + '/' + r.assetId;
			units.set(at, (units.get(at) ?? 0n) + BigInt(r.units));
		}
		const parent = JSON.parse(rowOf(p, partKey(x.w, 'parent'))) as {
			units: { initiator: string; acceptor: string }[];
		};
		expect([...units.values()].reduce((a, b) => a + b, 0n)).to.equal(
			parent.units.reduce(
				(n, u) => n + BigInt(u.initiator) + BigInt(u.acceptor),
				0n
			)
		);
		return sorted(
			[...units].map(([at, amount]) => {
				const [index, assetId] = at.split('/');
				return {
					assetId,
					scriptKey: hex(ownedScript(local.withdrawalScript!)),
					anchorOutPoint: x.txid + ':' + index,
					amount: String(amount),
					watchOnly: false,
					spentExternally,
					scriptKeyDescriptor: local.withdrawalScript,
					anchorKeyDescriptor: local.withdrawalAnchor
				};
			})
		);
	}
	const joint = tapchannel.jointFundingScript(
		Buffer.from(
			proposals.find((q) => q.owner === 'initiator')!.jointKey,
			'hex'
		),
		Buffer.from(proposals.find((q) => q.owner === 'acceptor')!.jointKey, 'hex')
	).scriptKey;
	const [u] = x.w.terms.firstCommitment.units!;
	const funded = BigInt(u.opener) + BigInt(u.acceptor);
	const out: Record<string, unknown>[] = [
		{
			assetId: u.assetId,
			scriptKey: hex(joint),
			anchorOutPoint: x.txid + ':' + x.index,
			amount: String(funded),
			watchOnly: true,
			spentExternally
		}
	];
	const given = proposals.find((q) => q.role === 'giver')!;
	const change = given.outputs.find((q) => q.role === 'asset-change');
	if (change && p === x.giver) {
		const serials = [2n, ...given.outputs.map((q) => BigInt(q.serial))].sort(
			(a, b) => (a < b ? -1 : 1)
		);
		out.push({
			assetId: u.assetId,
			scriptKey: hex(ownedScript(local.changeScript!)),
			anchorOutPoint: x.txid + ':' + serials.indexOf(BigInt(change.serial)),
			amount: String(BigInt(x.w.minted.record.amount) - funded),
			watchOnly: false,
			spentExternally,
			scriptKeyDescriptor: local.changeScript,
			anchorKeyDescriptor: local.changeAnchor
		});
	}
	return sorted(out);
};
/** To bitcoin, the parent's joint records in `assets`. */
const jointOf = (
	x: Staged,
	p: Party,
	assets: readonly tapgarden.OwnedAssetRecord[]
): tapgarden.OwnedAssetRecord[] =>
	assets.filter(
		(r) =>
			r.anchorOutPoint ===
			p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex
	);

/**
 * `p` confirmed at the staged block, against its state `before` the first
 * confirm: the `digest/` row confirmed with exactly its imports and spends,
 * the era head, the record still signed, nothing else written; in the
 * store the imports live with their files at the block, the giver's
 * selected units spent to an asset, the parent's joint records spent to
 * bitcoin, and every other record as it was.
 */
const confirmedAt = async (
	x: Staged,
	p: Party,
	before: Awaited<ReturnType<typeof snapshot>>,
	era: { index: number; previous?: Record<string, unknown> } = { index: 1 }
): Promise<void> => {
	const after = await snapshot(p);
	expect(changedKeys(before.rows, after.rows)).to.deep.equal(
		[digestKey(x.digest), eraKey(p.s.ctx.channelId)].sort()
	);
	expect(recordOf(x, p)).to.include({ state: 'signed' });
	const row = digestOf(x, p)!;
	const joint = jointOf(x, p, before.assets);
	expect(row).to.deep.include({
		version: 1,
		status: 'confirmed',
		blockHash: x.block.hash,
		blockHeight: x.block.height
	});
	expect(row.from).to.equal(undefined);
	expect(sorted(row.imports.map(fields))).to.deep.equal(expectedImports(x, p));
	expect(row.spends).to.deep.equal(x.w.toAsset ? [] : joint);
	if (!x.w.toAsset) expect(joint).to.have.length.above(0);
	expect(eraOf(x, p)).to.deep.equal({
		version: 1,
		index: era.index,
		attempt: hex(x.w.attempt),
		finalDigest: x.digest,
		direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
		type: x.w.toAsset ? 'asset' : 'plain',
		channelType: x.w.terms.targetType,
		funding: { txid: x.txid, outputIndex: x.index },
		stateNumber: p.s.ctx.parent.stateNumber,
		blockHash: x.block.hash,
		blockHeight: x.block.height,
		...(era.previous && { previous: era.previous })
	});
	const was = byKey(before.assets);
	const now = byKey(after.assets);
	const imported = new Set(row.imports.map(key));
	const selected = new Set(
		x.w.toAsset && p === x.giver ? localOf(x, p).selected.map(key) : []
	);
	const spent = new Set(joint.map(key));
	for (const r of row.imports) {
		expect(fields(now.get(key(r))!)).to.deep.equal(fields(r));
		expect(now.get(key(r))!.asset).to.equal(r.asset);
		const file = await p.s.wallet.stores.proofs.getProofFile(
			r.assetId,
			r.scriptKey,
			r.anchorOutPoint
		);
		const tip = proof.fileLastProof(proof.decodeFile(file!));
		expect(
			display(proof.blockHash(tip.blockHeader)),
			'the file names the block'
		).to.equal(x.block.hash);
		expect(tip.blockHeight).to.equal(x.block.height);
	}
	expect(selected.size).to.equal(x.w.toAsset && p === x.giver ? 1 : 0);
	for (const k of selected) {
		expect(now.get(k)!.spent).to.equal(true);
		expect(now.get(k)!.reservedBy).to.equal(undefined);
	}
	for (const k of spent) expect(now.get(k)!.spentExternally).to.equal(true);
	for (const [k, r] of was)
		if (!imported.has(k) && !selected.has(k) && !spent.has(k))
			expect(now.get(k), k).to.deep.equal(r);
	for (const k of now.keys())
		expect(was.has(k) || imported.has(k), k).to.equal(true);
};

/** Runs `call` with `p`'s store ending, once, at a put `when` names: a process that ended inside that commit. */
const endingAt = async (
	p: Party,
	when: (at: string, value: string) => boolean,
	call: () => Promise<unknown>
): Promise<string> => {
	interface Tx {
		get(k: string): string | undefined;
		put(k: string, value: string): void;
		remove(k: string): void;
		keys(prefix: string): string[];
	}
	const store = p.s.store as unknown as {
		transaction<V>(run: (tx: Tx) => V): V;
	};
	const original = store.transaction;
	let armed = true;
	store.transaction = <V>(run: (tx: Tx) => V): V =>
		original.call(store, (tx: Tx) =>
			run({
				get: (k) => tx.get(k),
				put: (k, value) => {
					if (armed && when(k, value)) {
						armed = false;
						throw Error(T.ended);
					}
					tx.put(k, value);
				},
				remove: (k) => tx.remove(k),
				keys: (prefix) => tx.keys(prefix)
			})
		) as V;
	try {
		return await outcome(call);
	} finally {
		store.transaction = original;
	}
};
/** A hook that throws once at `call`'s `phase`: a process that ended there. */
const endOnce = (
	p: Party,
	call: string,
	phase: 'before' | 'after',
	also?: () => void
): void => {
	p.hook = (name, at): void => {
		if (name !== call || at !== phase) return;
		p.hook = undefined;
		also?.();
		throw Error(T.ended);
	};
};

describe('verifyConversionFunding, confirmConversionFunding and retractConversionFunding of the wallet host (#2151 T4a2)', function () {
	this.timeout(240000);

	const WORLDS = [
		{
			toAsset: true,
			change: true,
			takerRole: 'acceptor' as const,
			name: 'to an asset with a giver change, the taker the acceptor'
		},
		{
			toAsset: true,
			change: false,
			takerRole: 'opener' as const,
			name: 'to an asset without a giver change, the taker the opener'
		},
		{
			toAsset: false,
			change: false,
			takerRole: 'opener' as const,
			name: 'to bitcoin, the taker the opener'
		}
	];

	describe('V1: verify', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: passes at both sides over each lock before the adoption, asks the chain at the binding's depth, and writes nothing`, async function () {
				if (!revocable()) return this.skip();
				const x = await staged({ ...o, attempt: 0x11 + n });
				for (const p of [x.giver, x.taker]) {
					const before = await snapshot(p);
					// The lock's usual journals [] and [peer], and [local] and
					// [local, peer] after a restart.
					for (const lock of [
						lockIn('verify'),
						lockIn('verify', { peer: true }),
						lockIn('verify', { local: true }),
						lockIn('verify', { local: true, peer: true })
					])
						expect(await outcome(() => verify(x, p, {}, lock))).to.equal(
							'answered'
						);
					expect(p.depths.length).to.be.above(0);
					expect(new Set(p.depths)).to.deep.equal(new Set([x.depth]));
					expect(await snapshot(p)).to.deep.equal(before);
					expect(p.calls).to.deep.equal([]);
					expect(p.s.errors).to.deep.equal([]);
				}
			});

		it('to an asset: each refusal, with its text, nothing written', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x21 });
			const { w } = x;
			const g = x.giver;
			const t = x.taker;
			const record = recordOf(x, g);
			const at = conversionAttemptKey(hex(w.attempt));
			// The context's fields, each against the record and `final`.
			for (const [name, over] of [
				['another channel', { channelId: 'ce'.repeat(32) }],
				['another peer', { peer: t.s.ctx.peer }],
				['another direction', { direction: 'to-bitcoin' as const }],
				['another final digest', { finalDigest: 'ab'.repeat(32) }],
				['another candidate', { fundingTxid: 'ab'.repeat(32) }],
				['another output', { fundingOutputIndex: x.index + 1 }],
				['an unknown attempt', { attempt: Buffer.alloc(32, 0x77) }]
			] as const)
				await refuses(g, name, () => verify(x, g, over), T.differs);
			// The state, a missing part, an abandoned record.
			for (const state of ['retained', 'prepared'])
				await withRow(g, at, JSON.stringify({ ...record, state }), () =>
					refuses(g, state, () => verify(x, g), T.differs)
				);
			for (const part of ['funding', 'exits', 'final', 'binding'])
				await withRow(g, partKey(w, part), undefined, () =>
					refuses(g, 'no ' + part, () => verify(x, g), T.differs)
				);
			await withRow(g, partKey(w, 'funding'), '{"version":2}', () =>
				refuses(g, 'an unreadable funding part', () => verify(x, g), T.differs)
			);
			await withRow(g, partKey(w, 'exits'), '{"withdrawals":[]}', () =>
				refuses(
					g,
					'exits without their candidate',
					() => verify(x, g),
					T.differs
				)
			);
			await withRow(
				g,
				at,
				JSON.stringify({ ...record, state: 'abandoned' }),
				() => refuses(g, 'abandoned', () => verify(x, g), T.abandoned)
			);
			// The network and DF's restored mode.
			const wallet = g.s.wallet as unknown as { network: string };
			wallet.network = 'mainnet';
			await refuses(g, 'mainnet', () => verify(x, g), T.regtest);
			wallet.network = 'regtest';
			for (const [k, v] of [
				['tap/channel/v1/restored', '{}'],
				[dualRecoveryPrefix + g.s.ctx.channelId, '{}']
			])
				g.s.store.transaction((tx) => tx.put(k, v));
			await refuses(g, 'restored', () => verify(x, g), T.restored);
			g.s.store.transaction((tx) => tx.remove('tap/channel/v1/restored'));
			await verify(x, g);
			// The lock: adopted, reconciled, another candidate's, none (a stale
			// ticket), and one that goes stale while the chain is read.
			for (const [name, lock] of [
				['adopted', lockIn('adopt')],
				['reconciled', lockIn('reconcile')],
				[
					"another candidate's",
					(c: Confirmation): WalletSpliceLock => ({
						...lockIn('verify')(c)!,
						fundingOutputIndex: 9
					})
				],
				['a stale ticket', (): undefined => undefined]
			] as const) {
				const reads = g.reads;
				await refuses(g, name, () => verify(x, g, {}, lock), T.lock);
				expect(g.reads, name + ': before any chain read').to.equal(reads);
			}
			let read = 0;
			await refuses(
				g,
				'stale at its end',
				() =>
					verify(x, g, {}, (c) => (read++ ? undefined : lockIn('verify')(c))),
				T.lock
			);
			expect(read).to.equal(2);
			// The depth: one confirmation short, another block or height, and the
			// binding's depth over the terms' and the exits'.
			g.tip = x.block.height + x.depth - 2;
			await refuses(g, 'one short', () => verify(x, g), T.depth);
			g.tip = undefined;
			await refuses(
				g,
				'another block',
				() => verify(x, g, { blockHash: 'ab'.repeat(32) }),
				T.depth
			);
			await refuses(
				g,
				'another height',
				() => verify(x, g, { blockHeight: x.block.height + 1 }),
				T.depth
			);
			const binding = unpack<Record<string, unknown>>(
				unbytes(rowOf(g, partKey(w, 'binding')))
			);
			g.tip = x.block.height + x.depth - 1;
			g.depths.length = 0;
			await withRow(
				g,
				partKey(w, 'binding'),
				bytes(pack({ ...binding, minimumDepth: x.depth + 1 })),
				() => refuses(g, "the binding's depth", () => verify(x, g), T.depth)
			);
			expect(g.depths).to.deep.equal([x.depth + 1]);
			await verify(x, g);
			g.tip = undefined;
			// The change's keys at the giver are its own.
			const local = localOf(x, g);
			await withRow(
				g,
				conversionLocalKey(hex(w.attempt)),
				bytes(pack({ ...local, changeScript: local.joint })),
				() =>
					refuses(
						g,
						'a change key of another use',
						() => verify(x, g),
						T.proofs
					)
			);
			const isLocalKey = g.s.wallet.keys.isLocalKey;
			g.s.wallet.keys.isLocalKey = async (): Promise<boolean> => false;
			await refuses(g, 'change keys not local', () => verify(x, g), T.proofs);
			g.s.wallet.keys.isLocalKey = isLocalKey;
			// The proofs at both sides: a changed file, an extra one, a missing
			// one, the bundle of another attempt, and another root.
			for (const p of [g, t]) {
				const final = finalOf(x, p);
				const bundle = fundingFiles(unbytes(final.proofs as string));
				const files = bundle.files;
				expect(files).to.have.length(2);
				const funding = files.findIndex(
					(f) => proof.fileLastProof(f).inclusionProof.outputIndex === x.index
				);
				const changeFile = files[1 - funding];
				const rebundled = (list: proof.File[], id = bundle.id): string =>
					JSON.stringify({
						...final,
						proofs: bytes(encodeFundingEvidence(id, list))
					});
				const broken = files.map((f) => proof.decodeFile(proof.encodeFile(f)));
				expect(brokenWitness(broken), 'a witness to change').to.equal(true);
				for (const [name, value] of [
					['a transition witness changed', rebundled(broken)],
					[
						'the funding file another',
						rebundled([proof.decodeFile(w.minted.file), changeFile])
					],
					['an extra file', rebundled([...files, files[funding]])],
					['no change file', rebundled([files[funding]])],
					['no funding file', rebundled([changeFile])],
					['another attempt', rebundled(files, '77'.repeat(32))],
					['another root', JSON.stringify({ ...final, root: 'ab'.repeat(32) })]
				] as const)
					await withRow(p, partKey(w, 'final'), value, () =>
						refuses(p, name, () => verify(x, p), T.proofs)
					);
				await verify(x, p);
			}
			// The candidate re-mined in another block at its height after the
			// block check and before the files are moved: each file then names
			// that block, not the context's. Last, since the context's block is
			// gone after it.
			const chain = g.s.wallet.chain;
			const wait = chain.waitForConfirmation;
			let waits = 0;
			chain.waitForConfirmation = async (
				candidate,
				depth
			): ReturnType<typeof wait> => {
				// The second wait is the files' move: the block check is done.
				if (++waits === 2) x.env.chain.replace(x.tx);
				return wait(candidate, depth);
			};
			await refuses(
				g,
				'the candidate in another block',
				() => verify(x, g),
				T.proofs
			);
			chain.waitForConfirmation = wait;
			expect(waits).to.equal(2);
		});

		it('to bitcoin: each refusal at the giver and the taker, and the taker never reads the withdrawals', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x22 });
			const { w } = x;
			const g = x.giver;
			const t = x.taker;
			const exits = exitsOf(x, g);
			expect(exits.withdrawals.length).to.be.above(0);
			const r0 = exits.withdrawals[0];
			const parentFile = fundingFiles(
				unhex64(JSON.parse(rowOf(g, partKey(w, 'parent'))).fundingProofs)
			).files[0];
			const other = hex(proof.encodeFile(parentFile));
			const cases: [string, IAssetConversionExitReceipt][] = [
				[
					'units changed',
					{
						...exits,
						withdrawals: [
							{ ...r0, units: String(BigInt(r0.units) + 1n) },
							...exits.withdrawals.slice(1)
						]
					}
				],
				[
					'the file another',
					{
						...exits,
						withdrawals: [
							{ ...r0, proof: other },
							...exits.withdrawals.slice(1)
						]
					}
				],
				[
					'an extra file',
					{
						...exits,
						withdrawals: [
							...exits.withdrawals,
							{ ...r0, units: '0', proof: other }
						]
					}
				]
			];
			for (const [name, receipt] of cases)
				await withRow(g, partKey(w, 'exits'), JSON.stringify(receipt), () =>
					refuses(g, name, () => verify(x, g), T.proofs)
				);
			const local = localOf(x, g);
			await withRow(
				g,
				conversionLocalKey(hex(w.attempt)),
				bytes(pack({ ...local, withdrawalAnchor: local.joint })),
				() =>
					refuses(
						g,
						'a withdrawal key of another use',
						() => verify(x, g),
						T.proofs
					)
			);
			await withRow(
				g,
				conversionLocalKey(hex(w.attempt)),
				bytes(pack({ ...local, withdrawalScript: local.joint })),
				() =>
					refuses(
						g,
						'a withdrawal script of another use',
						() => verify(x, g),
						T.proofs
					)
			);
			const isLocalKey = g.s.wallet.keys.isLocalKey;
			g.s.wallet.keys.isLocalKey = async (): Promise<boolean> => false;
			await refuses(
				g,
				'withdrawal keys not local',
				() => verify(x, g),
				T.proofs
			);
			g.s.wallet.keys.isLocalKey = isLocalKey;
			await verify(x, g);
			// The parent's joint records at both sides: present and watch-only.
			for (const p of [g, t]) {
				const [joint] = jointOf(
					x,
					p,
					await p.s.wallet.stores.assets.listAssets()
				);
				const stores = p.s.wallet.stores;
				await stores.assets.putAsset({ ...joint, watchOnly: false });
				await refuses(
					p,
					'a joint record not watch-only',
					() => verify(x, p),
					T.proofs
				);
				await stores.assets.putAsset(joint);
				await verify(x, p);
			}
			// The taker checks inclusion and its own joint records only (Q6).
			t.tip = x.block.height + x.depth - 2;
			await refuses(t, 'one short', () => verify(x, t), T.depth);
			t.tip = undefined;
			// The block's merkle proof is the taker's only proof of inclusion
			// here: a chain that names the context's block with the branch of
			// another tree is refused.
			const chain = t.s.wallet.chain;
			const wait = chain.waitForConfirmation;
			chain.waitForConfirmation = async (
				candidate,
				depth
			): ReturnType<typeof wait> => {
				const b = await wait(candidate, depth);
				return {
					header: b.header,
					height: b.height,
					transactions: [w.parent.tx, candidate],
					txIndex: 1
				};
			};
			await refuses(t, 'another merkle tree', () => verify(x, t), T.depth);
			chain.waitForConfirmation = wait;
			await verify(x, t);
			const final = finalOf(x, t);
			await withRow(
				t,
				partKey(w, 'exits'),
				JSON.stringify({
					...exitsOf(x, t),
					withdrawals: [{ ...r0, proof: 'ff' }]
				}),
				() =>
					withRow(
						t,
						partKey(w, 'final'),
						JSON.stringify({
							...final,
							proofs: bytes(Buffer.from('not the codec'))
						}),
						async () =>
							expect(await outcome(() => verify(x, t))).to.equal('answered')
					)
			);
			// One joint record more at the parent outpoint than the parent's
			// funding proofs name there.
			const [joint] = jointOf(
				x,
				t,
				await t.s.wallet.stores.assets.listAssets()
			);
			await t.s.wallet.stores.assets.putAsset({
				...joint,
				scriptKey: '02' + '11'.repeat(32)
			});
			await refuses(t, 'a joint record more', () => verify(x, t), T.proofs);
		});
	});

	describe('C1: confirm', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: each side imports exactly its outcome at the block, with the digest/ and era/ rows, under the attempt's reservation, and releases nothing`, async function () {
				if (!revocable()) return this.skip();
				const x = await staged({ ...o, attempt: 0x31 + n });
				const tag = conversionReservation(hex(x.w.attempt));
				for (const p of [x.giver, x.taker]) {
					const before = await snapshot(p);
					const local = localOf(x, p);
					await confirm(x, p);
					await confirmedAt(x, p, before);
					const row = digestOf(x, p)!;
					const outpoints = [
						...new Set(row.imports.map((r) => r.anchorOutPoint))
					];
					// Every imported outpoint protected, and nothing released.
					expect(
						p.calls.filter((c) => c.startsWith('protectAnchor '))
					).to.deep.equal(outpoints.map((at) => 'protectAnchor ' + at));
					expect(p.calls.filter((c) => c.startsWith('release'))).to.deep.equal(
						[]
					);
					if (x.w.toAsset && p === x.taker) {
						// The taker's import: each file, then its record, and no transition.
						expect(p.transitions).to.deep.equal([]);
						expect(
							p.calls.filter((c) => !c.startsWith('protectAnchor '))
						).to.deep.equal(
							row.imports.flatMap(() => ['putProofFile', 'putAsset'])
						);
						continue;
					}
					expect(
						p.calls.filter((c) => !c.startsWith('protectAnchor '))
					).to.deep.equal(['commitAssetTransition']);
					expect(p.transitions).to.have.length(1);
					const [transition] = p.transitions;
					expect(transition.reservationId).to.equal(tag);
					expect(transition.inputs).to.deep.equal(
						JSON.parse(JSON.stringify(local.selected))
					);
					expect(transition.inputs).to.have.length(x.w.toAsset ? 1 : 0);
					expect(transition.jointInputs).to.deep.equal(row.spends);
					expect(transition.outputs.map((out) => out.record)).to.deep.equal(
						row.imports
					);
				}
			});

		it('a later conversion of the channel names the earlier one as previous, and confirm waits for the wallet lock', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x34 });
			const p = x.giver;
			const earlier = {
				version: 1,
				index: 4,
				attempt: 'e1'.repeat(32),
				finalDigest: 'e2'.repeat(32),
				direction: 'to-bitcoin',
				type: 'plain',
				channelType: '00',
				funding: { txid: 'e3'.repeat(32), outputIndex: 0 },
				stateNumber: '3',
				blockHash: 'e4'.repeat(32),
				blockHeight: 90
			};
			p.s.store.transaction((tx) =>
				tx.put(eraKey(p.s.ctx.channelId), JSON.stringify(earlier))
			);
			const before = await snapshot(p);
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			let entered!: () => void;
			const inside = new Promise<void>((resolve) => (entered = resolve));
			const holding = p.s.wallet.lock('wallet', async () => {
				entered();
				await held;
			});
			await inside;
			const confirming = confirm(x, p);
			await sleep(200);
			expect(p.reads, 'nothing read while the lock is held').to.equal(0);
			expect(digestOf(x, p)).to.equal(undefined);
			release();
			await holding;
			await confirming;
			await confirmedAt(x, p, before, {
				index: 5,
				previous: {
					index: 4,
					attempt: earlier.attempt,
					finalDigest: earlier.finalDigest
				}
			});
		});

		it("the imported records carry spentExternally as the chain reads the candidate's outputs at the checks, before the stage", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x35 });
			for (const p of [x.giver, x.taker]) {
				p.unspent = false;
				endOnce(
					p,
					p === x.giver ? 'commitAssetTransition' : 'putProofFile',
					'before'
				);
				expect(await outcome(() => confirm(x, p))).to.equal(refused(T.ended));
				const row = digestOf(x, p)!;
				expect(row.status).to.equal('staged');
				expect(sorted(row.imports.map(fields))).to.deep.equal(
					expectedImports(x, p, true)
				);
				await confirm(x, p);
				const now = byKey(await p.s.wallet.stores.assets.listAssets());
				for (const r of row.imports)
					expect(now.get(key(r))!.spentExternally).to.equal(true);
			}
		});
	});

	describe('C2: repeats and crashes', () => {
		it('a confirm under a lock not adopted on this block refuses before any chain read, and one whose lock is lost while the chain is read stages nothing', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x40 });
			for (const p of [x.giver, x.taker]) {
				for (const [name, lock] of [
					[
						'before the adoption',
						lockIn('verify', { local: true, peer: true })
					],
					['reconciled', lockIn('reconcile')],
					['a stale ticket', (): undefined => undefined],
					[
						'without the peer',
						(c: Confirmation): WalletSpliceLock => ({
							...lockIn('adopt')(c)!,
							peerFundingTxid: undefined
						})
					],
					[
						'on another block',
						(c: Confirmation): WalletSpliceLock => ({
							...lockIn('adopt')(c)!,
							localBlockHash: 'ab'.repeat(32)
						})
					]
				] as const) {
					const reads = p.reads;
					await refuses(p, name, () => confirm(x, p, {}, lock), T.lock);
					expect(p.reads, name + ': before any chain read').to.equal(reads);
				}
				let read = 0;
				await refuses(
					p,
					'lost while the chain is read',
					() =>
						confirm(x, p, {}, (c) => (read++ ? undefined : lockIn('adopt')(c))),
					T.lock
				);
				expect(read).to.equal(2);
				expect(digestOf(x, p)).to.equal(undefined);
				await confirm(x, p);
			}
		});

		it('a repeat at the same block answers before any chain read and imports nothing twice, in both directions and roles', async function () {
			if (!revocable()) return this.skip();
			for (const [n, toAsset] of [true, false].entries()) {
				const x = await staged({ toAsset, change: true, attempt: 0x41 + n });
				for (const p of [x.giver, x.taker]) {
					await confirm(x, p);
					const after = await snapshot(p);
					const reads = p.reads;
					const calls = p.calls.length;
					for (let i = 0; i < 2; i++) await confirm(x, p);
					expect(p.reads).to.equal(reads);
					expect(p.calls.length).to.equal(calls);
					expect(await snapshot(p)).to.deep.equal(after);
				}
			}
		});

		it('a confirm at another block, or after a retraction of this one, is refused with nothing imported', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x43 });
			const g = x.giver;
			const t = x.taker;
			// The taker's block was retracted before any confirm came.
			await retract(x, t);
			expect(digestOf(x, t)).to.deep.include({
				status: 'retracted',
				from: 'none'
			});
			await refuses(t, 'after a retraction', () => confirm(x, t), T.retracted);
			expect(t.reads).to.equal(0);
			// The giver confirmed; another block is refused, before any chain read.
			await confirm(x, g);
			const reads = g.reads;
			await refuses(
				g,
				'another block',
				() => confirm(x, g, { blockHash: 'ab'.repeat(32) }),
				T.otherBlock
			);
			await refuses(
				g,
				'another height',
				() => confirm(x, g, { blockHeight: x.block.height + 1 }),
				T.otherBlock
			);
			expect(g.reads).to.equal(reads);
			await retract(x, g);
			await refuses(
				g,
				'after its retraction',
				() => confirm(x, g),
				T.retracted
			);
		});

		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: a process that ends after the stage, after the asset store or after the block check is repaired by the repeat at the same block, with the same final rows`, async function () {
				if (!revocable()) return this.skip();
				for (const [n, crash] of ['stage', 'store', 'block'].entries()) {
					const x = await staged({
						toAsset,
						change: true,
						attempt: (toAsset ? 0x50 : 0x58) + n
					});
					for (const p of [x.giver, x.taker]) {
						const before = await snapshot(p);
						const write =
							toAsset && p === x.taker
								? crash === 'stage'
									? 'putProofFile'
									: 'putAsset'
								: 'commitAssetTransition';
						// After the stage the process ends before the store's write,
						// after the store right after it, after the block check inside
						// the commit that confirms.
						let ended: string;
						if (crash === 'block')
							ended = await endingAt(
								p,
								(at) => at === eraKey(p.s.ctx.channelId),
								() => confirm(x, p)
							);
						else {
							endOnce(p, write, crash === 'stage' ? 'before' : 'after');
							ended = await outcome(() => confirm(x, p));
						}
						expect(ended, crash).to.equal(refused(T.ended));
						const row = digestOf(x, p)!;
						expect(row.status, crash).to.equal('staged');
						expect(eraOf(x, p), crash).to.equal(undefined);
						const now = byKey(await p.s.wallet.stores.assets.listAssets());
						for (const r of row.imports)
							if (crash === 'stage')
								expect(now.has(key(r)), crash).to.equal(false);
							else
								expect(now.get(key(r))!.spentExternally, crash).to.equal(false);
						await confirm(x, p);
						await confirmedAt(x, p, before);
						expect(digestOf(x, p)!.imports).to.deep.equal(row.imports);
					}
				}
			});

		it('a confirm whose block or lock check fails after the asset store quarantines what it wrote, and its repeat leaves the records live', async function () {
			if (!revocable()) return this.skip();
			for (const [n, toAsset] of [true, false].entries()) {
				const x = await staged({ toAsset, change: true, attempt: 0x61 + n });
				for (const [i, p] of [x.giver, x.taker].entries()) {
					const before = await snapshot(p);
					let stale = false;
					const lock: Lock = (c) => (stale ? undefined : lockIn('adopt')(c));
					const write =
						toAsset && p === x.taker ? 'putAsset' : 'commitAssetTransition';
					// The giver's lock goes stale, the taker's block is no longer at depth.
					endOnceQuiet(p, write, () => {
						if (i === 0) stale = true;
						else p.tip = x.block.height + x.depth - 2;
					});
					expect(await outcome(() => confirm(x, p, {}, lock))).to.equal(
						refused(T.lock)
					);
					const row = digestOf(x, p)!;
					expect(row.status).to.equal('staged');
					expect(eraOf(x, p)).to.equal(undefined);
					expect(p.suspended).to.deep.equal(
						row.imports.length ? [row.imports] : []
					);
					const now = byKey(await p.s.wallet.stores.assets.listAssets());
					for (const r of row.imports)
						expect(now.get(key(r))!.spentExternally).to.equal(true);
					stale = false;
					p.tip = undefined;
					await confirm(x, p, {}, lock);
					await confirmedAt(x, p, before);
				}
			}
		});

		it("the to-asset taker's import stopped between a file and its record is repaired by the repeat", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: false, attempt: 0x63 });
			const t = x.taker;
			const before = await snapshot(t);
			endOnce(t, 'putAsset', 'before');
			expect(await outcome(() => confirm(x, t))).to.equal(refused(T.ended));
			expect(t.calls).to.include('putProofFile');
			const row = digestOf(x, t)!;
			expect(row.imports).to.have.length(1);
			const now = byKey(await t.s.wallet.stores.assets.listAssets());
			expect(now.has(key(row.imports[0]))).to.equal(false);
			await confirm(x, t);
			await confirmedAt(x, t, before);
		});

		it('an abandon that lands while confirm reads the chain is read at the stage: nothing is staged or imported', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x65 });
			for (const p of [x.giver, x.taker]) {
				const chain = p.s.wallet.chain;
				const read = chain.isAnchorUnspent;
				// The tombstone lands before abandon's first await; its release
				// waits for the wallet lock, which confirm holds.
				let abandoned: Promise<void> | undefined;
				chain.isAnchorUnspent = async (op, script): Promise<boolean> => {
					abandoned ??= p.s.host.abandonConversion(
						ctxOf(p.s),
						'abandoned at confirm'
					);
					return read(op, script);
				};
				const before = await p.s.wallet.stores.assets.listAssets();
				expect(await outcome(() => confirm(x, p))).to.equal(
					refused(T.abandoned)
				);
				chain.isAnchorUnspent = read;
				expect(abandoned).not.to.equal(undefined);
				await abandoned;
				expect(digestOf(x, p)).to.equal(undefined);
				expect(eraOf(x, p)).to.equal(undefined);
				expect(p.calls.filter((c) => !c.startsWith('release'))).to.deep.equal(
					[]
				);
				const now = byKey(await p.s.wallet.stores.assets.listAssets());
				for (const r of before) expect(now.has(key(r))).to.equal(true);
				expect(now.size).to.equal(before.length);
			}
		});

		it('a staged row whose imports differ from the records the checks make, a transition the store refuses, a present record of other asset bytes, and a wallet without atomic receipt storage are refused', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x64 });
			const g = x.giver;
			const t = x.taker;
			endOnce(g, 'commitAssetTransition', 'before');
			expect(await outcome(() => confirm(x, g))).to.equal(refused(T.ended));
			const row = digestOf(x, g)!;
			const changed = {
				...row,
				imports: row.imports.map((r, i) =>
					i ? r : { ...r, amount: String(BigInt(r.amount) + 1n) }
				)
			};
			await withRow(g, digestKey(x.digest), JSON.stringify(changed), () =>
				refuses(
					g,
					'stored imports that differ',
					() => confirm(x, g),
					T.conflicts
				)
			);
			await withRow(
				g,
				digestKey(x.digest),
				JSON.stringify({ ...row, imports: row.imports.slice(1) }),
				() =>
					refuses(
						g,
						'a stored import missing',
						() => confirm(x, g),
						T.conflicts
					)
			);
			// The giver's units no longer reserved by the attempt.
			const stores = g.s.wallet.stores;
			const selected = localOf(x, g).selected;
			await stores.assets.releaseAssets!(
				conversionReservation(hex(x.w.attempt))
			);
			g.calls.length = 0;
			expect(await outcome(() => confirm(x, g))).to.equal(refused(T.conflicts));
			expect(
				g.calls.filter((c) => !c.startsWith('protectAnchor '))
			).to.deep.equal(['commitAssetTransition']);
			expect(eraOf(x, g)).to.equal(undefined);
			expect(
				await stores.assets.reserveAssets!(
					conversionReservation(hex(x.w.attempt)),
					selected
				)
			).to.equal(true);
			// The taker holds another asset at its funding record's identity.
			const [funding] = expectedImports(x, t);
			await t.s.wallet.stores.assets.putAsset({
				...x.w.minted.record,
				assetId: funding.assetId as string,
				scriptKey: funding.scriptKey as string,
				anchorOutPoint: funding.anchorOutPoint as string,
				watchOnly: true
			});
			t.calls.length = 0;
			expect(await outcome(() => confirm(x, t))).to.equal(refused(T.proofs));
			expect(t.calls.filter((c) => c.startsWith('put'))).to.deep.equal([]);
			// Neither side's wallet can stage a receipt without both members.
			const suspend = g.s.wallet.stores.suspendAssetOutputs;
			delete (g.s.wallet.stores as { suspendAssetOutputs?: unknown })
				.suspendAssetOutputs;
			await refuses(
				g,
				'no suspendAssetOutputs',
				() => confirm(x, g),
				T.storage
			);
			g.s.wallet.stores.suspendAssetOutputs = suspend;
			await confirm(x, g);
			expect(digestOf(x, g)!.status).to.equal('confirmed');
		});
	});

	describe('R1: retract', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: after confirm, quarantines exactly what confirm imported, marks digest/ from confirmed and era/ reconciling, and deletes nothing; with the lock reconciled or answering undefined alike`, async function () {
				if (!revocable()) return this.skip();
				const x = await staged({ ...o, attempt: 0x71 + n });
				for (const [i, p] of [x.giver, x.taker].entries()) {
					await confirm(x, p);
					const before = await snapshot(p);
					const row = digestOf(x, p)!;
					const head = eraOf(x, p)!;
					// The giver's lock answers undefined (P1), the taker's is reconciled.
					await retract(
						x,
						p,
						{},
						i === 0 ? (): undefined => undefined : lockIn('reconcile')
					);
					const after = await snapshot(p);
					expect(digestOf(x, p)).to.deep.equal({
						...row,
						status: 'retracted',
						from: 'confirmed'
					});
					expect(eraOf(x, p)).to.deep.equal({ ...head, reconciling: true });
					expect(changedKeys(before.rows, after.rows)).to.deep.equal(
						[digestKey(x.digest), eraKey(p.s.ctx.channelId)].sort()
					);
					// The to-bitcoin taker imported nothing: it marks, and suspends nothing (S9).
					expect(p.suspended).to.deep.equal(
						row.imports.length ? [row.imports] : []
					);
					if (!x.w.toAsset && p === x.taker)
						expect(row.imports).to.deep.equal([]);
					const was = byKey(before.assets);
					const now = byKey(after.assets);
					expect([...now.keys()].sort()).to.deep.equal([...was.keys()].sort());
					const imported = new Set(row.imports.map(key));
					for (const [k, r] of was)
						expect(now.get(k), k).to.deep.equal(
							imported.has(k) ? { ...r, spentExternally: true } : r
						);
					expect(p.calls.filter((c) => c.startsWith('release'))).to.deep.equal(
						[]
					);
					// A repeat answers at once; another block is refused.
					const calls = p.calls.length;
					await retract(x, p);
					expect(p.calls.length).to.equal(calls);
					expect(await snapshot(p)).to.deep.equal(after);
					await refuses(
						p,
						'another block',
						() => retract(x, p, { blockHash: 'ab'.repeat(32) }),
						T.otherBlock
					);
				}
			});

		it('a defined lock that is not reconciled is refused, an undefined one is not, and only an era head that names the attempt is marked', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x74 });
			const g = x.giver;
			await confirm(x, g);
			for (const [name, lock] of [
				['adopted', lockIn('adopt')],
				['before the adoption', lockIn('verify')],
				// Reconciled by a peer lock of another candidate, never adopted (ASL:164-172).
				[
					'reconciled, never adopted',
					(c: Confirmation): WalletSpliceLock => ({
						...lockIn('verify')(c)!,
						needsReconciliation: true
					})
				],
				[
					"another candidate's",
					(c: Confirmation): WalletSpliceLock => ({
						...lockIn('reconcile')(c)!,
						fundingTxid: 'ab'.repeat(32)
					})
				]
			] as const)
				await refuses(g, name, () => retract(x, g, {}, lock), T.lock);
			// An era head that names another conversion is not marked.
			const head = { ...eraOf(x, g)!, attempt: 'e5'.repeat(32) };
			g.s.store.transaction((tx) =>
				tx.put(eraKey(g.s.ctx.channelId), JSON.stringify(head))
			);
			await retract(x, g, {}, () => undefined);
			expect(digestOf(x, g)).to.deep.include({
				status: 'retracted',
				from: 'confirmed'
			});
			expect(eraOf(x, g)).to.deep.equal(head);
		});

		it('with the record abandoned or missing, in restored mode or off regtest, a confirmed or staged row takes its own step and keeps its imports (S10)', async function () {
			if (!revocable()) return this.skip();
			const cases = [
				{ row: 'confirmed', why: 'abandoned' },
				{ row: 'confirmed', why: 'restored' },
				{ row: 'confirmed', why: 'mainnet' },
				{ row: 'staged', why: 'missing' },
				{ row: 'staged', why: 'restored' }
			] as const;
			for (const [n, c] of cases.entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x80 + n
				});
				const g = x.giver;
				if (c.row === 'confirmed') await confirm(x, g);
				else {
					// Staged with the store written: a process that ended at step 5.
					expect(
						await endingAt(
							g,
							(at) => at === eraKey(g.s.ctx.channelId),
							() => confirm(x, g)
						)
					).to.equal(refused(T.ended));
				}
				const row = digestOf(x, g)!;
				expect(row.status).to.equal(c.row);
				const at = conversionAttemptKey(hex(x.w.attempt));
				const record = recordOf(x, g);
				if (c.why === 'abandoned')
					g.s.store.transaction((tx) =>
						tx.put(at, JSON.stringify({ ...record, state: 'abandoned' }))
					);
				if (c.why === 'missing') g.s.store.transaction((tx) => tx.remove(at));
				if (c.why === 'restored')
					for (const k of [
						'tap/channel/v1/restored',
						dualRecoveryPrefix + g.s.ctx.channelId
					])
						g.s.store.transaction((tx) => tx.put(k, '{}'));
				if (c.why === 'mainnet')
					(g.s.wallet as unknown as { network: string }).network = 'mainnet';
				await retract(x, g);
				expect(digestOf(x, g), c.why).to.deep.equal({
					...row,
					status: 'retracted',
					from: c.row
				});
				expect(g.suspended, c.why).to.deep.equal([row.imports]);
				const now = byKey(await g.s.wallet.stores.assets.listAssets());
				for (const r of row.imports)
					expect(now.get(key(r))!.spentExternally, c.why).to.equal(true);
				if (c.row === 'confirmed')
					expect(eraOf(x, g)).to.deep.include({ reconciling: true });
				else expect(eraOf(x, g)).to.equal(undefined);
			}
		});

		it("a staged row with nothing written, the taker's partial import, and a process that ended between the quarantine and the mark each get their from", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x88 });
			const g = x.giver;
			const t = x.taker;
			// Nothing written: staged, then the process ended before the store.
			for (const p of [g, t]) {
				endOnce(
					p,
					p === g ? 'commitAssetTransition' : 'putProofFile',
					'before'
				);
				expect(await outcome(() => confirm(x, p))).to.equal(refused(T.ended));
			}
			const staged0 = digestOf(x, g)!;
			await retract(x, g);
			expect(digestOf(x, g)).to.deep.equal({
				...staged0,
				status: 'retracted',
				from: 'staged'
			});
			expect(g.suspended).to.deep.equal([]);
			// The taker's import stopped after one record of two: only it is quarantined.
			const y = await staged({ toAsset: true, change: true, attempt: 0x89 });
			for (const p of [y.giver, y.taker]) {
				expect(
					await endingAt(
						p,
						(at) => at === eraKey(p.s.ctx.channelId),
						() => confirm(y, p)
					)
				).to.equal(refused(T.ended));
				const row = digestOf(y, p)!;
				const unwritten = { ...row.imports[0], assetId: '99'.repeat(32) };
				p.s.store.transaction((tx) =>
					tx.put(
						digestKey(y.digest),
						JSON.stringify({ ...row, imports: [...row.imports, unwritten] })
					)
				);
			}
			const giverRow = digestOf(y, y.giver)!;
			await refuses(
				y.giver,
				"the giver's partial set",
				() => retract(y, y.giver),
				T.quarantine
			);
			expect(digestOf(y, y.giver)).to.deep.equal(giverRow);
			const takerRow = digestOf(y, y.taker)!;
			await retract(y, y.taker);
			expect(y.taker.suspended).to.deep.equal([takerRow.imports.slice(0, -1)]);
			expect(digestOf(y, y.taker)).to.deep.equal({
				...takerRow,
				status: 'retracted',
				from: 'staged'
			});
			// After confirm: a quarantine that fails leaves the row confirmed,
			// and a process that ends after the quarantine and before the mark
			// leaves it so too; each repeat quarantines, then marks.
			const z = await staged({ toAsset: true, change: true, attempt: 0x8a });
			for (const [i, p] of [z.giver, z.taker].entries()) {
				await confirm(z, p);
				const row = digestOf(z, p)!;
				if (i === 0) {
					const suspend = p.s.wallet.stores.suspendAssetOutputs!;
					p.s.wallet.stores.suspendAssetOutputs =
						async (): Promise<boolean> => {
							p.s.wallet.stores.suspendAssetOutputs = suspend;
							return false;
						};
					await refuses(
						p,
						'a quarantine that fails',
						() => retract(z, p),
						T.quarantine
					);
				} else
					expect(
						await endingAt(
							p,
							(at, value) =>
								at === digestKey(z.digest) && value.includes('"retracted"'),
							() => retract(z, p)
						)
					).to.equal(refused(T.ended));
				expect(digestOf(z, p)).to.deep.equal(row);
				expect(eraOf(z, p)).not.to.have.property('reconciling');
				await retract(z, p);
				expect(digestOf(z, p)).to.deep.equal({
					...row,
					status: 'retracted',
					from: 'confirmed'
				});
				expect(p.suspended.at(-1)).to.deep.equal(row.imports);
				const now = byKey(await p.s.wallet.stores.assets.listAssets());
				for (const r of row.imports)
					expect(now.get(key(r))!.spentExternally).to.equal(true);
			}
		});

		it('with no row, or for an attempt it cannot find, it writes the mark only', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x8b });
			for (const p of [x.giver, x.taker]) {
				const before = await snapshot(p);
				await retract(x, p);
				const mark = {
					version: 1,
					status: 'retracted',
					from: 'none',
					blockHash: x.block.hash,
					blockHeight: x.block.height,
					imports: [],
					spends: []
				};
				expect(digestOf(x, p)).to.deep.equal(mark);
				const unknown = {
					attempt: Buffer.alloc(32, 0x66),
					finalDigest: '66'.repeat(32)
				};
				await retract(x, p, unknown);
				expect(JSON.parse(rowOf(p, digestKey('66'.repeat(32))))).to.deep.equal(
					mark
				);
				const after = await snapshot(p);
				expect(changedKeys(before.rows, after.rows)).to.deep.equal(
					[digestKey(x.digest), digestKey('66'.repeat(32))].sort()
				);
				expect(after.assets).to.deep.equal(before.assets);
				expect(p.suspended).to.deep.equal([]);
				expect(p.reads).to.equal(0);
			}
			// An era head this build cannot read leaves a mark-only retraction
			// as it is: only a confirmed row's step marks, and reads, the head.
			const g = x.giver;
			const era = eraKey(g.s.ctx.channelId);
			g.s.store.transaction((tx) => tx.put(era, '{"version":2}'));
			await retract(x, g, {
				attempt: Buffer.alloc(32, 0x67),
				finalDigest: '67'.repeat(32)
			});
			expect(JSON.parse(rowOf(g, digestKey('67'.repeat(32))))).to.deep.equal({
				version: 1,
				status: 'retracted',
				from: 'none',
				blockHash: x.block.hash,
				blockHeight: x.block.height,
				imports: [],
				spends: []
			});
			expect(rowOf(g, era)).to.equal('{"version":2}');
		});
	});

	describe("E7: the contexts of the engine's own lock coordinator over its splice lock (0.47.0 to 0.47.4)", () => {
		type Coordinator = InstanceType<
			NonNullable<
				NonNullable<ReturnType<typeof internals>>['lock']
			>['ConversionLockCoordinator']
		>;
		interface Asked {
			lock: WalletSpliceLock | undefined;
			outcome?: string;
		}
		/**
		 * A coordinator of `p`'s engine over readers that hold the journal of
		 * this conversion (each `local` with its height, ACL:502-511), whose
		 * host is `p`'s three members; `adoptable` lets the record writer
		 * write the adoption.
		 */
		const coordinator = (
			x: Staged,
			p: Party,
			locks: { event: Record<string, unknown>; blockHeight?: number }[],
			o: { adopted?: boolean; adoptable?: boolean; failRetract?: number } = {}
		): {
			c: Coordinator;
			state: {
				locks: typeof locks;
				adopted: boolean;
				confirmed: boolean;
				minimumDepth: number;
				dropped: boolean;
			};
			reports: string[];
			asked: Record<'verify' | 'confirm' | 'retract', Asked[]>;
			mint(): IAssetConversionFundingConfirmation;
			entry(): { ticket: number };
		} => {
			const engine = internals()!;
			const state = {
				locks,
				adopted: !!o.adopted,
				confirmed: false,
				minimumDepth: x.depth,
				dropped: false
			};
			const reports: string[] = [];
			const asked = {
				verify: [] as Asked[],
				confirm: [] as Asked[],
				retract: [] as Asked[]
			};
			let failRetract = o.failRetract ?? 0;
			const ask =
				(
					name: 'verify' | 'confirm' | 'retract',
					member: (ctx: IAssetConversionFundingConfirmation) => Promise<void>
				) =>
				async (ctx: IAssetConversionFundingConfirmation): Promise<void> => {
					const seen: Asked = { lock: ctx.currentLock() };
					asked[name].push(seen);
					try {
						if (name === 'retract' && failRetract-- > 0)
							throw Error('refused once, as a host that lost a race would');
						await member(ctx);
						seen.outcome = 'answered';
					} catch (error) {
						seen.outcome = (error as Error).message;
						throw error;
					}
				};
			const host = {
				verifyConversionFunding: ask('verify', (ctx) =>
					p.s.host.verifyConversionFunding(ctx)
				),
				confirmConversionFunding: ask('confirm', (ctx) =>
					p.s.host.confirmConversionFunding(ctx)
				),
				retractConversionFunding: ask('retract', (ctx) =>
					p.s.host.retractConversionFunding(ctx)
				)
			};
			const readers = {
				conversionLockState: (): unknown => JSON.parse(JSON.stringify(state)),
				recordFinalConversionLock: (
					_id: string,
					_digest: string,
					event: Record<string, unknown>,
					height?: number
				): void => {
					state.locks.push({
						event,
						...(height !== undefined && { blockHeight: height })
					});
				},
				conversionTypeInput: (): unknown => ({}),
				checkFinalChannelType: (): void => undefined,
				conversionAttemptOpen: (): boolean => false,
				openConversionAttempt: (): undefined => undefined,
				closeAdoptedConversionAttempt: (): void => undefined,
				recordFinalConversionConfirmed: (): void => {
					state.confirmed = true;
				},
				conversionOfFunding: (): undefined => undefined,
				reconciledConversion: (): undefined => undefined
			};
			const storage = {
				appendFinalChannelType: (): void => {
					if (!o.adoptable) throw Error('this test writes no record');
					state.adopted = true;
				}
			};
			const c = new engine.lock!.ConversionLockCoordinator({
				storage,
				readers: (): typeof readers => readers,
				host: (): typeof host => host,
				root: (): object => ({}),
				send: (): void => undefined,
				report: (_id: string, text: string): number => reports.push(text),
				closed: (): boolean => false,
				parking: (): void => undefined,
				confirmed: (): void => undefined,
				tip: (): number => x.block.height + x.depth - 1,
				broadcast: (): void => undefined,
				reconciled: (): void => undefined
			});
			const id = p.s.ctx.channelId;
			c.register(
				id,
				{
					peer: p.s.ctx.peer,
					digest: x.digest,
					candidate: x.txid,
					fundingIndex: x.index,
					attempt: hex(x.w.attempt),
					direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin'
				},
				x.block.height + x.depth - 1
			);
			const inner = c as unknown as {
				entries: Map<string, { ticket: number }>;
				context(
					e: unknown,
					block: string,
					height: number
				): IAssetConversionFundingConfirmation;
			};
			const entry = (): { ticket: number } =>
				inner.entries.get(id + '/' + x.txid)!;
			return {
				c,
				state,
				reports,
				asked,
				entry,
				mint: () => inner.context(entry(), x.block.hash, x.block.height)
			};
		};
		const terms = (x: Staged, p: Party): Record<string, unknown> => ({
			channelId: p.s.ctx.channelId,
			txid: x.txid,
			outputIndex: x.index,
			finalDigest: x.digest,
			minimumDepth: x.depth
		});
		const identity = (x: Staged, p: Party): Record<string, unknown> => ({
			channelId: p.s.ctx.channelId,
			finalDigest: x.digest,
			fundingTxid: x.txid,
			fundingOutputIndex: x.index
		});
		/** The candidate on `block` at the lock depth, as the inclusion lookup proves it. */
		const prove =
			(x: Staged, block = x.block.hash) =>
			async (): Promise<unknown> => ({
				txid: x.txid,
				blockHash: block,
				confirmations: x.depth
			});

		for (const [n, toAsset] of [true, false].entries())
			it(`${toAsset ? 'to an asset with a giver change' : 'to bitcoin'}: verify takes each journal before the adoption, confirm local, peer, adopt and retract a reconciled one; each mode refuses the others and a stale ticket refuses verify and confirm; after a reconcile on another block and a retract that throws, the next context answers undefined and the host quarantines and marks`, async function () {
				const engine = internals();
				if (!engine?.lock || !revocable()) return this.skip();
				const x = await staged({ toAsset, change: true, attempt: 0x91 + n });
				const tip = x.block.height + x.depth - 1;
				for (const p of [x.giver, x.taker]) {
					const id = p.s.ctx.channelId;
					const local = {
						event: {
							kind: 'local',
							blockHash: x.block.hash,
							terms: terms(x, p)
						},
						blockHeight: x.block.height
					};
					const peer = { event: { kind: 'peer', terms: terms(x, p) } };
					// Verify over each journal before the adoption: [] and [peer] as
					// usual, [local] and [local, peer] after a restart.
					for (const [name, locks, shape] of [
						['[]', [], {}],
						['[peer]', [peer], { peerFundingTxid: x.txid }],
						['[local]', [local], { localBlockHash: x.block.hash }],
						[
							'[local, peer]',
							[local, peer],
							{ localBlockHash: x.block.hash, peerFundingTxid: x.txid }
						]
					] as const) {
						const k = coordinator(x, p, JSON.parse(JSON.stringify(locks)));
						await k.c.observe(
							id,
							x.txid,
							x.block.height,
							prove(x),
							() => true,
							tip
						);
						expect(k.asked.verify, name).to.deep.equal([
							{
								lock: {
									...identity(x, p),
									...shape,
									adopted: false,
									needsReconciliation: false
								},
								outcome: 'answered'
							}
						]);
						expect(
							k.reports.filter((r) =>
								r.startsWith('Asset conversion host verify failed')
							),
							name
						).to.deep.equal([]);
						expect(
							k.state.locks.filter((l) => l.event.kind === 'local'),
							name
						).to.have.length(1);
					}
					expect(digestOf(x, p)).to.equal(undefined);
					// The coordinator from the first observation through the adoption.
					const k = coordinator(x, p, [], { adoptable: true, failRetract: 1 });
					await k.c.observe(
						id,
						x.txid,
						x.block.height,
						prove(x),
						() => true,
						tip
					);
					expect(k.asked.verify.map((a) => a.outcome)).to.deep.equal([
						'answered'
					]);
					expect(k.state.locks.map((l) => l.event.kind)).to.deep.equal([
						'local'
					]);
					// Before the adoption: verify takes it, confirm and retract refuse,
					// and a stale ticket refuses verify.
					const answers = async (
						ctx: IAssetConversionFundingConfirmation
					): Promise<string[]> => [
						await outcome(() => p.s.host.verifyConversionFunding(ctx)),
						await outcome(() => p.s.host.confirmConversionFunding(ctx)),
						await outcome(() => p.s.host.retractConversionFunding(ctx))
					];
					expect(await answers(k.mint())).to.deep.equal([
						'answered',
						refused(T.lock),
						refused(T.lock)
					]);
					let stale = k.mint();
					k.entry().ticket++;
					expect(
						await outcome(() => p.s.host.verifyConversionFunding(stale))
					).to.equal(refused(T.lock));
					// The peer locks: the next observation adopts, and the coordinator
					// asks the host to confirm at our lock's block.
					expect(k.c.peerLocked(id, p.s.ctx.peer, x.txid)).to.equal(true);
					await until(() => k.state.confirmed);
					expect(k.asked.confirm).to.deep.equal([
						{
							lock: {
								...identity(x, p),
								localBlockHash: x.block.hash,
								peerFundingTxid: x.txid,
								adopted: true,
								needsReconciliation: false
							},
							outcome: 'answered'
						}
					]);
					expect(k.state.locks.map((l) => l.event.kind)).to.deep.equal([
						'local',
						'peer'
					]);
					expect(digestOf(x, p)!.status).to.equal('confirmed');
					// Adopted: verify and retract refuse, confirm answers; a stale
					// ticket refuses confirm.
					const confirmedRows = p.s.conversionRows();
					expect(await answers(k.mint())).to.deep.equal([
						refused(T.lock),
						'answered',
						refused(T.lock)
					]);
					stale = k.mint();
					k.entry().ticket++;
					expect(
						await outcome(() => p.s.host.confirmConversionFunding(stale))
					).to.equal(refused(T.lock));
					expect(p.s.conversionRows()).to.deep.equal(confirmedRows);
					// P1: the candidate on another block writes reconcile; the first
					// retract throws; the sample that wrote it is past its tip at the
					// next observation, whose retract context answers undefined.
					let fresh = true;
					await k.c.observe(
						id,
						x.txid,
						x.block.height,
						prove(x, '2b'.repeat(32)),
						() => fresh,
						tip + 1
					);
					await until(
						() =>
							k.asked.retract.length === 1 &&
							k.asked.retract[0].outcome !== undefined
					);
					expect(k.state.locks.map((l) => l.event.kind)).to.deep.equal([
						'local',
						'peer',
						'reconcile'
					]);
					expect(k.asked.retract[0].lock).to.deep.equal({
						...identity(x, p),
						localBlockHash: x.block.hash,
						peerFundingTxid: x.txid,
						adopted: true,
						needsReconciliation: true
					});
					expect(digestOf(x, p)!.status).to.equal('confirmed');
					fresh = false;
					await k.c.observe(
						id,
						x.txid,
						x.block.height,
						prove(x, '2b'.repeat(32)),
						() => true,
						tip + 2
					);
					await until(
						() =>
							k.asked.retract.length === 2 &&
							k.asked.retract[1].outcome !== undefined
					);
					expect(k.asked.retract[1]).to.deep.equal({
						lock: undefined,
						outcome: 'answered'
					});
					const row = digestOf(x, p)!;
					expect(row).to.deep.include({
						status: 'retracted',
						from: 'confirmed'
					});
					expect(eraOf(x, p)).to.deep.include({ reconciling: true });
					expect(p.suspended).to.deep.equal(
						row.imports.length ? [row.imports] : []
					);
					const now = byKey(await p.s.wallet.stores.assets.listAssets());
					for (const r of row.imports)
						expect(now.get(key(r))!.spentExternally).to.equal(true);
					// At a start, reconciled: verify and confirm refuse, retract answers.
					const restarted = coordinator(
						x,
						p,
						[local, peer, { event: { kind: 'reconcile', terms: terms(x, p) } }],
						{ adopted: true }
					);
					expect(restarted.mint().currentLock()).to.deep.include({
						adopted: true,
						needsReconciliation: true
					});
					expect(await answers(restarted.mint())).to.deep.equal([
						refused(T.lock),
						refused(T.lock),
						'answered'
					]);
				}
			});
	});

	describe('E8: the splice lock writes reconcile after an adoption on another block, never a second local (0.47.0 to 0.47.4)', () => {
		it('one adopted block per digest: an anchor on another block, or none, after adopt writes reconcile once, and nothing follows it', async function () {
			const engine = internals();
			if (!engine?.lock) return this.skip();
			const hash = (c: string): string => c.repeat(64);
			const terms = {
				channelId: hash('a'),
				txid: hash('b'),
				outputIndex: 0,
				finalDigest: hash('c'),
				minimumDepth: 3
			};
			for (const second of [
				{ txid: terms.txid, blockHash: hash('2'), confirmations: 3 },
				null
			]) {
				const events: Record<string, unknown>[] = [];
				const lock = new engine.lock.AssetSpliceLock(
					terms,
					{
						read: (): Record<string, unknown>[] => events,
						append: (event, expected): void => {
							if (events.length !== expected) throw Error('history changed');
							events.push(event);
						}
					},
					async () => undefined
				);
				await lock.peerLocked(terms.txid);
				await lock.observe({
					txid: terms.txid,
					blockHash: hash('1'),
					confirmations: 3
				});
				expect(events.map((e) => e.kind)).to.deep.equal([
					'peer',
					'local',
					'adopt'
				]);
				await lock.observe(second);
				for (const anchor of [
					{ txid: terms.txid, blockHash: hash('2'), confirmations: 9 },
					{ txid: terms.txid, blockHash: hash('1'), confirmations: 9 },
					null
				])
					await lock.observe(anchor);
				await lock.peerLocked(terms.txid);
				expect(events.map((e) => e.kind)).to.deep.equal([
					'peer',
					'local',
					'adopt',
					'reconcile'
				]);
				expect(events.filter((e) => e.kind === 'local')).to.have.length(1);
				expect(lock.state()).to.deep.equal({
					localLocked: true,
					peerLocked: true,
					adopted: true,
					needsReconciliation: true
				});
			}
		});
	});
});

/** A hook that runs `then` once after `call` wrote, and lets the member go on. */
function endOnceQuiet(p: Party, call: string, then: () => void): void {
	p.hook = (name, at): void => {
		if (name !== call || at !== 'after') return;
		p.hook = undefined;
		then();
	};
}

/** A hex string as bytes. */
function unhex64(value: string): Buffer {
	return Buffer.from(value, 'hex');
}

/**
 * Changes one byte of a transition witness in `files`' last proofs, the
 * split root's when the asset is a split: the asset leaf still commits
 * (version 1 commits no witness), and the file no longer verifies.
 */
function brokenWitness(files: proof.File[]): boolean {
	for (const file of files) {
		const last = proof.fileLastProof(file);
		const witnesses = [
			...last.asset.prevWitnesses,
			...last.asset.prevWitnesses.flatMap(
				(w) => w.splitCommitment?.rootAsset.prevWitnesses ?? []
			)
		];
		const w = witnesses.find((v) => v.txWitness?.length);
		if (!w) continue;
		const item = Buffer.from(w.txWitness[0]);
		item[0] ^= 1;
		w.txWitness[0] = item;
		proof.replaceProofAt(file, file.proofs.length - 1, last);
		return true;
	}
	return false;
}
