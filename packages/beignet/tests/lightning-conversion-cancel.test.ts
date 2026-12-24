import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	createMemoryStorage,
	EAddressType,
	err,
	Network,
	ok,
	Wallet,
	type IGetTransactions,
	type TTxDetails
} from 'beignet';
import * as native from 'beignet/lightning';
import {
	address,
	crypto as bitcoinCrypto,
	initEccLib,
	networks,
	payments,
	Transaction
} from 'bitcoinjs-lib';
import net from 'net';
import tls from 'tls';
import { proof, type TapError } from 'ts-tap';
import {
	BeignetKeys,
	BeignetWallet,
	MemoryKeyIndexStore,
	unwrap
} from '../src';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionNamespace,
	conversionReleaseKey
} from '../src/lightning-dual-conversion-store';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	hex,
	point,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionCancel,
	IAssetConversionCancelSigned,
	IAssetNode
} from '../src/lightning-engine';
import {
	bip86,
	conversionWorld,
	exactOf,
	exitViews,
	type CoinSpec,
	type Finalized,
	type World,
	type WorldCoin,
	type WorldOptions,
	type WorldSide
} from './lightning-conversion-world';
import { internals } from './lightning-engine-internals';
import {
	COINS,
	ctxOf,
	display,
	highS,
	retained,
	sign,
	signingWallet,
	validStack,
	type FundingArgs,
	type Retained,
	type Signing
} from './lightning-conversion-signing';

// An engine resolved outside the checkout brings its own bitcoinjs-lib.
initEccLib(ecc);

/*
 * signConversionCancel of #2151 T4b1 (contract v1.2) over a released,
 * signed attempt in each direction and role: the giver's bitcoin-only
 * cancel of its reserved coins, with confirmed wallet coins added only
 * when they fall short (K1), its replay and re-sign (K2), each refusal
 * (K3), the releases of the cancel tag (K4), the answer before `start()`
 * (K5) and, on 0.47.0 and 0.47.4, the engine's own cancel context and
 * checkedCancel over the host's answer (E10).
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Invalid asset conversion context',
	abandoned: 'Asset conversion attempt was abandoned',
	digest: 'Unreadable asset conversion digest',
	differs: 'Asset conversion cancel differs from the attempt',
	taker: 'Asset conversion taker has no input to cancel',
	confirmed: 'Asset conversion cancel comes after its funding confirmed',
	wallet:
		"Asset conversion cancel needs the wallet's coins, reservations and sparse signing",
	noCoin: 'Asset conversion cancel has no reserved coin',
	reservation: 'Asset conversion cancel reservation was lost',
	evicts:
		"Asset conversion cancel would evict a spend of the candidate's change",
	fee: 'Asset conversion cancel cannot pay its fee',
	signature: 'Asset conversion cancel signature is invalid',
	notReady:
		'ERR_BEIGNET_LN_NOT_READY asset channels have not started on this wallet'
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
/** The engine's surfaces name the conversion from 0.47.0. */
const named = (surface: string): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;
const partKey = (w: World, name: string): string =>
	conversionAttemptKey(hex(w.attempt)) + '/' + name;
/** The cancel's tag, written out: its prefix is not `dual-conversion/`. */
const cancelTag = (w: World): string =>
	'dual-conversion-cancel/' + hex(w.attempt);
const recordKey = (w: World): string => conversionAttemptKey(hex(w.attempt));
const sumOf = (values: readonly bigint[]): bigint =>
	values.reduce((n, v) => n + v, 0n);
