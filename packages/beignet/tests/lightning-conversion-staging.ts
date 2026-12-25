import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { proof, tapfreighter, tapgarden } from 'ts-tap';
import type { ConversionProposal } from '../src/lightning-conversion-propose';
import { conversionAttemptKey } from '../src/lightning-dual-conversion-store';
import {
	hex,
	point,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type { WalletSpliceLock } from '../src/lightning-dual-splice-adoption';
import type {
	IAssetConversionContext,
	IAssetConversionFundingConfirmation
} from '../src/lightning-engine';
import {
	conversionWorld,
	exactOf,
	exitViews,
	finalDigestOf,
	finalized,
	openedChannel,
	type ConvertedParent,
	type Finalized,
	type World,
	type WorldSide
} from './lightning-conversion-world';

/*
 * T4a2's chain staging, shared by the lock members' tests (#2151 T4a2), the
 * revert's (T4b2) and the late settle's (T4b3): moved here from
 * lightning-conversion-funding-lock.test.ts unchanged but for `export`, and
 * since given each read's name and the party's status and height reads
 * (T4b3). Two hosts whose attempt is signed (T4a1) and whose candidate is
 * mined at its lock depth on the chain its proofs' histories are on, each
 * side's chain and wallet watched, and the contexts the engine's lock hands
 * the three lock members.
 */

export const display = (hash: Buffer): string =>
	hex(Buffer.from(hash).reverse());
export const ctxOf = (s: WorldSide): IAssetConversionContext => ({
	...s.ctx,
	attempt: Buffer.from(s.ctx.attempt),
	parent: { ...s.ctx.parent }
});
export const partKey = (w: World, name: string): string =>
	conversionAttemptKey(hex(w.attempt)) + '/' + name;

/** A side of a staged world, its chain and wallet watched. */
export interface Party {
	s: WorldSide;
	/** The depth of every chain wait, in order. */
	depths: number[];
	/** Chain reads: waits, header checks, tip, unspent, status and height reads. */
	reads: number;
	/**
	 * Each chain read by its name, in order (#2151 T4b3): `wait`, `header`,
	 * `tip`, `unspent`, `status` or `height`.
	 */
	log: string[];
	/** What `transactionStatus` answers for the candidate, when set; the chain's own otherwise. */
	status?: 'confirmed' | 'unconfirmed' | 'absent';
	/** What `txBlockHeight` answers for the candidate, when set; the chain's own otherwise. */
	height?: number;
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
export interface Staged {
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
export const fundingArgs = (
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
export type Chain = World['minted']['env'];

/**
 * Watches `s`'s chain and wallet: the chain's waits, header checks and tip
 * go to the shared chain, the candidate's outputs read unspent unless the
 * party says, and the store's writes and the wallet's protections and
 * releases are recorded, each write with the party's hook around it. A
 * transaction's status and height (#2151 T4b3) are the shared chain's, a
 * height once it is mined there, unless the party says for the candidate.
 */
export const party = (s: WorldSide, env: Chain, tx: proof.MsgTx): Party => {
	const p: Party = {
		s,
		depths: [],
		reads: 0,
		log: [],
		calls: [],
		transitions: [],
		suspended: [],
		unspent: true
	};
	const read = (name: string): void => {
		p.reads++;
		p.log.push(name);
	};
	const chain = s.wallet.chain as unknown as Record<string, unknown>;
	const before = s.wallet.chain.isAnchorUnspent.bind(s.wallet.chain);
	const id = proof.txid(tx);
	Object.assign(chain, {
		waitForConfirmation: async (
			t: proof.MsgTx,
			depth: number
		): ReturnType<typeof env.chain.waitForConfirmation> => {
			read('wait');
			p.depths.push(depth);
			return env.chain.waitForConfirmation(t, depth);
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
			return p.tip ?? env.chain.currentHeight();
		},
		isAnchorUnspent: async (
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean> => {
			read('unspent');
			return op.hash.equals(id)
				? p.unspent && !!tx.txOut[op.index]?.pkScript.equals(script)
				: before(op, script);
		},
		transactionStatus: async (
			txid: Buffer,
			script: Buffer
		): Promise<'confirmed' | 'unconfirmed' | 'absent'> => {
			read('status');
			if (txid.equals(id)) {
				if (!tx.txOut.some((o) => o.pkScript.equals(script))) return 'absent';
				if (p.status) return p.status;
			}
			try {
				await env.chain.txBlockHeight(txid);
				return 'confirmed';
			} catch {
				return env.wallet.broadcasts.some((t) => proof.txid(t).equals(txid))
					? 'unconfirmed'
					: 'absent';
			}
		},
		txBlockHeight: async (txid: Buffer): Promise<number> => {
			read('height');
			if (txid.equals(id) && p.height !== undefined) return p.height;
			return env.chain.txBlockHeight(txid);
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

/**
 * A freighter over `p`'s wallet (#240): its asset and proof stores, keys
 * and chain, with empty parcel and receive stores where the wallet has none.
 */
export const freighterOf = (p: Party): tapfreighter.Freighter => {
	const stores = p.s.wallet.stores;
	const empty = tapfreighter.memoryFreighterStores();
	return new tapfreighter.Freighter({
		keyRing: p.s.wallet.keys,
		signer: p.s.wallet.keys,
		wallet: p.s.wallet.anchor,
		chain: p.s.wallet.chain,
		stores: {
			...stores,
			parcels: stores.parcels ?? empty.parcels,
			receives: stores.receives ?? empty.receives
		},
		network: 'regtest'
	} as tapfreighter.FreighterConfig);
};

/**
 * To an asset, the taker the opener, the balances that buy exactly the
 * giver's 600 units above the taker's keep, its room for ten asset payments
 * included (TF2): no asset change (CPR:362-363).
 */
export const ALL_UNITS = { opener: '617594000', acceptor: '382406000' };

/**
 * A plan world through retain at both sides (T3), signed at both (T4a1):
 * the taker by its own member, which answers `[]`, and the giver's record
 * and `funding` part as its member writes them (a wallet that signs is
 * T4a1's tests'). Then its candidate is broadcast and mined at the
 * binding's depth on the chain of its proofs' histories. The giver's coin
 * has a value of the attempt's own, so each world's candidate is its own
 * transaction on that shared chain.
 */
export const staged = async (o: {
	toAsset: boolean;
	attempt: number;
	change?: boolean;
	takerRole?: 'opener' | 'acceptor';
	/** To an asset (#2151 T5b4b): the parent's state N, the world's 7 when left out. */
	parentState?: string;
	/**
	 * To bitcoin (#2151 T5b4c): a converted era as the parent, its
	 * candidate mined on `env`, the chain the era's histories are on.
	 */
	converted?: ConvertedParent & { env: Chain };
	/**
	 * Called with the world at two steps (#2151 T7b), for a copy of what a
	 * device holds there: `'verified'` once both hosts verified the terms,
	 * before the proposals and so before the giver's reservation, and
	 * `'prepared'` once both plans are finalized, before the exits and so
	 * before the final digest.
	 */
	at?: (step: 'verified' | 'prepared', w: World) => void | Promise<void>;
}): Promise<Staged> => {
	const takerRole = o.takerRole ?? 'opener';
	const w = await conversionWorld({
		plan: true,
		toAsset: o.toAsset,
		takerRole,
		attempt: o.attempt,
		...(o.parentState !== undefined && { parentState: o.parentState }),
		...(o.converted && { converted: o.converted }),
		coins: [
			{
				kind: 'p2wpkh',
				value: (o.toAsset ? 50_000n : 200_000n) + 7n * BigInt(o.attempt)
			}
		],
		...(o.toAsset &&
			o.change === false && { facts: { balanceMsat: ALL_UNITS } })
	});
	await o.at?.('verified', w);
	const f = await finalized(w);
	await o.at?.('prepared', w);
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
	const env =
		o.converted?.env ??
		(o.toAsset ? w.minted.env : (await openedChannel()).env);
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

export const proposalsOf = (f: Finalized): ConversionProposal[] =>
	f.pair.map((raw) => JSON.parse(raw.toString('utf8')) as ConversionProposal);

export type Mode = 'verify' | 'adopt' | 'reconcile';
export type Confirmation = Omit<
	IAssetConversionFundingConfirmation,
	'currentLock'
>;
export type Lock = (c: Confirmation) => WalletSpliceLock | undefined;
/**
 * The engine's lock in `mode` for the context it hands: before the
 * adoption (with this side's lock or the peer's when `o` says), adopted at
 * the context's block, or reconciled after it.
 */
export const lockIn =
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
export const confirmation = (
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
export const verify = (
	x: Staged,
	p: Party,
	over: Partial<Confirmation> = {},
	lock: Lock = lockIn('verify')
): Promise<void> =>
	p.s.host.verifyConversionFunding(confirmation(x, p, lock, over));
export const confirm = (
	x: Staged,
	p: Party,
	over: Partial<Confirmation> = {},
	lock: Lock = lockIn('adopt')
): Promise<void> =>
	p.s.host.confirmConversionFunding(confirmation(x, p, lock, over));
export const retract = (
	x: Staged,
	p: Party,
	over: Partial<Confirmation> = {},
	lock: Lock = lockIn('reconcile')
): Promise<void> =>
	p.s.host.retractConversionFunding(confirmation(x, p, lock, over));