const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));
/** The keys whose rows differ between two listings. */
const changedKeys = (
	before: Record<string, string>,
	after: Record<string, string>
): string[] =>
	[...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((k) => before[k] !== after[k])
		.sort();
/** The candidate's own fee: every prevout less its outputs. */
const ownFee = (a: FundingArgs): bigint =>
	sumOf(a.prevouts.values) - sumOf(a.unsigned.outs.map((o) => BigInt(o.value)));
/**
 * To an asset, by the taker's opening role, the balances that buy exactly
 * the giver's 600 units above the taker's keep, its room for ten asset
 * payments included (TF2): no asset change.
 */
const ALL_UNITS = {
	opener: { opener: '617594000', acceptor: '382406000' },
	acceptor: { opener: '383450000', acceptor: '616550000' }
};
/** The x-only form a BIP 86 key is spent under. */
const xOnly = (key: Buffer): Buffer =>
	Buffer.concat([Buffer.of(2), key.subarray(-32)]);

/** A world whose attempt is signed at both sides (T4a1), and the coins its giver's wallet holds since. */
interface Signed extends Retained {
	/** Coins added to the giver's wallet after its proposal: none of the candidate's. */
	spares: (WorldCoin & { path: string })[];
}

/**
 * A plan world through retain (T3) and sign (T4a1) at both sides, its
 * giver's wallet T4a1's signing one over `coins`, then `spares` added to
 * that wallet: the attempt is `signed`, its candidate released.
 */
const signedAttempt = async (
	o: Omit<WorldOptions, 'plan' | 'coins'>,
	coins: readonly CoinSpec[] = COINS,
	spares: readonly CoinSpec[] = []
): Promise<Signed> => {
	const v = await retained(o, coins);
	await sign(v.giver);
	expect(await sign(v.taker)).to.deep.equal([]);
	for (const s of [v.w.giver, v.w.taker])
		expect(JSON.parse(s.conversionRows()[recordKey(v.w)])).to.include({
			state: 'signed'
		});
	return { ...v, spares: spares.map((spec) => v.signing.addCoin(spec)) };
};

/**
 * The engine's cancel context for the giver of `v`, written out: the
 * candidate unsigned, every one of the giver's inputs (anchors and coins)
 * at its prevout, the candidate's own fee, at 1,000 sat/kw by the operator,
 * each field as `o` changes it.
 */
const contextOf = (
	v: Retained,
	o: Partial<IAssetConversionCancel> = {}
): IAssetConversionCancel => {
	const a = v.giver.args;
	const unsigned = Transaction.fromBuffer(a.unsigned.toBuffer());
	return {
		channelId: v.giver.s.ctx.channelId,
		peer: v.giver.s.ctx.peer,
		attempt: Buffer.from(v.w.attempt),
		direction: v.w.toAsset ? 'to-asset' : 'to-bitcoin',
		finalDigest: hex(a.finalDigest),
		candidateTxid: unsigned.getId(),
		unsigned,
		inputs: a.indices.map((n) => ({
			inputIndex: n,
			txid: display(unsigned.ins[n].hash),
			vout: unsigned.ins[n].index,
			script: Buffer.from(a.prevouts.scripts[n]),
			value: a.prevouts.values[n]
		})),
		candidateFeeSats: ownFee(a),
		feeratePerKw: 1_000,
		cause: 'operator',
		...o
	};
};
const cancel = (
	v: Retained,
	o: Partial<IAssetConversionCancel> = {}
): Promise<IAssetConversionCancelSigned> =>
	v.giver.s.host.signConversionCancel(contextOf(v, o));

/** The giver's plain coins of the candidate, in its order: what every cancel spends. */
const reservedOf = (v: Retained): WorldCoin[] => {
	const a = v.giver.args;
	return a.indices.flatMap((n) => {
		const coin = v.signing.coins.find(
			(c) => c.outpoint === point(a.unsigned.ins[n])
		);
		return coin ? [coin] : [];
	});
};
/** The coins frozen under `tag`, sorted. */
const frozenUnder = (v: Retained, tag: string): string[] =>
	[...v.giver.s.funding.frozen]
		.filter(([, owner]) => owner === tag)
		.map(([op]) => op)
		.sort();
const freezes = (v: Retained): Record<string, string> =>
	Object.fromEntries(v.giver.s.funding.frozen);

/**
 * T2's `W` over a cancel, written out: its unsigned size times 4, 2 for
 * the marker and flag, 108 for each P2WPKH input and 66 for each P2TR one.
 */
const worstWeight = (scripts: readonly Buffer[], output: Buffer): number => {
	const n = scripts.length;
	const size = 4 + 1 + 41 * n + 1 + 8 + 1 + output.length + 4;
	return (
		4 * size +
		2 +
		scripts.reduce((w, s) => w + (s.length === 22 && s[0] === 0 ? 108 : 66), 0)
	);
};
/** The smallest fee of the engine's three floors at `weight`, written out (ACT:2583-2612). */
const floorFee = (ctx: IAssetConversionCancel, weight: number): bigint => {
	const vsize = BigInt(Math.ceil(weight / 4));
	const candidate = BigInt(ctx.unsigned.virtualSize());
	const fees = [
		ctx.candidateFeeSats + vsize,
		BigInt(Math.ceil((ctx.feeratePerKw * weight) / 1000)),
		(ctx.candidateFeeSats * vsize) / candidate + 1n
	];
	return fees.reduce((a, b) => (a > b ? a : b));
};
/** The three floors at a signed cancel's own weight and vsize. */
const floorsHold = (
	ctx: IAssetConversionCancel,
	tx: Transaction,
	fee: bigint
): boolean => {
	const vsize = BigInt(tx.virtualSize());
	return (
		fee >= ctx.candidateFeeSats + vsize &&
		fee >= BigInt(Math.ceil((ctx.feeratePerKw * tx.weight()) / 1000)) &&
		fee * BigInt(ctx.unsigned.virtualSize()) > ctx.candidateFeeSats * vsize
	);
};

/**
 * K1's pins of one answer: every reserved coin then exactly `added`, no
 * anchor and no shared input; one output at `output` (the wallet's own
 * BIP 86 key unless given); version 2, locktime 0 and final sequences;
 * the fee the three floors give at the worst-case weight, which still
 * holds at the signed weight; every stack valid against its prevout; the
 * part exactly the answer; the store's diff the part alone and the
 * freezes' the added coins alone, under the cancel tag.
 */
const checkCancel = (
	v: Retained,
	ctx: IAssetConversionCancel,
	answer: IAssetConversionCancelSigned,
	added: readonly WorldCoin[],
	before: { rows: Record<string, string>; frozen: Record<string, string> },
	o: {
		/** The output script, the wallet's own BIP 86 key's when left out. */
		output?: Buffer;
		/** The coins this call froze, `added` when left out: a re-sign keeps its own. */
		fresh?: readonly WorldCoin[];
	} = {}
): void => {
	const output = o.output ?? bip86(xOnly(v.giver.s.funding.key));
	const fresh = o.fresh ?? added;
	const tx = answer.transaction;
	const spends = [...reservedOf(v), ...added];
	expect(spends.length, 'a reserved coin').to.be.greaterThan(added.length);
	expect(tx.ins.map((i) => point(i))).to.deep.equal(
		spends.map((c) => c.outpoint)
	);
	// No anchor and no shared input, nor any other input of the candidate.
	const candidate = ctx.unsigned.ins.map((i) => point(i));
	const reserved = new Set(reservedOf(v).map((c) => c.outpoint));
	for (const op of candidate)
		if (!reserved.has(op))
			expect(tx.ins.map((i) => point(i))).not.to.include(op);
	if (v.w.toAsset)
		expect(tx.ins.map((i) => point(i))).not.to.include(
			v.w.minted.record.anchorOutPoint
		);
	expect(tx.version).to.equal(2);
	expect(tx.locktime).to.equal(0);
	expect(tx.ins.map((i) => i.sequence)).to.deep.equal(
		spends.map(() => 0xffffffff)
	);
	expect(tx.outs).to.have.length(1);
	expect(tx.outs[0].script).to.deep.equal(output);
	expect(answer.prevouts.scripts).to.deep.equal(spends.map((c) => c.script));
	expect(answer.prevouts.values).to.deep.equal(spends.map((c) => c.value));
	const fee = sumOf(spends.map((c) => c.value)) - BigInt(tx.outs[0].value);
	expect(fee).to.equal(
		floorFee(
			ctx,
			worstWeight(
				spends.map((c) => c.script),
				output
			)
		)
	);
	expect(floorsHold(ctx, tx, fee), 'the floors at the signed weight').to.equal(
		true
	);
	expect(BigInt(tx.outs[0].value) >= 330n).to.equal(true);
	const args = { unsigned: tx, prevouts: answer.prevouts } as FundingArgs;
	const engine = internals();
	for (const [n, input] of tx.ins.entries()) {
		expect(validStack(args, n, input.witness), `input ${n}`).to.equal(true);
		if (engine?.funding)
			expect(
				engine.funding.validateFundingWitness(
					tx,
					n,
					input.witness,
					answer.prevouts
				),
				`input ${n}`
			).to.equal(null);
	}
	// The part is exactly the answer, and the only row written.
	const after = v.giver.s.conversionRows();
	expect(changedKeys(before.rows, after)).to.deep.equal([
		partKey(v.w, 'cancel')
	]);
	expect(after[partKey(v.w, 'cancel')]).to.equal(
		JSON.stringify({
			version: 1,
			finalDigest: ctx.finalDigest,
			txid: tx.getId(),
			transaction: tx.toHex(),
			scripts: spends.map((c) => hex(c.script)),
			values: spends.map((c) => String(c.value)),
			fee: String(fee),
			feeratePerKw: ctx.feeratePerKw,
			candidateFeeSats: String(ctx.candidateFeeSats),
			cause: ctx.cause,
			output: hex(output),
			added: added.map((c) => c.outpoint)
		})
	);
	// The added coins alone are frozen, under the cancel tag.
	expect(changedKeys(before.frozen, freezes(v))).to.deep.equal(
		fresh.map((c) => c.outpoint).sort()
	);
	expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal(
		added.map((c) => c.outpoint).sort()
	);
};
const snapshot = (
	v: Retained
): { rows: Record<string, string>; frozen: Record<string, string> } => ({
	rows: v.giver.s.conversionRows(),
	frozen: freezes(v)
});

/**
 * `call` refused with `text` and said to `onError` once, with no row
 * written, no freeze changed and the wallet asked to sign `signings` times.
 */
const refuses = async (
	v: Retained,
	call: () => Promise<unknown>,
	text: string,
	label?: string,
	/** How many times the wallet was asked to sign: a refusal of its stacks follows one. */
	signings = 0
): Promise<void> => {
	const before = snapshot(v);
	const said = v.giver.s.errors.length;
	const asked = v.signing.asked;
	expect(await outcome(call), label).to.equal(refused(text));
	expect(v.giver.s.conversionRows(), label).to.deep.equal(before.rows);
	expect(freezes(v), label).to.deep.equal(before.frozen);
	expect(v.signing.asked, label).to.equal(asked + signings);
	expect(v.giver.s.errors.length - said, label).to.equal(1);
	expect((v.giver.s.errors[said] as Error).message, label).to.equal(
		R + ': ' + text
	);
};

/** A second host over `s`'s store, as the next process makes it: linked, no wallet attached. */
const nextHost = (s: WorldSide): DualConversionHost => {
	const host = new DualConversionHost(s.store, { feerateMarginPerKw: 250 });
	const node = {
		listChannels: (): unknown[] => [],
		getAuxiliaryChannelInfo: (): undefined => undefined
	} as unknown as IAssetNode;
	host.link({ quotes: s.book, node: () => node, now: () => s.clock.now });
	return host;
};
/** The giver's chain made one that sees the candidate's change: its status and its spender. */
const changeChain = (
	v: Retained,
	status: () => Promise<'confirmed' | 'unconfirmed' | 'absent'>,
	spender: () => Promise<
		{ transaction: proof.MsgTx; height: number } | undefined
	>
): { asked: string[] } => {
	const asked: string[] = [];
	const chain = v.giver.s.wallet.chain as unknown as Record<string, unknown>;
	chain.transactionStatus = async (
		txid: Buffer,
		script: Buffer
	): Promise<'confirmed' | 'unconfirmed' | 'absent'> => {
		asked.push('status ' + display(txid) + ' ' + hex(script));
		return status();
	};
	chain.spender = async (op: {
		hash: Buffer;
		index: number;
	}): Promise<{ transaction: proof.MsgTx; height: number } | undefined> => {
		asked.push('spender ' + point(op));
		return spender();
	};
	return { asked };
};
/** The candidate's bitcoin change of the giver: its index and script. */
const changeOf = (v: Retained): { index: number; script: Buffer } => {
	const me = v.giver.s.ctx.isInitiator ? 0 : 1;
	const proposal = JSON.parse(v.f.pair[me].toString('utf8')) as {
		outputs: { role: string; script?: string; sats: string }[];
	};
	const change = proposal.outputs.find((o) => o.role === 'bitcoin')!;
	const script = Buffer.from(change.script!, 'hex');
	return {
		index: v.giver.args.unsigned.outs.findIndex((o) => o.script.equals(script)),
		script
	};
};
/** A transaction that spends the candidate's change: a wallet send, or the recorded child. */
const changeSpend = (v: Retained, value = 1_000): Transaction => {
	const change = changeOf(v);
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(v.giver.args.unsigned.getHash(), change.index, 0xfffffffd);
	tx.addOutput(
		payments.p2wpkh({
			pubkey: Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 9), true)!)
		}).output!,
		value
	);
	tx.setWitness(0, [Buffer.alloc(64)]);
	return tx;
};

describe('signConversionCancel of the wallet host (#2151 T4b1)', function () {
	this.timeout(180000);

	describe('K1: the giver cancels', () => {
		for (const toAsset of [true, false])
			for (const takerRole of ['opener', 'acceptor'] as const)
				it(`${toAsset ? 'to an asset' : 'to bitcoin'}, the taker the ${takerRole}: its reserved coins alone when they suffice, one output to its wallet, version 2, locktime 0, final sequences, the floors' fee at the worst-case weight, every stack valid, the part exactly the answer, and nothing else written or frozen`, async function () {
					if (!revocable()) return this.skip();
					const v = await signedAttempt(
						{ toAsset, takerRole, attempt: toAsset ? 0x10 : 0x11 },
						COINS,
						// A spare coin the wallet holds, which a sufficient cancel never takes.
						[{ kind: 'p2tr', value: 900_000n }]
					);
					expect(reservedOf(v)).to.have.length(2);
					for (const feeratePerKw of [1_000, 250_000]) {
						const ctx = contextOf(v, { feeratePerKw });
						const before = snapshot(v);
						const asked = v.signing.asked;
						const answer = await v.giver.s.host.signConversionCancel(ctx);
						checkCancel(v, ctx, answer, [], before);
						// Signed once, under the wallet lock, over every input at once.
						expect(v.signing.asked).to.equal(asked + 1);
						expect(v.signing.locked[v.signing.locked.length - 1]).to.equal(
							true
						);
						expect(v.signing.signed[v.signing.signed.length - 1]).to.deep.equal(
							[0, 1]
						);
					}
					// The conversion's own freeze is as the proposal left it.
					expect(frozenUnder(v, v.w.tag)).to.deep.equal(
						reservedOf(v)
							.map((c) => c.outpoint)
							.sort()
					);
				});

		const short: {
			label: string;
			toAsset: boolean;
			change: boolean;
			coin: bigint;
			spares: CoinSpec[];
			feeratePerKw: number;
			/** The spares the cancel adds, by index, in input order. */
			added: number[];
			/** With a recorded child: the candidate's fee and its child's together. */
			child?: bigint;
		}[] = [
			{
				label:
					'to an asset with no asset change and a small X: the two largest spares, the fewest that pay, at 20,000 sat/kw',
				toAsset: true,
				change: false,
				coin: 1_200n,
				spares: [
					{ kind: 'p2wpkh', value: 3_000n },
					{ kind: 'p2tr', value: 12_000n },
					{ kind: 'p2wpkh', value: 10_000n }
				],
				feeratePerKw: 20_000,
				added: [1, 2]
			},
			{
				label:
					'to an asset with an asset change and a coin its change barely covers (the folded change cannot be made here, the minted anchor holding 65,000 sats): one spare at 20,000 sat/kw',
				toAsset: true,
				change: true,
				coin: 2_500n,
				spares: [{ kind: 'p2wpkh', value: 50_000n }],
				feeratePerKw: 20_000,
				added: [0]
			},
			{
				label:
					'to bitcoin with a small coin at 250,000 sat/kw (S2): the largest spare alone',
				toAsset: false,
				change: true,
				coin: 5_000n,
				spares: [
					{ kind: 'p2wpkh', value: 30_000n },
					{ kind: 'p2tr', value: 400_000n }
				],
				feeratePerKw: 250_000,
				added: [1]
			},
			{
				label:
					'to an asset with no asset change and a recorded child of 5,000 sats with the candidate, the cancel wider than the candidate so the feerate floor binds: both spares at 1 sat/kw',
				toAsset: true,
				change: false,
				coin: 1_200n,
				spares: [
					{ kind: 'p2wpkh', value: 4_000n },
					{ kind: 'p2wpkh', value: 3_000n }
				],
				feeratePerKw: 1,
				added: [0, 1],
				child: 5_000n
			}
		];
		for (const row of short)
			for (const takerRole of ['opener', 'acceptor'] as const)
				it(`${row.label}, the taker the ${takerRole}: confirmed wallet coins added when the reserved coins fall short, frozen under the cancel tag before the signature`, async function () {
					if (!revocable()) return this.skip();
					const v = await signedAttempt(
						{
							toAsset: row.toAsset,
							takerRole,
							attempt:
								0x20 +
								short.indexOf(row) * 2 +
								(takerRole === 'opener' ? 0 : 1),
							...(!row.change && {
								facts: { balanceMsat: ALL_UNITS[takerRole] }
							})
						},
						[{ kind: 'p2wpkh', value: row.coin }],
						row.spares
					);
					expect(reservedOf(v)).to.have.length(1);
					const me = v.giver.s.ctx.isInitiator ? 0 : 1;
					const outputs = (
						JSON.parse(v.f.pair[me].toString('utf8')) as {
							outputs: { role: string }[];
						}
					).outputs.map((o) => o.role);
					expect(outputs.includes('asset-change')).to.equal(
						row.toAsset && row.change
					);
					// The reserved coin alone cannot pay at this target.
					const ctx = contextOf(v, {
						feeratePerKw: row.feeratePerKw,
						...(row.child && {
							child: changeSpend(v),
							candidateFeeSats: row.child
						})
					});
					const alone = worstWeight(
						reservedOf(v).map((c) => c.script),
						bip86(xOnly(v.giver.s.funding.key))
					);
					expect(row.coin - floorFee(ctx, alone) < 330n).to.equal(true);
					const before = snapshot(v);
					let frozenAtSign: string[] | undefined;
					const signed = v.giver.s.wallet.anchor.signTransferInputs!;
					v.giver.s.wallet.anchor.signTransferInputs = async (
						...args: Parameters<typeof signed>
					): ReturnType<typeof signed> => {
						frozenAtSign = frozenUnder(v, cancelTag(v.w));
						return signed(...args);
					};
					const answer = await v.giver.s.host.signConversionCancel(ctx);
					const added = row.added.map((i) => v.spares[i]);
					checkCancel(v, ctx, answer, added, before);
					if (row.child) {
						// The feerate floor, above the relay floor at the worst-case weight.
						const fee =
							sumOf(answer.prevouts.values) -
							BigInt(answer.transaction.outs[0].value);
						const worst = worstWeight(
							answer.prevouts.scripts,
							answer.transaction.outs[0].script
						);
						expect(
							fee > ctx.candidateFeeSats + BigInt(Math.ceil(worst / 4))
						).to.equal(true);
					}
					expect(frozenAtSign, 'frozen before the signature').to.deep.equal(
						added.map((c) => c.outpoint).sort()
					);
					expect(
						v.signing.calls.filter((c) => c === 'reserveSpliceBitcoin')
					).to.have.length(1);
				});

		it("to bitcoin through Beignet's own wallet over an offline Wallet: the coin its fundTransfer reserved and, short at 250,000 sat/kw, a confirmed coin its walletCoins lists, reserved by its reserveSpliceBitcoin and signed by its signTransferInputs", async function () {
			if (!revocable()) return this.skip();
			let wallet: Wallet | undefined;
			try {
				let addSpares: (() => Promise<[WorldCoin, WorldCoin]>) | undefined;
				const v = await retained(
					{ toAsset: false, attempt: 0x30 },
					[],
					async (w) => {
						const made = await offlineWallet(w);
						wallet = made.wallet;
						addSpares = made.addSpares;
						return undefined as unknown as Signing;
					}
				);
				await sign(v.giver);
				await sign(v.taker);
				const [spare, protectedCoin] = await addSpares!();
				const anchor = v.giver.s.wallet.anchor as BeignetWallet;
				// The larger coin is an anchor's to the wallet: frozen by its own tag.
				await anchor.protectAnchor(protectedCoin.outpoint);
				const listed = await anchor.walletCoins();
				expect(
					listed.map((c) => [
						c.txid + ':' + c.vout,
						hex(c.script),
						c.value,
						c.height,
						c.frozen
					])
				).to.deep.equal([
					[
						v.giver.s.funding.coins[0].outpoint,
						hex(spare.script),
						20_000n,
						1,
						v.w.tag
					],
					[spare.outpoint, hex(spare.script), 400_000n, 1, undefined],
					[protectedCoin.outpoint, hex(spare.script), 900_000n, 1, 'other']
				]);
				const ctx = contextOf(v, { feeratePerKw: 250_000 });
				const rows = v.giver.s.conversionRows();
				const answer = await v.giver.s.host.signConversionCancel(ctx);
				const tx = answer.transaction;
				expect(tx.ins.map((i) => point(i))).to.deep.equal([
					v.giver.s.funding.coins[0].outpoint,
					spare.outpoint
				]);
				expect(tx.version).to.equal(2);
				expect(tx.locktime).to.equal(0);
				expect(tx.ins.map((i) => i.sequence)).to.deep.equal([
					0xffffffff, 0xffffffff
				]);
				// Its own taproot key's output, as the candidate's change is paid.
				const key = await anchor.taprootInternalKey();
				expect(tx.outs.map((o) => hex(o.script))).to.deep.equal([
					hex(bip86(xOnly(key)))
				]);
				const fee = sumOf(answer.prevouts.values) - BigInt(tx.outs[0].value);
				expect(fee).to.equal(
					floorFee(ctx, worstWeight(answer.prevouts.scripts, tx.outs[0].script))
				);
				expect(floorsHold(ctx, tx, fee)).to.equal(true);
				const args = { unsigned: tx, prevouts: answer.prevouts } as FundingArgs;
				for (const [n, input] of tx.ins.entries())
					expect(validStack(args, n, input.witness), `input ${n}`).to.equal(
						true
					);
				expect(changedKeys(rows, v.giver.s.conversionRows())).to.deep.equal([
					partKey(v.w, 'cancel')
				]);
				// The spare frozen under the cancel tag, the coin under the attempt's.
				expect(
					wallet!
						.listFrozenUtxos()
						.map((u) => [u.tx_hash + ':' + u.tx_pos, u.freezeTag])
						.sort()
				).to.deep.equal(
					[
						[v.giver.s.funding.coins[0].outpoint, 'ts-tap-fee:' + v.w.tag],
						[spare.outpoint, 'ts-tap-fee:' + cancelTag(v.w)],
						[protectedCoin.outpoint, 'ts-tap-anchor']
					].sort()
				);
				expect((await anchor.walletCoins()).map((c) => c.frozen)).to.deep.equal(
					[v.w.tag, cancelTag(v.w), 'other']
				);
				// A replay byte for byte, through its walletCoins and the chain.
				const again = await v.giver.s.host.signConversionCancel(
					contextOf(v, { feeratePerKw: 250_000 })
				);
				expect(again.transaction.toHex()).to.equal(tx.toHex());
			} finally {
				await wallet?.stop();
			}
		});
	});

	describe('K2: the replay and the re-sign', () => {
		/**
		 * A world short at every target (to an asset, no asset change, one
		 * 1,200-sat coin) with three spares, and a wallet whose taproot key
		 * is fresh at each ask, so a re-sign that took a new script shows.
		 */
		const shortWorld = async (attempt: number): Promise<Signed> => {
			const v = await signedAttempt(
				{
					toAsset: true,
					takerRole: 'opener',
					attempt,
					facts: { balanceMsat: ALL_UNITS.opener }
				},
				[{ kind: 'p2wpkh', value: 1_200n }],
				[
					{ kind: 'p2tr', value: 60_000n },
					{ kind: 'p2wpkh', value: 40_000n },
					{ kind: 'p2wpkh', value: 30_000n }
				]
			);
			let n = 0;
			v.giver.s.wallet.anchor.taprootInternalKey = async (): Promise<Buffer> =>
				Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 0x60 + n++), true)!);
			return v;
		};
		const outputOf = (a: IAssetConversionCancelSigned): Buffer =>
			Buffer.from(a.transaction.outs[0].script);

		it('a re-ask with the same context answers byte for byte and writes nothing; a higher target or a recorded child removes the part and signs again over the same coins and output script, freezing nothing new', async function () {
			if (!revocable()) return this.skip();
			const v = await shortWorld(0x40);
			const [a] = v.spares;
			const first = contextOf(v);
			let before = snapshot(v);
			const answer = await cancel(v);
			checkCancel(v, first, answer, [a], before, { output: outputOf(answer) });
			const script = outputOf(answer);
			// The replay: the stored bytes and prevouts, with nothing signed,
			// reserved or written.
			before = snapshot(v);
			const asked = v.signing.asked;
			const calls = v.signing.calls.length;
			const replay = await cancel(v);
			expect(replay.transaction.toHex()).to.equal(answer.transaction.toHex());
			expect(replay.prevouts).to.deep.equal(answer.prevouts);
			expect(snapshot(v)).to.deep.equal(before);
			expect(v.signing.asked).to.equal(asked);
			expect(v.signing.calls).to.have.length(calls);
			// A larger coin the wallet holds since, which largest first would
			// take: a re-sign takes the removed part's coin first (rule 3).
			v.signing.addCoin({ kind: 'p2wpkh', value: 500_000n });
			// A higher target: signed again over the same coins, to the same script.
			for (const o of [
				{ feeratePerKw: 20_000 },
				{
					feeratePerKw: 20_000,
					child: changeSpend(v),
					// A fee the stored answer does not beat.
					candidateFeeSats: ownFee(v.giver.args) + 20_000n
				}
			] as Partial<IAssetConversionCancel>[]) {
				before = snapshot(v);
				const ctx = contextOf(v, o);
				const again = await v.giver.s.host.signConversionCancel(ctx);
				expect(v.signing.asked).to.be.greaterThan(asked);
				checkCancel(v, ctx, again, [a], before, { output: script, fresh: [] });
				expect(again.transaction.toHex()).not.to.equal(
					answer.transaction.toHex()
				);
			}
		});

		it('a re-sign whose reserveSpliceBitcoin fails leaves no part and nothing under the cancel tag; the next ask signs over other coins once a stored coin was spent', async function () {
			if (!revocable()) return this.skip();
			const v = await shortWorld(0x41);
			const [a, b] = v.spares;
			await cancel(v);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([a.outpoint]);
			// 90,000 sat/kw needs the second coin, which the wallet refuses.
			v.signing.refuseReserve = Error(
				'Splice Bitcoin input was reserved elsewhere'
			);
			expect(await outcome(() => cancel(v, { feeratePerKw: 90_000 }))).to.equal(
				refused('Splice Bitcoin input was reserved elsewhere')
			);
			v.signing.refuseReserve = undefined;
			expect(v.giver.s.conversionRows()).not.to.have.property(
				partKey(v.w, 'cancel')
			);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([]);
			// Meanwhile a wallet send spends the coin the removed part named.
			v.giver.s.funding.spent.add(a.outpoint);
			const ctx = contextOf(v);
			const before = snapshot(v);
			const answer = await v.giver.s.host.signConversionCancel(ctx);
			checkCancel(v, ctx, answer, [b], before, { output: outputOf(answer) });
		});

		it("a replay whose stored coin is no longer frozen under the cancel tag, or reads spent, signs again; one after a wallet send spent the candidate's change is refused and keeps the part", async function () {
			if (!revocable()) return this.skip();
			const v = await shortWorld(0x42);
			const [a, b] = v.spares;
			const first = await cancel(v);
			const script = outputOf(first);
			// Unfrozen: signed again, the coin taken and frozen again, and the
			// same bytes, since its coins, script and fee are the same.
			v.giver.s.funding.frozen.delete(a.outpoint);
			let asked = v.signing.asked;
			const part = v.giver.s.conversionRows()[partKey(v.w, 'cancel')];
			const again = await cancel(v);
			expect(v.signing.asked).to.equal(asked + 1);
			expect(again.transaction.toHex()).to.equal(first.transaction.toHex());
			expect(v.giver.s.conversionRows()[partKey(v.w, 'cancel')]).to.equal(part);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([a.outpoint]);
			// Spent: signed again over the next coin.
			v.giver.s.funding.spent.add(a.outpoint);
			asked = v.signing.asked;
			const other = await cancel(v);
			expect(v.signing.asked).to.equal(asked + 1);
			// The spent coin is released; the next coin frozen in its place.
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([b.outpoint]);
			expect(other.transaction.ins.map((i) => point(i))).to.deep.equal([
				reservedOf(v)[0].outpoint,
				b.outpoint
			]);
			expect(outputOf(other)).to.deep.equal(script);
			// A wallet send of the candidate's change: refused, the part kept.
			const send = changeSpend(v);
			const chain = changeChain(
				v,
				async () => 'unconfirmed',
				async () => ({
					transaction: proof.decodeTx(send.toBuffer()),
					height: 0
				})
			);
			const kept = v.giver.s.conversionRows()[partKey(v.w, 'cancel')];
			await refuses(v, () => cancel(v), T.evicts);
			expect(v.giver.s.conversionRows()[partKey(v.w, 'cancel')]).to.equal(kept);
			const change = changeOf(v);
			expect(chain.asked).to.deep.equal([
				'status ' + v.giver.args.unsigned.getId() + ' ' + hex(change.script),
				'spender ' + v.giver.args.unsigned.getId() + ':' + change.index
			]);
		});
	});

	describe('K3: each refusal, with its text, nothing written and nothing left frozen that the call froze', () => {
		it('every context field (feeratePerKw 0, 1.5 and 250,001 refused, 1 and 250 signed), each state, a missing or abandoned record, and the taker before any wallet read', async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt({ toAsset: true, attempt: 0x50 });
			const host = v.giver.s.host;
			const base = contextOf(v);
			const input = base.inputs[1];
			const inputs = (
				o: Partial<IAssetConversionCancel['inputs'][number]>
			): IAssetConversionCancel['inputs'] => [
				base.inputs[0],
				{ ...input, ...o },
				...base.inputs.slice(2)
			];
			const bad: [string, Partial<IAssetConversionCancel>][] = [
				['channelId short', { channelId: 'cd'.repeat(31) }],
				['channelId upper', { channelId: base.channelId.toUpperCase() }],
				[
					'channelId array',
					{ channelId: [base.channelId] as unknown as string }
				],
				['peer short', { peer: base.peer.slice(2) }],
				['peer upper', { peer: base.peer.toUpperCase() }],
				['attempt 31', { attempt: Buffer.alloc(31) }],
				['attempt bytes', { attempt: new Uint8Array(base.attempt) as Buffer }],
				['direction to-plain', { direction: 'to-plain' as 'to-asset' }],
				['finalDigest short', { finalDigest: base.finalDigest.slice(2) }],
				['finalDigest upper', { finalDigest: base.finalDigest.toUpperCase() }],
				['candidateTxid short', { candidateTxid: base.candidateTxid.slice(2) }],
				['unsigned not a transaction', { unsigned: {} as Transaction }],
				[
					'unsigned unreadable',
					{
						unsigned: {
							toBuffer: () => Buffer.alloc(3)
						} as unknown as Transaction
					}
				],
				['inputs empty', { inputs: [] }],
				['inputs not a list', { inputs: 'inputs' as never }],
				['inputIndex negative', { inputs: inputs({ inputIndex: -1 }) }],
				['inputIndex fractional', { inputs: inputs({ inputIndex: 1.5 }) }],
				['txid short', { inputs: inputs({ txid: input.txid.slice(2) }) }],
				['vout negative', { inputs: inputs({ vout: -1 }) }],
				['vout fractional', { inputs: inputs({ vout: 0.5 }) }],
				[
					'script hex',
					{ inputs: inputs({ script: hex(input.script) as unknown as Buffer }) }
				],
				[
					'value a number',
					{ inputs: inputs({ value: 1200 as unknown as bigint }) }
				],
				['value negative', { inputs: inputs({ value: -1n }) }],
				[
					'candidateFeeSats a number',
					{ candidateFeeSats: 1520 as unknown as bigint }
				],
				['candidateFeeSats negative', { candidateFeeSats: -1n }],
				['feeratePerKw 0', { feeratePerKw: 0 }],
				['feeratePerKw 1.5', { feeratePerKw: 1.5 }],
				['feeratePerKw 250,001', { feeratePerKw: 250_001 }],
				[
					'feeratePerKw a string',
					{ feeratePerKw: '1000' as unknown as number }
				],
				['cause', { cause: 'peer' as 'operator' }],
				['child not a transaction', { child: {} as Transaction }]
			];
			for (const [label, o] of bad)
				await refuses(
					v,
					() => host.signConversionCancel({ ...contextOf(v), ...o }),
					T.context,
					label
				);
			// The engine's lowest targets sign: 1 and a 1 sat/vB estimate's 250
			// (M2), the second the first's answer, which meets it.
			const lowest = contextOf(v, { feeratePerKw: 1 });
			const before = snapshot(v);
			const signed = await host.signConversionCancel(lowest);
			checkCancel(v, lowest, signed, [], before);
			const estimate = contextOf(v, { feeratePerKw: 250 });
			const replay = await host.signConversionCancel(estimate);
			expect(replay.transaction.toHex()).to.equal(signed.transaction.toHex());
			expect(
				floorsHold(
					estimate,
					replay.transaction,
					sumOf(replay.prevouts.values) -
						BigInt(replay.transaction.outs[0].value)
				)
			).to.equal(true);
			// Each state but signed, a missing record, another channel, peer or
			// direction: the differs text; an abandoned record its own.
			const record = JSON.parse(v.giver.s.conversionRows()[recordKey(v.w)]);
			const put = (row: Record<string, unknown>): void =>
				v.giver.s.store.transaction((tx) =>
					tx.put(recordKey(v.w), JSON.stringify(row))
				);
			for (const state of ['verified', 'proposed', 'prepared', 'retained']) {
				put({ ...record, state });
				await refuses(
					v,
					() => cancel(v, { feeratePerKw: 2_000 }),
					T.differs,
					state
				);
			}
			put({ ...record, state: 'abandoned', reason: 'x' });
			await refuses(v, () => cancel(v, { feeratePerKw: 2_000 }), T.abandoned);
			put(record);
			for (const [label, o] of [
				['missing', { attempt: Buffer.alloc(32, 0xee) }],
				['channel', { channelId: 'ef'.repeat(32) }],
				['peer', { peer: '02' + '11'.repeat(32) }],
				['direction', { direction: 'to-bitcoin' }]
			] as [string, Partial<IAssetConversionCancel>][])
				await refuses(
					v,
					() => cancel(v, { feeratePerKw: 2_000, ...o }),
					T.differs,
					label
				);
			// The taker refuses before it reads its wallet.
			const t = v.taker.s;
			const read: string[] = [];
			const watch = <V extends object>(name: string, target: V): V =>
				new Proxy(target, {
					get: (o, key, r): unknown => {
						read.push(name + '.' + String(key));
						return Reflect.get(o, key, r);
					}
				});
			const wallet = t.wallet as unknown as Record<string, object>;
			const [anchor, chain] = [wallet.anchor, wallet.chain];
			wallet.anchor = watch('anchor', anchor);
			wallet.chain = watch('chain', chain);
			const rows = t.conversionRows();
			expect(
				await outcome(() =>
					t.host.signConversionCancel({
						...contextOf(v),
						channelId: t.ctx.channelId,
						peer: t.ctx.peer
					})
				)
			).to.equal(refused(T.taker));
			wallet.anchor = anchor;
			wallet.chain = chain;
			expect(read).to.deep.equal([]);
			expect(t.conversionRows()).to.deep.equal(rows);
		});

		it("a digest/ row of each status and an unreadable one; the frozen funding in every field; the candidate's fee", async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt({ toAsset: true, attempt: 0x51 });
			const digestKey =
				conversionNamespace + 'digest/' + hex(v.giver.args.finalDigest);
			const row = {
				blockHash: 'ab'.repeat(32),
				blockHeight: 120,
				imports: [],
				spends: []
			};
			for (const [status, raw] of [
				['staged', JSON.stringify({ version: 1, status: 'staged', ...row })],
				[
					'confirmed',
					JSON.stringify({ version: 1, status: 'confirmed', ...row })
				],
				[
					'retracted',
					JSON.stringify({
						version: 1,
						status: 'retracted',
						from: 'none',
						...row
					})
				],
				['unreadable', JSON.stringify({ version: 2, status: 'staged', ...row })]
			]) {
				v.giver.s.store.transaction((tx) => tx.put(digestKey, raw));
				await refuses(
					v,
					() => cancel(v),
					status === 'unreadable' ? T.digest : T.confirmed,
					status
				);
				v.giver.s.store.transaction((tx) => tx.remove(digestKey));
			}
			const base = contextOf(v);
			const changed = (edit: (tx: Transaction) => void): Transaction => {
				const tx = Transaction.fromBuffer(base.unsigned.toBuffer());
				edit(tx);
				return tx;
			};
			const [i0, i1, i2] = base.inputs;
			const mismatches: [string, Partial<IAssetConversionCancel>][] = [
				['unsigned version', { unsigned: changed((tx) => (tx.version = 3)) }],
				['unsigned locktime', { unsigned: changed((tx) => (tx.locktime = 1)) }],
				[
					'unsigned sequence',
					{ unsigned: changed((tx) => (tx.ins[0].sequence = 0xffffffff)) }
				],
				[
					'unsigned output',
					{ unsigned: changed((tx) => (tx.outs[1].value += 1)) }
				],
				[
					'unsigned witness',
					{ unsigned: changed((tx) => tx.setWitness(1, [Buffer.alloc(64)])) }
				],
				['candidateTxid', { candidateTxid: 'ab'.repeat(32) }],
				[
					'inputIndex',
					{ inputs: [{ ...i0, inputIndex: i0.inputIndex + 1 }, i1, i2] }
				],
				['txid', { inputs: [i0, { ...i1, txid: 'ab'.repeat(32) }, i2] }],
				['vout', { inputs: [i0, { ...i1, vout: i1.vout + 1 }, i2] }],
				['script', { inputs: [i0, { ...i1, script: i2.script }, i2] }],
				['value', { inputs: [i0, i1, { ...i2, value: i2.value + 1n }] }],
				['order', { inputs: [i0, i2, i1] }],
				['one fewer', { inputs: [i0, i1] }],
				['one more', { inputs: [i0, i1, i2, i2] }],
				['the anchor left out', { inputs: [i1, i2] }],
				[
					'candidateFeeSats below',
					{ candidateFeeSats: base.candidateFeeSats - 1n }
				],
				[
					'candidateFeeSats above without a child',
					{ candidateFeeSats: base.candidateFeeSats + 1n }
				]
			];
			for (const [label, o] of mismatches)
				await refuses(v, () => cancel(v, o), T.differs, label);
			// With a recorded child its fee is counted too: above is right.
			const ctx = contextOf(v, {
				child: changeSpend(v),
				candidateFeeSats: base.candidateFeeSats + 1n
			});
			const before = snapshot(v);
			checkCancel(
				v,
				ctx,
				await v.giver.s.host.signConversionCancel(ctx),
				[],
				before
			);
		});

		it("each missing wallet member; a reserved coin unfrozen or frozen under another tag; the wallet's own refusal; and no reserved coin", async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt({ toAsset: false, attempt: 0x52 });
			const anchor = v.giver.s.wallet.anchor as unknown as Record<
				string,
				unknown
			>;
			for (const member of [
				'walletCoins',
				'reserveSpliceBitcoin',
				'signTransferInputs',
				'checkReservedSpliceBitcoin',
				'releaseFunding'
			]) {
				const kept = anchor[member];
				delete anchor[member];
				await refuses(v, () => cancel(v), T.wallet, member);
				anchor[member] = kept;
			}
			const [coin] = reservedOf(v);
			const frozen = v.giver.s.funding.frozen;
			frozen.delete(coin.outpoint);
			await refuses(v, () => cancel(v), T.reservation, 'unfrozen');
			frozen.set(coin.outpoint, 'dual-open/' + 'ab'.repeat(32));
			await refuses(v, () => cancel(v), T.reservation, 'another tag');
			frozen.set(coin.outpoint, v.w.tag);
			// The wallet's own refusal keeps its text.
			v.giver.s.funding.noTaproot = true;
			await refuses(
				v,
				() => cancel(v),
				'the Bitcoin wallet does not watch taproot addresses'
			);
			v.giver.s.funding.noTaproot = false;
			// A proposal whose own inputs are all anchors, as no T2 giver's is.
			const me = v.giver.s.ctx.isInitiator ? 0 : 1;
			const rows = v.giver.s.conversionRows();
			const pairKey = partKey(v.w, 'paired');
			const localKey = partKey(v.w, 'local');
			const pair = unpack<string[]>(unbytes(rows[pairKey]));
			const anchored = <P extends { inputs: { assets: unknown[] }[] }>(
				p: P
			): P => ({
				...p,
				inputs: p.inputs.map((i) => ({
					...i,
					assets: [{ proof: '', history: '' }]
				}))
			});
			const proposal = anchored(
				unpack<{ inputs: { assets: unknown[] }[] }>(unbytes(pair[me]))
			);
			pair[me] = Buffer.from(JSON.stringify(proposal)).toString('base64');
			const local = unpack<{ proposal: { inputs: { assets: unknown[] }[] } }>(
				unbytes(rows[localKey])
			);
			v.giver.s.store.transaction((tx) => {
				tx.put(pairKey, Buffer.from(JSON.stringify(pair)).toString('base64'));
				tx.put(
					localKey,
					Buffer.from(
						JSON.stringify({ ...local, proposal: anchored(local.proposal) })
					).toString('base64')
				);
			});
			await refuses(v, () => cancel(v), T.noCoin, 'no reserved coin');
		});

		it("short with no coin to add: an unconfirmed coin, one frozen under another reservation or by anything else, an asset anchor, a P2PKH coin, one the chain reads spent and the candidate's own change listed confirmed are never taken; an invalid stack on a reserved or an added coin, and a reservation the wallet refuses", async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt(
				{
					toAsset: true,
					attempt: 0x53,
					facts: { balanceMsat: ALL_UNITS.opener }
				},
				[{ kind: 'p2wpkh', value: 1_200n }],
				[
					{ kind: 'p2wpkh', value: 100_000n, height: 0 },
					{ kind: 'p2wpkh', value: 100_000n },
					{ kind: 'p2wpkh', value: 100_000n },
					{ kind: 'p2wpkh', value: 100_000n },
					{ kind: 'p2pkh', value: 100_000n },
					{ kind: 'p2wpkh', value: 100_000n }
				]
			);
			const [, reserved, other, anchored, , spent] = v.spares;
			const f = v.giver.s.funding;
			f.frozen.set(reserved.outpoint, 'dual-open/' + 'ab'.repeat(32));
			f.other.add(other.outpoint);
			await v.giver.s.wallet.stores.assets.putAsset({
				...v.w.minted.record,
				anchorOutPoint: anchored.outpoint
			});
			f.spent.add(spent.outpoint);
			// The candidate's own bitcoin change, listed as a confirmed coin of
			// the wallet (a scan from before its block left the chain): the
			// engine refuses an input of the candidate, so it is never read or
			// taken.
			const change = changeOf(v);
			f.coins.push({
				outpoint: v.giver.args.unsigned.getId() + ':' + change.index,
				tx: proof.decodeTx(v.giver.args.unsigned.toBuffer()),
				vout: change.index,
				script: change.script,
				value: BigInt(v.giver.args.unsigned.outs[change.index].value),
				height: 1
			});
			const unspent: string[] = [];
			const chain = v.giver.s.wallet.chain;
			const isAnchorUnspent = chain.isAnchorUnspent.bind(chain);
			chain.isAnchorUnspent = async (op, script): Promise<boolean> => {
				unspent.push(point(op));
				return isAnchorUnspent(op, script);
			};
			await refuses(v, () => cancel(v), T.fee);
			// Only the one the listing leaves eligible was read, and none reserved.
			expect(unspent).to.deep.equal([spent.outpoint]);
			expect(v.signing.calls).not.to.include('reserveSpliceBitcoin');
			// An eligible coin: an invalid stack on either input refuses, and
			// what the call froze is released.
			const added = v.signing.addCoin({ kind: 'p2wpkh', value: 5_000n });
			for (const n of [0, 1]) {
				v.signing.corrupt = (i, stack): Buffer[] =>
					i === n ? highS(stack) : stack;
				await refuses(v, () => cancel(v), T.signature, `input ${n}`, 1);
			}
			v.signing.corrupt = undefined;
			v.signing.refuseReserve = Error(
				'Splice Bitcoin input was reserved elsewhere'
			);
			await refuses(
				v,
				() => cancel(v),
				'Splice Bitcoin input was reserved elsewhere'
			);
			v.signing.refuseReserve = undefined;
			// And then signed, taking that coin alone.
			const ctx = contextOf(v);
			const before = snapshot(v);
			checkCancel(
				v,
				ctx,
				await v.giver.s.host.signConversionCancel(ctx),
				[added],
				before
			);
		});

		it('short with nine eligible coins, none of which pays for its own input: the eight largest are read, the cap, and the cancel refuses with nothing reserved', async function () {
			if (!revocable()) return this.skip();
			// At 20,000 sat/kw a P2WPKH input's 272 weight units cost 5,440 sats.
			const v = await signedAttempt(
				{
					toAsset: true,
					attempt: 0x55,
					facts: { balanceMsat: ALL_UNITS.opener }
				},
				[{ kind: 'p2wpkh', value: 1_200n }],
				Array.from({ length: 9 }, (_, n): CoinSpec => ({
					kind: 'p2wpkh',
					value: 5_000n + BigInt(n)
				}))
			);
			const unspent: string[] = [];
			const chain = v.giver.s.wallet.chain;
			const isAnchorUnspent = chain.isAnchorUnspent.bind(chain);
			chain.isAnchorUnspent = async (op, script): Promise<boolean> => {
				unspent.push(point(op));
				return isAnchorUnspent(op, script);
			};
			await refuses(v, () => cancel(v, { feeratePerKw: 20_000 }), T.fee);
			expect(unspent).to.deep.equal(
				[...v.spares]
					.reverse()
					.slice(0, 8)
					.map((c) => c.outpoint)
			);
			expect(v.signing.calls).not.to.include('reserveSpliceBitcoin');
		});

		it("a wallet send of the candidate's change found by spender refuses; an absent candidate whose spender would throw signs, and so does a spender that is the recorded child; a throw from either read refuses with its text", async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt({ toAsset: false, attempt: 0x54 });
			const send = changeSpend(v);
			const decoded = proof.decodeTx(send.toBuffer());
			let chain = changeChain(
				v,
				async () => 'unconfirmed',
				async () => ({ transaction: decoded, height: 0 })
			);
			await refuses(v, () => cancel(v), T.evicts, 'a wallet send');
			chain = changeChain(
				v,
				async () => 'confirmed',
				async () => ({ transaction: decoded, height: 300 })
			);
			await refuses(v, () => cancel(v), T.evicts, 'a confirmed send');
			chain = changeChain(
				v,
				async () => {
					throw Error('the server did not answer');
				},
				async () => undefined
			);
			await refuses(v, () => cancel(v), 'the server did not answer', 'status');
			chain = changeChain(
				v,
				async () => 'unconfirmed',
				async () => {
					throw Error('No such mempool or blockchain transaction');
				}
			);
			await refuses(
				v,
				() => cancel(v),
				'No such mempool or blockchain transaction',
				'spender'
			);
			// Absent: spender, which throws for it, is never asked.
			chain = changeChain(
				v,
				async () => 'absent',
				async () => {
					throw Error('No such mempool or blockchain transaction');
				}
			);
			let ctx = contextOf(v);
			let before = snapshot(v);
			checkCancel(
				v,
				ctx,
				await v.giver.s.host.signConversionCancel(ctx),
				[],
				before
			);
			expect(chain.asked.map((a) => a.split(' ')[0])).to.deep.equal(['status']);
			// The recorded child: the fee counts it and the cancel evicts it.
			const child = changeSpend(v, 2_000);
			chain = changeChain(
				v,
				async () => 'unconfirmed',
				async () => ({
					transaction: proof.decodeTx(child.toBuffer()),
					height: 0
				})
			);
			ctx = contextOf(v, {
				child,
				candidateFeeSats: ownFee(v.giver.args) + 3_000n,
				feeratePerKw: 2_000
			});
			before = snapshot(v);
			checkCancel(
				v,
				ctx,
				await v.giver.s.host.signConversionCancel(ctx),
				[],
				before
			);
			expect(chain.asked.map((a) => a.split(' ')[0])).to.deep.equal([
				'status',
				'spender'
			]);
		});
	});

	describe('K4: the release rules', () => {
		it('a refusal after added coins were frozen releases the cancel tag', async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt(
				{ toAsset: false, attempt: 0x60 },
				[{ kind: 'p2wpkh', value: 5_000n }],
				[{ kind: 'p2tr', value: 400_000n }]
			);
			// The wallet's chain no longer has the added coin's transaction.
			v.signing.chain.delete(v.spares[0].outpoint.slice(0, 64));
			await refuses(
				v,
				() => cancel(v, { feeratePerKw: 250_000 }),
				'PSBT previous output does not match chain',
				undefined,
				1
			);
			expect(
				v.signing.calls.filter((c) => /^re/.test(c)).slice(-3)
			).to.deep.equal([
				'releaseFunding',
				'reserveSpliceBitcoin',
				'releaseFunding'
			]);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([]);
		});

		it("abandon releases the cancel tag beside the attempt's, and so does the first attach's step", async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt(
				{ toAsset: false, attempt: 0x61 },
				[{ kind: 'p2wpkh', value: 5_000n }],
				[{ kind: 'p2tr', value: 400_000n }]
			);
			await cancel(v, { feeratePerKw: 250_000 });
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([
				v.spares[0].outpoint
			]);
			await v.giver.s.host.abandonConversion(
				ctxOf(v.giver.s),
				'the peer went away'
			);
			expect(JSON.parse(v.giver.s.conversionRows()[recordKey(v.w)])).to.include(
				{
					state: 'abandoned'
				}
			);
			expect(v.giver.s.conversionRows()).not.to.have.property(
				partKey(v.w, 'cancel')
			);
			expect(v.giver.s.conversionRows()).not.to.have.property(
				conversionReleaseKey(hex(v.w.attempt))
			);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([]);
			expect(frozenUnder(v, v.w.tag)).to.deep.equal([]);
			// The step: a retained attempt (no cancel part) with a coin under
			// its cancel tag all the same.
			const r = await retained({ toAsset: true, attempt: 0x62 });
			const coin = r.signing.addCoin({ kind: 'p2wpkh', value: 9_000n });
			r.giver.s.funding.frozen.set(coin.outpoint, cancelTag(r.w));
			r.giver.s.host.detach();
			const next = nextHost(r.giver.s);
			next.bound();
			await next.attach(r.giver.s.wallet);
			expect(JSON.parse(r.giver.s.conversionRows()[recordKey(r.w)])).to.include(
				{
					state: 'abandoned',
					reason: 'Asset conversion ended by a restart'
				}
			);
			expect(frozenUnder(r, cancelTag(r.w))).to.deep.equal([]);
		});

		it('a crash after the freeze and before the part leaves the coins frozen; the next ask releases them, takes the same coins again and leaves none frozen outside its added', async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt(
				{ toAsset: false, attempt: 0x63 },
				[{ kind: 'p2wpkh', value: 5_000n }],
				[
					{ kind: 'p2tr', value: 400_000n },
					{ kind: 'p2wpkh', value: 300_000n }
				]
			);
			const g = v.giver.s;
			// The process ends inside the part's write: nothing after it runs.
			interface Tx {
				get(key: string): string | undefined;
				put(key: string, value: string): void;
				remove(key: string): void;
				keys(prefix: string): string[];
			}
			const store = g.store as unknown as {
				transaction<V>(run: (tx: Tx) => V): V;
			};
			const original = store.transaction;
			let ended = false;
			store.transaction = <V>(run: (tx: Tx) => V): V =>
				original.call(store, (tx: Tx) =>
					run({
						get: (k: string): string | undefined => tx.get(k),
						put: (k: string, value: string): void => {
							if (k === partKey(v.w, 'cancel')) {
								ended = true;
								throw Error('the process ended');
							}
							tx.put(k, value);
						},
						remove: (k: string): void => tx.remove(k),
						keys: (prefix: string): string[] => tx.keys(prefix)
					})
				) as V;
			const anchor = g.wallet.anchor;
			const release = anchor.releaseFunding!;
			anchor.releaseFunding = async (tag: string): Promise<void> => {
				if (ended) throw Error('the process ended');
				return release(tag);
			};
			expect(
				await outcome(() => cancel(v, { feeratePerKw: 250_000 }))
			).to.equal(refused('the process ended'));
			store.transaction = original;
			anchor.releaseFunding = release;
			expect(g.conversionRows()).not.to.have.property(partKey(v.w, 'cancel'));
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([
				v.spares[0].outpoint
			]);
			// The next process: its first ask releases, then takes the same coin.
			g.host.detach();
			const next = nextHost(g);
			await next.attach(g.wallet);
			const calls = v.signing.calls.length;
			const ctx = contextOf(v, { feeratePerKw: 250_000 });
			const before = snapshot(v);
			const answer = await next.signConversionCancel(ctx);
			expect(
				v.signing.calls.slice(calls).filter((c) => /^re/.test(c))
			).to.deep.equal(['releaseFunding', 'reserveSpliceBitcoin']);
			checkCancel(v, ctx, answer, [v.spares[0]], before, { fresh: [] });
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([
				v.spares[0].outpoint
			]);
		});
	});

	describe('K4: the abandon race', () => {
		it("an abandon while the wallet signs: its tombstone lands at once, the part's write refuses with the abandoned text, no part is kept, and both tags are released after the call", async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt(
				{ toAsset: false, attempt: 0x64 },
				[{ kind: 'p2wpkh', value: 5_000n }],
				[{ kind: 'p2tr', value: 400_000n }]
			);
			let open!: () => void;
			v.signing.gate = new Promise<void>((resolve) => (open = resolve));
			const signings = v.signing.signed.length;
			const call = cancel(v, { feeratePerKw: 250_000 });
			for (let i = 0; i < 400 && v.signing.signed.length === signings; i++)
				await tick();
			expect(v.signing.signed).to.have.length(signings + 1);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([
				v.spares[0].outpoint
			]);
			const abandoning = v.giver.s.host.abandonConversion(
				ctxOf(v.giver.s),
				'the peer went away'
			);
			expect(JSON.parse(v.giver.s.conversionRows()[recordKey(v.w)])).to.include(
				{
					state: 'abandoned'
				}
			);
			open();
			expect(await outcome(() => call)).to.equal(refused(T.abandoned));
			await abandoning;
			expect(v.giver.s.conversionRows()).not.to.have.property(
				partKey(v.w, 'cancel')
			);
			expect(frozenUnder(v, cancelTag(v.w))).to.deep.equal([]);
			expect(frozenUnder(v, v.w.tag)).to.deep.equal([]);
		});
	});

	describe('K5: before start()', () => {
		it('a stored part that meets the context is answered from the store alone; one that does not, or none, is NotReady', async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt({ toAsset: true, attempt: 0x70 });
			const next = nextHost(v.giver.s);
			// No part yet: NotReady, unsaid.
			expect(
				await outcome(() => next.signConversionCancel(contextOf(v)))
			).to.equal(T.notReady);
			const answer = await cancel(v, { feeratePerKw: 5_000 });
			const rows = v.giver.s.conversionRows();
			const asked = v.signing.asked;
			const calls = v.signing.calls.length;
			for (const o of [
				{},
				{ feeratePerKw: 5_000 },
				{ cause: 'timeout' }
			] as Partial<IAssetConversionCancel>[]) {
				const stored = await next.signConversionCancel(contextOf(v, o));
				expect(stored.transaction.toHex()).to.equal(answer.transaction.toHex());
				expect(stored.prevouts).to.deep.equal(answer.prevouts);
			}
			expect(v.giver.s.conversionRows()).to.deep.equal(rows);
			expect(v.signing.asked).to.equal(asked);
			expect(v.signing.calls).to.have.length(calls);
			// A higher target, another fee or another candidate: NotReady.
			for (const o of [
				{ feeratePerKw: 50_000 },
				{ candidateFeeSats: ownFee(v.giver.args) + 1n },
				{ candidateTxid: 'ab'.repeat(32) }
			] as Partial<IAssetConversionCancel>[])
				expect(
					await outcome(() => next.signConversionCancel(contextOf(v, o)))
				).to.equal(T.notReady);
			expect(v.giver.s.conversionRows()).to.deep.equal(rows);
		});

		it('a pre-start ask while a call of the same attempt is in flight is NotReady, and answers from the store once that call ends', async function () {
			if (!revocable()) return this.skip();
			const v = await signedAttempt({ toAsset: true, attempt: 0x71 });
			const g = v.giver.s;
			const answer = await cancel(v);
			let free!: () => void;
			const holding = g.wallet.lock(
				'wallet',
				() => new Promise<void>((resolve) => (free = resolve))
			);
			await tick();
			// In flight: marked, and waiting for the wallet lock.
			const flight = cancel(v);
			await tick();
			g.host.detach();
			expect(
				await outcome(() => g.host.signConversionCancel(contextOf(v)))
			).to.equal(T.notReady);
			free();
			await holding;
			expect((await flight).transaction.toHex()).to.equal(
				answer.transaction.toHex()
			);
			const stored = await g.host.signConversionCancel(contextOf(v));
			expect(stored.transaction.toHex()).to.equal(answer.transaction.toHex());
		});
	});

	describe("E10: the engine's own cancel context and checkedCancel over the host's answer (0.47.0 and 0.47.4)", () => {
		/** A role pair of the terms in `side`'s initiator order. */
		const ordered = <V>(
			side: WorldSide,
			p: { opener: V; acceptor: V }
		): [V, V] =>
			side.ctx.isInitiator === side.ctx.isOpener
				? [p.opener, p.acceptor]
				: [p.acceptor, p.opener];
		const sha = (raw: Buffer): Buffer => bitcoinCrypto.sha256(raw);
		/** The layout fields the engine fills from the attempt and the terms (T4a1's E6, PT's E1). */
		const layoutBase = (
			engine: NonNullable<ReturnType<typeof internals>>,
			w: World,
			pair: [Buffer, Buffer]
		): Record<string, unknown> => {
			const s = w.initiator;
			const t = w.terms;
			const b = s.bitcoin();
			const order = <V>(p: { opener: V; acceptor: V }): [V, V] => ordered(s, p);
			const big = (p: { opener: string; acceptor: string }): [bigint, bigint] =>
				order(p).map(BigInt) as [bigint, bigint];
			const digest = conversionTermsDigest(JSON.stringify(t));
			const conversion = {
				termsDigest: digest,
				targetType: Buffer.from(t.targetType, 'hex')
			};
			const channelId = Buffer.from(t.channelId, 'hex');
			const [r0, r1] = big(t.contributions);
			return {
				attempt: Buffer.from(w.attempt),
				chainHash: Buffer.from(engine.chainHashes!.REGTEST_CHAIN_HASH),
				channelId,
				init: engine.spliceMessages!.encodeSpliceMessage({
					channelId,
					fundingPubkey: b.fundingKeys[0],
					relativeSatoshis: r0,
					fundingFeeratePerkw: t.fees.feeratePerKw,
					locktime: b.lockTime,
					lockDepth: t.lockDepth,
					conversion
				}),
				ack: engine.spliceMessages!.encodeSpliceAckMessage({
					channelId,
					fundingPubkey: b.fundingKeys[1],
					relativeSatoshis: r1,
					lockDepth: t.lockDepth,
					conversion
				}),
				termsDigest: digest,
				targetType: conversion.targetType,
				direction: t.direction,
				parent: Transaction.fromBuffer(proof.encodeTx(w.parent.tx)),
				parentIndex: w.parent.index,
				parentKeys: b.parent.fundingKeys,
				parentType: b.parent.type,
				...(w.parent.root && { parentRoot: Buffer.from(w.parent.root) }),
				stateNumber: BigInt(t.parent.stateNumber),
				parentBalancesMsat: big(s.terms.facts.balanceMsat),
				feeratePerKw: t.fees.feeratePerKw,
				feeBudgets: big(t.fees.budgets),
				candidateMaxAcceptedHtlcs: order(t.candidate.maxAcceptedHtlcs),
				candidateDustSats: big(t.candidate.dustLimitSats),
				firstCommitment: {
					balanceMsat: big(t.firstCommitment.balanceMsat),
					units: (t.firstCommitment.units ?? []).map((u) => {
						const [initiator, acceptor] = big(u);
						return { assetId: u.assetId, initiator, acceptor };
					})
				},
				proposalDigests: [sha(pair[0]), sha(pair[1])]
			};
		};
		/** To bitcoin, balances that leave the giver short of its reserve, so it brings coin (PT's BRINGS). */
		const BRINGS = {
			balanceMsat: { opener: '90000000', acceptor: '10000000' }
		};
		const BRINGS_OPENER = {
			balanceMsat: { opener: '10000000', acceptor: '90000000' }
		};
		/**
		 * The giver's coins: enough for every target to 20,000 sat/kw and
		 * short at 250,000; a giver that brings coin needs more for its
		 * contribution, and is still short there.
		 */
		const SMALL: CoinSpec[] = [
			{ kind: 'p2wpkh', value: 1_200n },
			{ kind: 'p2tr', value: 20_000n }
		];
		const BRINGING: CoinSpec[] = [
			{ kind: 'p2wpkh', value: 1_200n },
			{ kind: 'p2tr', value: 60_000n }
		];
		/** The engine's candidate fee of P3, through a recorded child's fee. */
		const P3_FEE = 6_000n;
		const TARGETS = [1, 250, 253, 1_000, 20_000, 250_000];

		for (const [toAsset, giverInitiates, takerRole] of [
			[true, false, 'opener'],
			[true, false, 'acceptor'],
			[true, true, 'opener'],
			[true, true, 'acceptor'],
			[false, false, 'opener'],
			[false, false, 'acceptor'],
			[false, true, 'opener'],
			[false, true, 'acceptor']
		] as const)
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}, the giver ${giverInitiates ? 'initiating' : 'accepting'}${!toAsset && giverInitiates ? ' and bringing coin' : ''}, the taker the ${takerRole}: at each target and at the candidate's own fee and P3's 6,000, the host answers the engine's own context and checkedCancel takes it, with its reserved coins alone and with an added coin`, async function () {
				const engine = internals();
				if (
					!engine?.layout ||
					!engine.spliceMessages ||
					!engine.chainHashes ||
					!engine.funding ||
					!engine.cancel ||
					!named('assetConversion:v1') ||
					!revocable()
				)
					return this.skip();
				const w = await conversionWorld({
					plan: true,
					toAsset,
					giverInitiates,
					takerRole,
					...(!toAsset &&
						giverInitiates && {
							facts: takerRole === 'opener' ? BRINGS : BRINGS_OPENER
						})
				});
				const signing = signingWallet(
					w,
					!toAsset && giverInitiates ? BRINGING : SMALL
				);
				const sides: [WorldSide, WorldSide] = [w.initiator, w.acceptor];
				const pair = await w.pair();
				const descriptions = [
					await w.initiator.describe(pair),
					await w.acceptor.describe(pair)
				];
				const base = layoutBase(engine, w, pair);
				const layouts = sides.map((s, i) => {
					const relativeSatoshis = ordered(s, w.terms.contributions).map(
						BigInt
					) as [bigint, bigint];
					const layout = engine.layout!.describedConversionLayout(
						base,
						relativeSatoshis,
						descriptions[i]
					);
					engine.layout!.checkConversionLayout(layout, {
						terms: JSON.parse(JSON.stringify(w.terms)),
						isInitiator: s.ctx.isInitiator,
						isOpener: s.ctx.isOpener,
						parentValueSats: w.parent.value,
						relativeSatoshis
					});
					return layout;
				});
				const digest = engine.layout.assetConversionLayoutDigest(layouts[0]);
				const plans = [
					await w.initiator.prepare(pair, digest),
					await w.acceptor.prepare(pair, digest)
				];
				const consents: [Buffer, Buffer] = [
					await plans[0].consent(),
					await plans[1].consent()
				];
				const authorizations: [Buffer, Buffer] = [
					await plans[0].authorize(consents),
					await plans[1].authorize(consents)
				];
				const funding = [
					await plans[0].finalize(consents, authorizations),
					await plans[1].finalize(consents, authorizations)
				];
				const fs = sides.map((_, i): Finalized => ({
					layoutDigest: digest,
					pair,
					plans: [plans[0], plans[1]],
					consents,
					authorizations,
					funding: funding[i],
					description: descriptions[i]
				}));
				const verified = sides.map((s, i) =>
					engine.layout!.verifyConversionCandidate(
						layouts[i],
						{
							layoutDigest: digest,
							agreement: engine.layout!.assetConversionAgreementDigest(
								digest,
								plans[i].digest
							),
							planDigest: plans[i].digest
						},
						s.ctx.isInitiator,
						Transaction.fromBuffer(funding[i].transaction),
						funding[i] as unknown as Record<string, unknown>,
						authorizations
					)
				);
				const shares = [] as unknown as [Buffer, Buffer];
				for (const [i, s] of sides.entries())
					shares.push(
						await s.host.signConversionExits(ctxOf(s), exitViews(w, s, fs[i]))
					);
				for (const [i, s] of sides.entries()) {
					const evidence = await s.host.verifyConversionExits(
						ctxOf(s),
						exitViews(w, s, fs[i]),
						[Buffer.from(shares[0]), Buffer.from(shares[1])]
					);
					await s.host.retainConversionExits(
						ctxOf(s),
						exitViews(w, s, fs[i]),
						exactOf(w, s, fs[i], evidence, exitViews(w, s, fs[i]))
					);
				}
				for (const [i, s] of sides.entries()) {
					const c = verified[i].candidate;
					await s.host.signConversionFunding(
						ctxOf(s),
						Buffer.from(verified[i].finalDigest),
						c.tx.constructor.fromBuffer(c.tx.toBuffer()),
						[...c.localInputs],
						{
							scripts: c.scripts.map((b) => Buffer.from(b)),
							values: c.values.map(BigInt)
						}
					);
				}
				const g = sides.indexOf(w.giver);
				const c = verified[g]
					.candidate as (typeof verified)[number]['candidate'] & {
					sharedIndex: number;
				};
				// The giver's coins and the spare the wallet holds since.
				const spare = signing.addCoin({ kind: 'p2tr', value: 1_000_000n });
				// The transport over the engine's own readers and chain port (S5).
				const { AssetConversionTransport, registerFinalBranchReaders } =
					engine.cancel;
				const storage = {
					loadFinalSpliceWalletOutpoints: (): Set<string> => new Set()
				};
				registerFinalBranchReaders(storage, {
					finalConversion: () => ({
						candidate: { type: toAsset ? 'asset' : 'plain' }
					})
				});
				const fetched: string[] = [];
				const transport = Object.create(AssetConversionTransport.prototype) as {
					deps: Record<string, unknown>;
					cancelContext(...args: unknown[]): IAssetConversionCancel;
					checkedCancel(...args: unknown[]): Promise<{ fee: bigint }>;
				};
				transport.deps = {
					height: (): number => 500,
					storage,
					chain: (): {
						fetch(txid: string): Promise<Buffer | undefined>;
					} => ({
						fetch: async (txid: string): Promise<Buffer | undefined> => {
							fetched.push(txid);
							return signing.chain.get(txid)?.toBuffer();
						}
					})
				};
				const e = {
					peer: w.giver.ctx.peer,
					digest: hex(Buffer.from(verified[g].finalDigest)),
					candidate: (c.tx as unknown as Transaction).getId(),
					role: 'giver'
				};
				const f = {
					attempt: hex(w.attempt),
					unsigned: (c.tx as unknown as Transaction).toHex(),
					localInputs: [...c.localInputs],
					scripts: c.scripts.map((b) => hex(Buffer.from(b))),
					values: c.values.map((v) => String(v)),
					sharedIndex: c.sharedIndex
				};
				const unsigned = Transaction.fromHex(f.unsigned);
				const own =
					sumOf(f.values.map(BigInt)) -
					sumOf(unsigned.outs.map((o) => BigInt(o.value)));
				expect(own < P3_FEE).to.equal(true);
				const me = w.giver.ctx.isInitiator ? 0 : 1;
				const outputs = (
					JSON.parse(pair[me].toString('utf8')) as {
						outputs: { role: string; script?: string }[];
					}
				).outputs;
				const change = Buffer.from(
					outputs.find((o) => o.role === 'bitcoin')!.script!,
					'hex'
				);
				const child = new Transaction();
				child.version = 2;
				child.addInput(
					unsigned.getHash(),
					unsigned.outs.findIndex((o) => o.script.equals(change)),
					0xfffffffd
				);
				child.addOutput(change, 1_000);
				child.setWitness(0, [Buffer.alloc(64)]);
				const reserved = c.localInputs.filter(
					(n) =>
						!(
							toAsset &&
							point(unsigned.ins[n]) === w.minted.record.anchorOutPoint
						)
				).length;
				const kinds = new Set<string>();
				for (const feeratePerKw of TARGETS)
					for (const recorded of [
						undefined,
						{ transaction: child.toHex(), fee: String(P3_FEE - own) }
					]) {
						const ctx = transport.cancelContext(
							w.giver.ctx.channelId,
							e,
							f,
							feeratePerKw,
							'operator',
							recorded
						);
						expect(ctx.candidateFeeSats).to.equal(recorded ? P3_FEE : own);
						expect(ctx.direction).to.equal(toAsset ? 'to-asset' : 'to-bitcoin');
						const answer = await w.giver.host.signConversionCancel(ctx);
						const checked = await transport.checkedCancel(
							e,
							f,
							feeratePerKw,
							answer,
							recorded
						);
						const tx = answer.transaction;
						expect(checked.fee).to.equal(
							sumOf(answer.prevouts.values) - BigInt(tx.outs[0].value)
						);
						const added = tx.ins.length - reserved;
						expect(
							added === 0 ||
								(added === 1 && point(tx.ins[reserved]) === spare.outpoint)
						).to.equal(true);
						kinds.add(added ? 'added' : 'reserved');
					}
				// Both kinds, and the engine fetched the added coin's transaction.
				expect([...kinds].sort()).to.deep.equal(['added', 'reserved']);
				expect(fetched).to.include(spare.outpoint.slice(0, 64));
			});
	});
});

/**
 * The giver's funding anchor made Beignet's own over an offline Wallet (as
 * T4a1's FS1 does): one P2WPKH coin of 20,000 sats for the proposal, the
 * chain's transactions served from the coins' and the world's parent, and
 * the world's fake chain listing each coin. `addSpares` gives the wallet
 * two more confirmed coins at the same address after the proposal, of
 * 400,000 and 900,000 sats.
 */
const offlineWallet = async (
	w: World
): Promise<{
	wallet: Wallet;
	addSpares(): Promise<[WorldCoin, WorldCoin]>;
}> => {
	const wallet = unwrap(
		await Wallet.create({
			mnemonic:
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
			network: Network.regtest,
			addressType: EAddressType.p2wpkh,
			storage: createMemoryStorage(),
			electrumOptions: { net, tls },
			remainOffline: true
		})
	);
	await wallet.refreshWallet({});
	const previous = new Map<string, Transaction>();
	wallet.fetchTransactionDetails = async (
		id
	): ReturnType<Wallet['fetchTransactionDetails']> =>
		previous.has(id)
			? ok({ hex: previous.get(id)!.toHex() } as TTxDetails)
			: err('unknown tx');
	wallet.electrum.getTransactions = async ({
		txHashes
	}): ReturnType<Wallet['electrum']['getTransactions']> =>
		ok({
			error: false,
			id: 0,
			method: 'getTransactions',
			network: Network.regtest,
			data: txHashes.map(({ tx_hash }) => ({
				data: { tx_hash },
				result: { hex: previous.get(tx_hash)!.toHex() }
			}))
		} as IGetTransactions);
	const src = wallet.data.addressIndex[EAddressType.p2wpkh];
	const coin = (fill: number, value: number): Transaction => {
		const tx = new Transaction();
		tx.addInput(Buffer.alloc(32, fill), 0);
		tx.addOutput(address.toOutputScript(src.address, networks.regtest), value);
		previous.set(tx.getId(), tx);
		return tx;
	};
	const first = coin(8, 20_000);
	const parent = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
	previous.set(parent.getId(), parent);
	const listed = (
		tx: Transaction,
		value: number
	): Parameters<Wallet['updateData']>[0]['utxos'] => [
		{ ...src, tx_hash: tx.getId(), tx_pos: 0, value, height: 1 }
	];
	unwrap(
		await wallet.updateData({ utxos: listed(first, 20_000), balance: 20_000 })
	);
	const worldCoin = (tx: Transaction, value: bigint): WorldCoin => ({
		outpoint: tx.getId() + ':0',
		tx: proof.decodeTx(tx.toBuffer()),
		vout: 0,
		script: tx.outs[0].script,
		value
	});
	w.giver.funding.coins = [worldCoin(first, 20_000n)];
	(w.giver.wallet as unknown as Record<string, unknown>).anchor =
		new BeignetWallet(
			wallet,
			new BeignetKeys(wallet, new MemoryKeyIndexStore())
		);
	return {
		wallet,
		addSpares: async (): Promise<[WorldCoin, WorldCoin]> => {
			const second = coin(9, 400_000);
			const third = coin(10, 900_000);
			unwrap(
				await wallet.updateData({
					utxos: [
						...listed(first, 20_000)!,
						...listed(second, 400_000)!,
						...listed(third, 900_000)!
					],
					balance: 1_320_000
				})
			);
			const made: [WorldCoin, WorldCoin] = [
				worldCoin(second, 400_000n),
				worldCoin(third, 900_000n)
			];
			w.giver.funding.coins.push(...made);
			return made;
		}
	};
};
