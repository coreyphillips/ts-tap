import { expect } from 'chai';
import { readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { proof, tapchannelmsg, tapgarden } from '../../../src';
import type { lightning } from '../../../src';
import { pub, sign } from '../../../tests/unit/dual_funding_fixtures';
import type { Env } from '../../../tests/unit/tapgarden_fixtures';
import {
	assetLightningBackup,
	restoreAssetLightningBackup
} from '../src/lightning-backup';
import type {
	CloseAttempt,
	CloseFinal,
	CloseKeys
} from '../src/lightning-close-store';
import { DualCloseHost } from '../src/lightning-dual-close';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	encodeFundingEvidence,
	fundingFiles,
	hex,
	ownedScript,
	pack,
	point,
	unbytes,
	unhex,
	unpack
} from '../src/lightning-dual-funding-data';
import * as generation from '../src/lightning-dual-splice-generation';
import type { WalletSpliceContext } from '../src/lightning-dual-splice-proposal';
import type {
	AssetOpenPair,
	IAssetCloseBitcoin,
	IAssetCloseContext,
	IAssetCloseDescription,
	IAssetCloseFinal,
	IAssetCloseParent,
	IAssetClosePlan,
	IAssetOpeningPayout
} from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';
import type {
	UpdateChange,
	UpdateHtlc
} from '../src/lightning-dual-update-types';
import {
	adoptedRows,
	apaWorld,
	CANDIDATE,
	childFunding,
	copyOf,
	holdsOf,
	mismatchKey,
	nextTag,
	outcome,
	pair,
	paidRounds,
	partsOf,
	recordFunding,
	revocable,
	rowsOf,
	seedDigest,
	seedParents,
	sha,
	spliceOf,
	spliceOut,
	storeOf,
	T,
	taker,
	throws,
	world,
	type Era,
	type EraFunding,
	type Rows
} from './lightning-conversion-era-world';
import { adoptedSplice, openChannel } from './lightning-conversion-world';
import {
	openUpdateWorld,
	runRound,
	type UpdateWorld
} from './lightning-dual-update-world';

/*
 * The wallet host's cooperative close (#202 TC2): two hosts agree, sign and
 * keep the close of an opening, of a splice either side started and of a
 * conversion era, by the channel opener's order throughout. Nothing hands
 * these members to the engine yet.
 */

const NAMESPACE = 'dual-close/v1/';
const ENDED = 'This asset close attempt has ended';

/** One device of a channel to close, the opener first in every pair. */
interface Side {
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	channelId: string;
	peer: string;
}
/** A channel state as the engine names it, and what each side holds there. */
interface Parent {
	name: string;
	sides: [Side, Side];
	/** `txid:index`. */
	outpoint: string;
	fundingKeys: [Buffer, Buffer];
	state: bigint;
	prior?: Buffer;
	/** Units by issuance, the opener's first. */
	units: Record<string, [bigint, bigint]>;
	/** The chain its funding confirmed on, and a context to verify proofs in. */
	env: Pick<Env, 'chain' | 'wallet'>;
	context: proof.VerifierContext;
}

const allRows = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(tx.keys('').map((key) => [key, tx.get(key)!]))
	);
const closeRows = (store: lightning.LightningStore): Rows =>
	Object.fromEntries(
		Object.entries(allRows(store)).filter(([key]) => key.startsWith(NAMESPACE))
	);
const p2wpkh = (n: number): Buffer =>
	Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, n)]);
const bip86 = (key: Buffer): Buffer =>
	Buffer.concat([
		Buffer.of(0x51, 32),
		proof.taprootOutputKey(key, Buffer.alloc(0)).subarray(-32)
	]);

const NO_HISTORY = {
	fetchProvenance: async (): Promise<never> => {
		throw Error('Unexpected external history');
	}
};
/** What a member of a side is about to do: a test acts here, while the member waits. */
type Hook = (step: 'derive' | 'sign' | 'unspent') => void | Promise<void>;
interface Watched {
	hook?: Hook;
	calls: string[];
	/** The BIP 86 keys the side's bitcoin wallet knows; none, a wallet without the method. */
	taproot?: Buffer[];
}
/** `wallet` with its waits watched, its own keys, chain and stores beneath. */
const watchedWallet = (
	base: AssetLightningWallet,
	w: Watched
): AssetLightningWallet => {
	const step = async (name: Parameters<Hook>[0]): Promise<void> => {
		w.calls.push(name);
		await w.hook?.(name);
	};
	const { keys, chain } = base;
	const wallet = Object.create(base) as Record<string, unknown>;
	wallet.keys = Object.assign(Object.create(keys), {
		deriveNextKey: async (family: number) => {
			await step('derive');
			return keys.deriveNextKey(family);
		},
		signVirtualTx: async (
			request: Parameters<typeof keys.signVirtualTx>[0]
		) => {
			await step('sign');
			return keys.signVirtualTx(request);
		}
	});
	wallet.chain = Object.assign(Object.create(chain), {
		isAnchorUnspent: async (
			...at: Parameters<typeof chain.isAnchorUnspent>
		) => {
			await step('unspent');
			return chain.isAnchorUnspent(...at);
		}
	});
	Object.defineProperty(wallet, 'anchor', {
		get: () =>
			w.taproot && {
				noAssetAllocations: (tx: proof.MsgTx): { internalKey: Buffer }[] =>
					tx.txOut.flatMap((out) =>
						w
							.taproot!.filter((key) => bip86(key).equals(out.pkScript))
							.map((internalKey) => ({ internalKey }))
					)
			}
	});
	return wallet as unknown as AssetLightningWallet;
};

let attempts = 0;
/** One close of `parent` between two hosts, each over its own copy of its side's store. */
class Session {
	hosts!: [DualCloseHost, DualCloseHost];
	readonly stores: [lightning.LightningStore, lightning.LightningStore];
	readonly watched: [Watched, Watched] = [{ calls: [] }, { calls: [] }];
	attempt: Buffer;
	/** The device's state, as `currentParent()` answers it: undefined once the session ended. */
	live: [IAssetCloseParent | undefined, IAssetCloseParent | undefined];
	bitcoin!: IAssetCloseBitcoin;
	raws!: AssetOpenPair<Buffer>;
	descriptions!: [IAssetCloseDescription, IAssetCloseDescription];
	plans!: [IAssetClosePlan, IAssetClosePlan];
	consents!: AssetOpenPair<Buffer>;
	auths!: AssetOpenPair<Buffer>;
	finals!: [IAssetCloseFinal, IAssetCloseFinal];
	readonly layoutDigest = Buffer.alloc(32, 0x77);

	private constructor(readonly parent: Parent) {
		this.stores = pair(parent.sides.map((s) => storeOf(allRows(s.store))));
		this.attempt = sha(`close ${++attempts}`);
		this.live = [this.state(), this.state()];
		this.restart();
	}
	static async of(
		parent: Parent,
		bitcoin: Partial<IAssetCloseBitcoin> = {}
	): Promise<Session> {
		const s = new Session(parent);
		const ctx = { ...s.context(0) } as unknown as WalletSpliceContext;
		const { parent: funding } = await generation.loadWalletSpliceParent(
			parent.sides[0].wallet,
			s.stores[0],
			{
				...ctx,
				currentParent: () => ({ ...s.state(), walletGeneration: 5 })
			}
		);
		const sats = proof.fileLastProof(funding.histories[0]).anchorTx.txOut[
			funding.oldOutpoint.index
		].value;
		s.bitcoin = {
			fundingKeys: parent.fundingKeys,
			fundingRoot: funding.oldFundingRoot,
			fundingSats: sats,
			balances: [sats - sats / 3n, sats / 3n],
			scripts: [p2wpkh(1), p2wpkh(2)],
			feeratePerKw: 253,
			...bitcoin
		};
		return s;
	}
	state(): IAssetCloseParent {
		const [txid, index] = this.parent.outpoint.split(':');
		return {
			oldOutpoint: {
				hash: Buffer.from(txid, 'hex').reverse(),
				index: Number(index)
			},
			stateNumber: this.parent.state,
			...(this.parent.prior && { priorDigest: Buffer.from(this.parent.prior) })
		};
	}
	context(
		i: number,
		over: Partial<IAssetCloseContext> = {}
	): IAssetCloseContext {
		return {
			...this.state(),
			channelId: this.parent.sides[i].channelId,
			peer: this.parent.sides[i].peer,
			attempt: Buffer.from(this.attempt),
			isInitiator: i === 0,
			walletGeneration: 5,
			currentParent: () => this.live[i],
			...over
		};
	}
	/** Fresh hosts over the same stores, as a restart leaves them. */
	restart(attached = true): void {
		this.hosts = pair(
			this.stores.map((store, i) => {
				const host = new DualCloseHost(store);
				if (attached) this.attach(host, i);
				return host;
			})
		);
	}
	attach(host: DualCloseHost, i: number): void {
		host.attach(
			watchedWallet(this.parent.sides[i].wallet, this.watched[i]),
			NO_HISTORY
		);
	}
	both<V>(run: (i: 0 | 1) => Promise<V>): Promise<[V, V]> {
		return Promise.all([run(0), run(1)]);
	}
	async propose(): Promise<this> {
		this.raws = await this.both((i) =>
			this.hosts[i].proposeClose(this.context(i))
		);
		return this;
	}
	describeOne(i: number, raws = this.raws): Promise<IAssetCloseDescription> {
		return this.hosts[i].describeClose(this.context(i), raws, this.bitcoin);
	}
	async describe(): Promise<this> {
		this.descriptions = await this.both((i) => this.describeOne(i));
		return this;
	}
	prepareOne(i: number): Promise<IAssetClosePlan> {
		return this.hosts[i].prepareClose(
			this.context(i),
			this.raws,
			this.bitcoin,
			this.layoutDigest
		);
	}
	async prepare(): Promise<this> {
		this.plans = await this.both((i) => this.prepareOne(i));
		return this;
	}
	async consent(): Promise<this> {
		this.consents = await this.both((i) => this.plans[i].consent());
		return this;
	}
	async authorize(): Promise<this> {
		this.auths = await this.both((i) => this.plans[i].authorize(this.consents));
		return this;
	}
	async finalize(): Promise<this> {
		this.finals = await this.both((i) =>
			this.plans[i].finalize(this.consents, this.auths)
		);
		return this;
	}
	/** Every step up to and through `last`. */
	async until(
		last:
			'propose' | 'describe' | 'prepare' | 'consent' | 'authorize' | 'finalize'
	): Promise<this> {
		for (const step of STEPS) {
			await this[step]();
			if (step === last) break;
		}
		return this;
	}
	txid(i = 0): string {
		return point({
			hash: proof.txid(proof.decodeTx(this.finals[i].transaction)),
			index: 0
		}).slice(0, 64);
	}
	readonly finalDigest = 'fd'.repeat(32);
	retainOne(
		i: number,
		over: Partial<Parameters<DualCloseHost['retainClose']>[0]> = {}
	): Promise<void> {
		return this.hosts[i].retainClose({
			channelId: this.parent.sides[i].channelId,
			peer: this.parent.sides[i].peer,
			attempt: Buffer.from(this.attempt),
			finalDigest: this.finalDigest,
			txid: over.txid ?? this.txid(i),
			...over
		});
	}
	abandonOne(i: number, over: Partial<IAssetCloseContext> = {}): Promise<void> {
		return this.hosts[i].abandonClose(this.context(i, over), 'test');
	}
	/** Side `i`'s close rows, less the channel's key set. */
	kept(i: number): Rows {
		const { [this.keysKey(i)]: _keys, ...rows } = closeRows(this.stores[i]);
		return rows;
	}
	keysKey(i: number): string {
		return `${NAMESPACE}keys/${this.parent.sides[i].channelId}`;
	}
	attemptKey(i: number, attempt = this.attempt): string {
		return `${NAMESPACE}attempt/${this.parent.sides[i].channelId}/${hex(attempt)}`;
	}
	partKey(part: string, attempt = this.attempt): string {
		return `${NAMESPACE}part/${hex(attempt)}/${part}`;
	}
	keys(i: number): CloseKeys {
		return JSON.parse(allRows(this.stores[i])[this.keysKey(i)]) as CloseKeys;
	}
	final(i: number): CloseFinal {
		return JSON.parse(
			allRows(this.stores[i])[this.partKey('final')]
		) as CloseFinal;
	}
	row(i: number): CloseAttempt {
		return JSON.parse(
			allRows(this.stores[i])[this.attemptKey(i)]
		) as CloseAttempt;
	}
}
const STEPS = [
	'propose',
	'describe',
	'prepare',
	'consent',
	'authorize',
	'finalize'
] as const;

/** The outputs, digests and proofs of a finalized close, each holder's units against the parent's ledger. */
const checkClose = async (s: Session): Promise<void> => {
	const { parent, descriptions, finals, plans } = s;
	const name = parent.name;
	expect(descriptions[0], name).to.deep.equal(descriptions[1]);
	expect(hex(plans[0].digest), name).to.equal(hex(plans[1].digest));
	expect(finals[0], name).to.deep.equal(finals[1]);
	expect(finals[0].layoutDigest.equals(s.layoutDigest), name).to.equal(true);
	const ids = Object.keys(parent.units).sort();
	expect(descriptions[0].parentUnits, name).to.deep.equal(
		ids.map((assetId) => ({
			assetId,
			initiator: parent.units[assetId][0],
			acceptor: parent.units[assetId][1]
		}))
	);
	const tx = proof.decodeTx(finals[0].transaction);
	expect(
		tx.txOut.map((o) => o.value),
		name
	).to.deep.equal(descriptions[0].outputs.map((o) => o.valueSats));
	expect(
		tx.txIn.map((vin) => [point(vin.prevOut), vin.witness.length]),
		name
	).to.deep.equal([[parent.outpoint, 0]]);
	await parent.env.wallet.broadcast(tx);
	await parent.env.chain.waitForConfirmation(tx);
	for (const i of [0, 1] as const) {
		const owner = i ? 'acceptor' : 'initiator';
		const held = ids.filter((id) => parent.units[id][i] > 0n);
		const at = descriptions[0].outputs.findIndex(
			(o) => o.owner === owner && o.kind === 'asset'
		);
		expect(descriptions[0].outputs[at]?.units ?? [], name).to.deep.equal(
			held.map((assetId) => ({ assetId, units: parent.units[assetId][i] }))
		);
		const final = s.final(i);
		expect(Object.keys(final), name).to.deep.equal([
			'version',
			'transaction',
			'txid',
			'proofDigest',
			'layoutDigest',
			'receipts'
		]);
		expect(unbytes(final.transaction).equals(finals[i].transaction)).to.equal(
			true
		);
		expect(final.txid, name).to.equal(s.txid());
		expect(final.proofDigest, name).to.equal(hex(finals[i].proofDigest));
		// Its own receipts and no other, each under its own keys.
		expect(
			final.receipts.map((r) => [r.outputIndex, r.assetId]),
			name
		).to.have.deep.members(held.map((id) => [at, id]));
		const keys = s.keys(i);
		for (const r of final.receipts) {
			const file = proof.decodeFile(unbytes(r.file));
			await tapgarden.refreshChainInclusion(
				parent.env.chain as Parameters<
					typeof tapgarden.refreshChainInclusion
				>[0],
				{ files: [file] },
				1
			);
			const read = await proof.verifyFile(file, parent.context);
			expect(point(read.outPoint), name).to.equal(`${s.txid()}:${at}`);
			expect(read.asset.amount, name).to.equal(parent.units[r.assetId][i]);
			expect(hex(read.asset.scriptKey), name).to.equal(
				hex(ownedScript(keys.script))
			);
			expect(
				hex(proof.fileLastProof(file).inclusionProof.internalKey),
				name
			).to.equal(keys.anchor.pubKey);
		}
	}
};
/** Both hosts through a whole close of `parent`, retained at both. */
const wholeClose = async (
	parent: Parent,
	bitcoin: Partial<IAssetCloseBitcoin> = {}
): Promise<Session> => {
	const s = await (await Session.of(parent, bitcoin)).until('finalize');
	await checkClose(s);
	await s.both((i) => s.retainOne(i));
	for (const i of [0, 1])
		expect(s.row(i), parent.name).to.deep.equal({
			version: 1,
			peer: parent.sides[i].peer,
			isInitiator: i === 0,
			outpoint: parent.outpoint,
			stateNumber: String(parent.state),
			...(parent.prior && { priorDigest: hex(parent.prior) }),
			retained: { finalDigest: s.finalDigest, txid: s.txid() }
		});
	return s;
};

type Opened = Awaited<ReturnType<typeof openChannel>>;
type Device = Awaited<ReturnType<Opened['device']>>;
const openingParent = (
	name: string,
	channel: Opened,
	devices: Device[],
	keys: [number, number],
	units: Parent['units'],
	over: Partial<Parent> = {}
): Parent => ({
	name,
	sides: pair(
		devices.map((d) => ({
			wallet: d.wallet,
			store: d.store,
			channelId: d.query.channelId,
			peer: d.query.peer
		}))
	),
	outpoint: point(channel.oldOutpoint),
	fundingKeys: [pub(keys[0]), pub(keys[1])],
	state: 0n,
	units,
	env: channel.env,
	context: channel.verification.context,
	...over
});
/** Era `era` at a state, `moved` of the taker's units with the giver. */
const eraParent = (
	era: Era,
	name: string,
	at: Pick<Parent, 'outpoint' | 'fundingKeys' | 'state' | 'prior'>,
	total: bigint,
	moved = 0n
): Parent => {
	const t = taker(era).me;
	const units: [bigint, bigint] = t
		? [moved, total - moved]
		: [total - moved, moved];
	const s = era.seats[0];
	return {
		name: `${era.name}, ${name}`,
		sides: pair(
			era.seats.map((x) => ({
				wallet: x.p.s.wallet,
				// The rows as they stand now: the era goes on.
				store: storeOf(allRows(x.store)),
				channelId: x.channelId,
				peer: x.peer
			}))
		),
		...at,
		units: { [partsOf(rowsOf(s.store), s.attempt).assetId]: units },
		env: era.x.env,
		context:
			s.p.s.wallet.freighter.verifierContext() as unknown as proof.VerifierContext
	};
};
const seedAt = (
	era: Era
): Pick<Parent, 'outpoint' | 'fundingKeys' | 'state' | 'prior'> => ({
	outpoint: recordFunding(era).outpoint,
	fundingKeys: [pub(CANDIDATE[0]), pub(CANDIDATE[1])],
	state: era.N,
	prior: seedDigest(era)
});
/** The units an era's funding locks, from its proofs alone: they hold a change output's too. */
const lockedUnits = (funding: EraFunding): bigint =>
	fundingFiles(funding.proofs).files.reduce((n, file) => {
		const last = proof.decodeProof(
			file.proofs[file.proofs.length - 1].proofBytes
		);
		return last.inclusionProof.outputIndex === funding.index
			? n + last.asset.amount
			: n;
	}, 0n);

describe("the wallet host's cooperative close (#202 TC2)", function () {
	this.timeout(600000);
	before(function () {
		// Generation 5 parents need the engine's payout revocation keys.
		if (!revocable()) this.skip();
	});

	let channel: Opened;
	let devices: Device[];
	let id: string;
	/** An opening at state 0: 410 units the opener's, 250 the acceptor's. */
	let opening: Parent;
	before(async () => {
		channel = await openChannel();
		devices = [await channel.device(0, 5), await channel.device(1, 5)];
		await Promise.all(devices.map((d) => d.importConfirmed(true)));
		id = hex(channel.idA);
		opening = openingParent('an opening', channel, devices, [41, 42], {
			[id]: [410n, 250n]
		});
	});

	/** Two issuances of one group, with rounds that moved units both ways. */
	let rounds: UpdateWorld;
	let grouped: Parent;
	/** The same channel while the units are in payments. */
	let paying: Parent;
	before(async () => {
		rounds = await openUpdateWorld(false, 5, {}, { payouts: true });
		const [a, b] = [hex(rounds.opened.idA), hex(rounds.opened.idB)];
		const at = (state: bigint, prior: Buffer, units: Parent['units']): Parent =>
			openingParent(
				'two issuances after rounds',
				rounds.opened,
				rounds.devices.map((d) => ({
					...d,
					store: storeOf(allRows(d.store))
				})) as Device[],
				[41, 42],
				units,
				{ state, prior }
			);
		const adds = [
			{ by: 0, assetId: a, units: 70n, preimage: sha('close A') },
			{ by: 1, assetId: b, units: 30n, preimage: sha('close B') }
		];
		const htlc = (n: number, me: number): UpdateHtlc => ({
			id: 0n,
			offeredBy: adds[n].by === me ? 'local' : 'peer',
			amountMsat: 2_000_000n,
			paymentHash: createHash('sha256').update(adds[n].preimage).digest(),
			cltvExpiry: 180 + n,
			allocations: [{ assetId: adds[n].assetId, units: adds[n].units }]
		});
		const [one, two] = [Buffer.alloc(32, 91), Buffer.alloc(32, 92)];
		await runRound(rounds, {
			state: 1,
			digest: one,
			changes: (me) =>
				[0, 1].map((n): UpdateChange => ({ kind: 'add', htlc: htlc(n, me) })),
			htlcs: (me) => [htlc(0, me), htlc(1, me)],
			walletGeneration: 5
		});
		paying = at(1n, one, {});
		await runRound(rounds, {
			state: 2,
			digest: two,
			priorDigest: one,
			changes: (me) =>
				[0, 1].map((n): UpdateChange => ({
					kind: 'fulfill',
					offeredBy: adds[n].by === me ? 'local' : 'peer',
					id: 0n,
					preimage: adds[n].preimage
				})),
			htlcs: () => [],
			walletGeneration: 5
		});
		grouped = at(2n, two, { [a]: [340n, 70n], [b]: [30n, 220n] });
	});
	after(() => {
		for (const w of rounds?.wallets ?? []) w.close();
	});

	/** An adopted splice of an opening, by the device that started it. */
	const spliced: Parent[] = [];
	before(async () => {
		for (const initiator of [0, 1] as const) {
			const own = await openChannel();
			const after = await adoptedSplice(own, initiator);
			spliced.push(
				openingParent(
					`an opening's splice started by ${initiator}`,
					own,
					after.devices as Device[],
					[45, 46],
					{ [hex(own.idA)]: [410n, 250n] },
					{
						outpoint: point({
							hash: proof.txid(after.parent.tx),
							index: after.parent.index
						})
					}
				)
			);
		}
	});

	describe('C: two hosts close a channel', () => {
		it('C1: an opening at state 0, through every member and the retain, each side with its own proofs, which verify once the close confirms', async () => {
			const s = await wholeClose(opening);
			expect(s.descriptions[0].outputs.map((o) => [o.owner, o.kind]))
				.to.deep //
				.equal([
					['initiator', 'asset'],
					['acceptor', 'asset'],
					['initiator', 'bitcoin'],
					['acceptor', 'bitcoin']
				]);
			// The acceptor's whole balance: 330 beside its units, the rest its own.
			const [, B] = s.bitcoin.balances;
			expect(s.descriptions[0].outputs[1].valueSats).to.equal(330n);
			expect(s.descriptions[0].outputs[3].valueSats).to.equal(B - 330n);
			// Three keys a side, none doing the work of another.
			for (const i of [0, 1]) {
				const { consent, anchor, script } = s.keys(i);
				expect(
					new Set([consent, anchor, script].map((k) => k.pubKey)).size
				).to.equal(3);
			}
			// The members wrote their own rows alone.
			for (const i of [0, 1] as const) {
				const before = allRows(opening.sides[i].store);
				const after = allRows(s.stores[i]);
				for (const [key, value] of Object.entries(after))
					if (!key.startsWith(NAMESPACE))
						expect(value, key).to.equal(before[key]);
				expect(Object.keys(closeRows(s.stores[i])).sort()).to.deep.equal(
					[
						s.keysKey(i),
						s.attemptKey(i),
						...['auth', 'consent', 'final'].map((p) => s.partKey(p))
					].sort()
				);
			}
		});

		it('C1: a repeat of each member gives the same bytes and signs nothing more, and another digest of the engine gives another plan', async () => {
			const s = await (await Session.of(opening)).until('finalize');
			const kept = s.stores.map((store) => closeRows(store));
			const calls = s.watched.map((w) => w.calls.length);
			expect(
				await s.both((i) => s.hosts[i].proposeClose(s.context(i)))
			).to.deep.equal(s.raws);
			for (const i of [0, 1] as const) {
				expect(await s.plans[i].consent()).to.deep.equal(s.consents[i]);
				expect(await s.plans[i].authorize(s.consents)).to.deep.equal(
					s.auths[i]
				);
				expect(await s.plans[i].finalize(s.consents, s.auths)).to.deep.equal(
					s.finals[i]
				);
				expect(s.watched[i].calls.length).to.equal(calls[i]);
				expect(closeRows(s.stores[i])).to.deep.equal(kept[i]);
			}
			const other = await s.hosts[0].prepareClose(
				s.context(0),
				s.raws,
				s.bitcoin,
				Buffer.alloc(32, 0x78)
			);
			expect(hex(other.digest)).to.not.equal(hex(s.plans[0].digest));
		});

		it('C1: a buffer the caller overwrites once a member runs changes nothing of the close', async () => {
			const s = await (await Session.of(opening)).until('authorize');
			const run = async <V>(
				call: (own: <T extends Buffer[]>(...given: T) => T) => Promise<V>
			): Promise<V> => {
				const given: Buffer[] = [];
				const done = call((...raws) => {
					const copies = raws.map((raw) => Buffer.from(raw)) as typeof raws;
					given.push(...copies);
					return copies;
				});
				for (const raw of given) raw.fill(0);
				return done;
			};
			type Own = Parameters<Parameters<typeof run>[0]>[0];
			const facts = (own: Own): IAssetCloseBitcoin => ({
				...s.bitcoin,
				fundingKeys: own(...s.bitcoin.fundingKeys),
				fundingRoot: own(s.bitcoin.fundingRoot)[0],
				scripts: own(...s.bitcoin.scripts)
			});
			const context = (own: Own): IAssetCloseContext => {
				const { oldOutpoint } = s.state();
				return s.context(0, {
					attempt: own(s.attempt)[0],
					oldOutpoint: { ...oldOutpoint, hash: own(oldOutpoint.hash)[0] }
				});
			};
			expect(
				await run((own) =>
					s.hosts[0].describeClose(context(own), own(...s.raws), facts(own))
				)
			).to.deep.equal(s.descriptions[0]);
			const plan = await run((own) =>
				s.hosts[0].prepareClose(
					context(own),
					own(...s.raws),
					facts(own),
					own(s.layoutDigest)[0]
				)
			);
			expect(hex(plan.digest)).to.equal(hex(s.plans[0].digest));
			// The peer's own answer, from copies it overwrites.
			const final = await run((own) =>
				plan.finalize(own(...s.consents), own(...s.auths))
			);
			await s.finalize();
			expect(final).to.deep.equal(s.finals[1]);
		});

		it('C2, C7: after rounds that moved two issuances both ways', async () => {
			await wholeClose(grouped);
		});

		it('C3: after a splice each side started in turn, the units each holder its own', async () => {
			for (const parent of spliced) await wholeClose(parent);
		});

		it('C6: taproot scripts at both sides and at either, each opened by its owner alone with the authorization', async () => {
			const keys = [pub(71), pub(72)];
			for (const taproot of [
				[true, true],
				[true, false],
				[false, true]
			]) {
				const s = await Session.of(opening, {
					scripts: pair(
						taproot.map((on, i) => (on ? bip86(keys[i]) : p2wpkh(i + 1)))
					)
				});
				s.watched.forEach((w, i) => (w.taproot = [pub(73), keys[i]]));
				await s.until('finalize');
				await checkClose(s);
				expect(
					s.auths.map((raw) => unpack<{ plainKey?: string }>(raw).plainKey)
				).to.deep.equal(
					taproot.map((on, i) => (on ? hex(keys[i]) : undefined))
				);
			}
		});

		it('C6: a taproot address this wallet has no key for is refused at describe with nothing signed, and one no output pays needs none', async () => {
			const refused = throws(
				'This close pays a taproot address this wallet has no key for'
			);
			const scripts: AssetOpenPair<Buffer> = [bip86(pub(71)), bip86(pub(72))];
			for (const taproot of [undefined, [], [pub(73)]]) {
				const s = await (await Session.of(opening, { scripts })).propose();
				for (const w of s.watched) w.taproot = taproot;
				for (const i of [0, 1])
					expect(await outcome(() => s.describeOne(i))).to.deep.equal(refused);
				expect(await outcome(() => s.prepareOne(0))).to.deep.equal(refused);
				expect(s.watched.flatMap((w) => w.calls)).to.not.include('sign');
			}
			// A wallet that answers another key than the script's.
			const s = await (await Session.of(opening, { scripts })).propose();
			const host = new DualCloseHost(s.stores[0]);
			const wallet = Object.assign(
				Object.create(opening.sides[0].wallet) as AssetLightningWallet,
				{
					anchor: {
						noAssetAllocations: (): { internalKey: Buffer }[] => [
							{ internalKey: pub(72) }
						]
					}
				}
			);
			host.attach(wallet, NO_HISTORY);
			expect(
				await outcome(() => host.describeClose(s.context(0), s.raws, s.bitcoin))
			).to.deep.equal(refused);
			// An acceptor whose whole balance lies beside its units.
			const total = s.bitcoin.fundingSats;
			const small = await (
				await Session.of(opening, {
					scripts: [p2wpkh(1), scripts[1]],
					balances: [total - 600n, 600n]
				})
			).until('finalize');
			await checkClose(small);
			expect(small.descriptions[0].outputs.length).to.equal(3);
			expect(unpack<object>(small.auths[1])).to.not.have.property('plainKey');
		});

		it('C7: a side with no satoshis, its units in an output the opener pays for', async () => {
			const { bitcoin } = await Session.of(opening);
			const s = await wholeClose(opening, {
				balances: [bitcoin.fundingSats, 0n]
			});
			expect(
				s.descriptions[0].outputs.map((o) => [o.owner, o.kind])
			).to.deep.equal([
				['initiator', 'asset'],
				['acceptor', 'asset'],
				['initiator', 'bitcoin']
			]);
			expect(s.descriptions[0].outputs[1].valueSats).to.equal(330n);
		});

		it("C8: one host's ledger in another order gives equal digests", async () => {
			const s = await (await Session.of(grouped)).propose();
			const load = generation.loadWalletSpliceParent;
			const module = generation as { loadWalletSpliceParent: typeof load };
			let turned = 0;
			module.loadWalletSpliceParent = async (
				wallet,
				store,
				ctx
			): ReturnType<typeof load> => {
				const read = await load(wallet, store, ctx);
				if (store !== s.stores[1]) return read;
				turned++;
				return {
					...read,
					parent: {
						...read.parent,
						balances: [...read.parent.balances].reverse(),
						histories: [...read.parent.histories].reverse()
					}
				};
			};
			try {
				for (const step of STEPS.slice(1)) await s[step]();
			} finally {
				module.loadWalletSpliceParent = load;
			}
			expect(turned).to.equal(2);
			await checkClose(s);
		});
	});

	describe('C4: conversion eras', () => {
		/**
		 * One era closed at its seed, after rounds, over an in-era splice and
		 * after rounds over that. Each parent is closed as it stands: a
		 * splice's adoption archives the funding before it.
		 */
		const walk = async (
			w: 1 | 2,
			N: '0' | '4',
			initiator: 0 | 1
		): Promise<void> => {
			const era = await world(w, N);
			const record = recordFunding(era);
			const total = lockedUnits(record);
			const at = seedAt(era);
			await wholeClose(eraParent(era, 'its seed', at, total));
			// Rounds over the record funding, on copies: the era itself is spliced.
			const paid: Era = {
				...era,
				seats: pair(era.seats.map((s) => copyOf(s, rowsOf(s.store))))
			};
			const first = await paidRounds(paid, record, `close ${w}${N} record`);
			await wholeClose(
				eraParent(
					paid,
					'after rounds',
					{ ...at, state: first.state, prior: first.digest },
					total,
					70n
				)
			);
			const child = await spliceOf(era, {
				tag: nextTag(),
				initiator,
				select: spliceOut(era),
				stateNumber: era.N,
				priorDigest: at.prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			const over = {
				...at,
				outpoint: child.child[0].outpoint,
				fundingKeys: pair(child.keys.map(pub))
			};
			const name = `a splice started by ${initiator}`;
			await wholeClose(eraParent(era, name, over, total - 10n));
			const last = await paidRounds(
				era,
				childFunding(era, child),
				`close ${w}${N} child`
			);
			await wholeClose(
				eraParent(
					era,
					name + ' and rounds',
					{ ...over, state: last.state, prior: last.digest },
					total - 10n,
					70n
				)
			);
		};
		for (const [w, N, initiator] of [
			[1, '0', 0],
			[1, '4', 1],
			[2, '0', 1],
			[2, '4', 0]
		] as const)
			it(`C3, C4, C7: role world ${w} at a seed of ${N}: the seed with every unit at one side, after rounds, and over a splice that side ${initiator} started, before and after rounds`, async () => {
				await walk(w, N, initiator);
			});

		let apa: Era;
		it('C4: era 2 of a channel that went to bitcoin and back', async () => {
			const { era, planted } = await apaWorld();
			apa = era;
			for (const [i, s] of era.seats.entries())
				s.store.transaction((tx) => {
					for (const [key, value] of Object.entries(planted[i]))
						tx.put(key, value);
				});
			const record = recordFunding(era);
			await wholeClose(
				eraParent(era, 'its seed as era 2', seedAt(era), lockedUnits(record))
			);
		});

		it('F3: a held channel and a seed the engine and the host read apart refuse', async () => {
			const era = apa;
			const at = eraParent(era, 'its seed', seedAt(era), 1n);
			const s = era.seats[0];
			const { record } = partsOf(rowsOf(s.store), s.attempt);
			const cases: [string, Rows, string][] = [
				...holdsOf(era, s).map((h): [string, Rows, string] => [
					h.name,
					h.rows,
					T.held
				]),
				[
					'a mismatch',
					{ ...rowsOf(s.store), [mismatchKey(record.finalDigest)]: '{}' },
					T.mismatch
				]
			];
			expect(cases.length).to.equal(4);
			for (const [name, rows, text] of cases) {
				const x = await (await Session.of(at)).propose();
				// The rows the state adds, over the proposed attempt.
				x.stores[0].transaction((tx) => {
					for (const [key, value] of Object.entries(
						adoptedRows(rows, {})
					).concat(Object.entries(rows)))
						tx.put(key, value);
				});
				const kept = allRows(x.stores[0]);
				for (const run of [
					(): Promise<unknown> => x.hosts[0].proposeClose(x.context(0)),
					(): Promise<unknown> => x.describeOne(0),
					(): Promise<unknown> => x.prepareOne(0)
				])
					expect(await outcome(run), name).to.deep.equal(throws(text));
				expect(allRows(x.stores[0]), name).to.deep.equal(kept);
			}
		});

		it("F4: a store restored with a conversion's locator refuses all three members", async () => {
			const at = eraParent(apa, 'its seed', seedAt(apa), 1n);
			await refusesRestored(at, 'tap/recovery/v1/conversion-locator/');
		});
	});

	/** Every member but the store's own refuses once `parent`'s store is a restored one, its other rows whole. */
	const refusesRestored = async (
		parent: Parent,
		locator: string
	): Promise<void> => {
		const s = await (await Session.of(parent)).propose();
		for (const i of [0, 1]) {
			const restored = storeOf({});
			restoreAssetLightningBackup(
				restored,
				assetLightningBackup(parent.sides[i].store),
				{ assetConversion: true }
			);
			const rows = allRows(restored);
			s.stores[i].transaction((tx) => {
				for (const [key, value] of Object.entries(rows))
					if (key === 'tap/channel/v1/restored' || key.startsWith(locator))
						tx.put(key, value);
			});
			expect(
				Object.keys(allRows(s.stores[i])).filter((k) => k.startsWith(locator))
			).to.have.length(1);
			const kept = allRows(s.stores[i]);
			for (const run of [
				(): Promise<unknown> => s.hosts[i].proposeClose(s.context(i)),
				(): Promise<unknown> => s.describeOne(i),
				(): Promise<unknown> => s.prepareOne(i)
			])
				expect(await outcome(run)).to.deep.equal(
					throws(
						'ERR_BEIGNET_LN_RECOVERY A restored payout wallet cannot close a channel cooperatively'
					)
				);
			expect(allRows(s.stores[i])).to.deep.equal(kept);
		}
	};

	describe("C5: through the engine's own agreement", () => {
		interface Agreement {
			agreement: Buffer;
			consent(): Promise<Buffer>;
			authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
			finalize(
				consents: AssetOpenPair<Buffer>,
				auths: AssetOpenPair<Buffer>
			): Promise<{ transaction: Transaction; finalDigest: Buffer }>;
		}
		let prepareAssetCloseAgreement: (
			host: DualCloseHost,
			ctx: IAssetCloseContext,
			facts: IAssetCloseBitcoin,
			offered: AssetOpenPair<Buffer>
		) => Promise<Agreement>;
		before(function () {
			try {
				const load = createRequire(__filename);
				const lib = path.dirname(load.resolve('beignet/lightning'));
				({ prepareAssetCloseAgreement } = load(
					path.join(lib, 'channel/asset-close-agreement.js')
				) as { prepareAssetCloseAgreement: typeof prepareAssetCloseAgreement });
			} catch {
				// An engine before the asset close.
				this.skip();
			}
		});

		it('it takes both sides of an opening, of the splices each side started and of an era', async () => {
			const era = await world(2, '4');
			const record = recordFunding(era);
			for (const parent of [
				opening,
				grouped,
				...spliced,
				eraParent(era, 'its seed', seedAt(era), lockedUnits(record))
			]) {
				const s = await (await Session.of(parent)).propose();
				const agreed = await s.both((i) =>
					prepareAssetCloseAgreement(
						s.hosts[i],
						s.context(i),
						s.bitcoin,
						s.raws
					)
				);
				expect(hex(agreed[0].agreement), parent.name).to.equal(
					hex(agreed[1].agreement)
				);
				const consents = await s.both((i) => agreed[i].consent());
				const auths = await s.both((i) => agreed[i].authorize(consents));
				const finals = await s.both((i) => agreed[i].finalize(consents, auths));
				expect(hex(finals[0].finalDigest), parent.name).to.equal(
					hex(finals[1].finalDigest)
				);
				for (const i of [0, 1] as const) {
					const txid = finals[i].transaction.getId();
					expect(s.final(i).txid, parent.name).to.equal(txid);
					await s.hosts[i].retainClose({
						channelId: parent.sides[i].channelId,
						peer: parent.sides[i].peer,
						attempt: Buffer.from(s.attempt),
						finalDigest: hex(finals[i].finalDigest),
						txid
					});
					expect(s.row(i).retained?.txid, parent.name).to.equal(txid);
				}
			}
		});
	});

	describe('F: what a close refuses', () => {
		it("F1: a fact that differs from the channel's funding, and balances that do not sum to it", async () => {
			const s = await (await Session.of(opening)).propose();
			const b = s.bitcoin;
			const funding = "Asset close facts differ from the channel's funding";
			const sum = 'Asset close balances differ from the funding value';
			const [O, B] = b.balances;
			const cases: [string, Partial<IAssetCloseBitcoin>, string][] = [
				['root', { fundingRoot: Buffer.alloc(32, 1) }, funding],
				[
					'value',
					{ fundingSats: b.fundingSats + 1n, balances: [O + 1n, B] },
					funding
				],
				['an opener key', { fundingKeys: [pub(43), pub(42)] }, funding],
				['an acceptor key', { fundingKeys: [pub(41), pub(43)] }, funding],
				['two short', { balances: [O - 2n, B] }, sum],
				['one over', { balances: [O, B + 1n] }, sum],
				['below zero', { balances: [b.fundingSats + 1n, -1n] }, sum]
			];
			for (const [name, change, text] of cases) {
				s.bitcoin = { ...b, ...change };
				for (const i of [0, 1]) {
					expect(await outcome(() => s.describeOne(i)), name).to.deep.equal(
						throws(text)
					);
					expect(await outcome(() => s.prepareOne(i)), name).to.deep.equal(
						throws(text)
					);
				}
			}
			s.bitcoin = { ...b, balances: [O - 1n, B] };
			await s.describe();
			expect(s.descriptions[0]).to.deep.equal(s.descriptions[1]);
		});

		it("F1: a context whose role is not the channel's, or out of form", async () => {
			const s = await Session.of(opening);
			for (const i of [0, 1])
				expect(
					await outcome(() =>
						s.hosts[i].proposeClose(s.context(i, { isInitiator: i === 1 }))
					)
				).to.deep.equal(throws("Asset close role differs from the channel's"));
			for (const over of [
				{ isInitiator: undefined },
				{ isInitiator: 1 },
				{ walletGeneration: 4 },
				{ walletGeneration: undefined }
			])
				expect(
					await outcome(() =>
						s.hosts[0].proposeClose(
							s.context(0, over as unknown as Partial<IAssetCloseContext>)
						)
					)
				).to.deep.equal(throws('Invalid asset close context'));
			expect(s.stores.map(closeRows)).to.deep.equal([{}, {}]);
		});

		it('F2: units in a payment', async () => {
			const s = await (await Session.of(paying)).propose();
			for (const run of [
				(): Promise<unknown> => s.describeOne(0),
				(): Promise<unknown> => s.describeOne(1),
				(): Promise<unknown> => s.prepareOne(0)
			])
				expect(await outcome(run)).to.deep.equal(
					throws('This channel has units in a payment and cannot close yet')
				);
		});

		it('F3: a generation 4 opening, another peer, a stale parent and an ended session, each writing nothing', async () => {
			const old = [await channel.device(0, 4), await channel.device(1, 4)];
			await Promise.all(old.map((d) => d.importConfirmed(true)));
			const four = await Session.of(opening);
			for (const i of [0, 1])
				four.stores[i].transaction((tx) => {
					for (const [key, value] of Object.entries(allRows(old[i].store)))
						tx.put(key, value);
				});
			expect(
				await outcome(() => four.hosts[0].proposeClose(four.context(0)))
			).to.deep.equal(throws(T.state));
			const s = await Session.of(opening);
			expect(
				await outcome(() =>
					s.hosts[0].proposeClose(s.context(0, { peer: hex(pub(29)) }))
				)
			).to.deep.equal(throws(T.noOpening));
			s.live[0] = {
				...s.state(),
				stateNumber: 1n,
				priorDigest: Buffer.alloc(32, 9)
			};
			expect(
				await outcome(() => s.hosts[0].proposeClose(s.context(0)))
			).to.deep.equal(throws(T.state));
			s.live[0] = undefined;
			expect(
				await outcome(() => s.hosts[0].proposeClose(s.context(0)))
			).to.deep.equal(throws(T.state));
			for (const x of [four, s])
				expect(x.stores.map(closeRows)).to.deep.equal([{}, {}]);
		});

		it('F3: another network than regtest, and a host not started', async () => {
			const s = await (await Session.of(opening)).propose();
			const members = (host: DualCloseHost): (() => Promise<unknown>)[] => [
				(): Promise<unknown> => host.proposeClose(s.context(0)),
				(): Promise<unknown> =>
					host.describeClose(s.context(0), s.raws, s.bitcoin),
				(): Promise<unknown> =>
					host.prepareClose(s.context(0), s.raws, s.bitcoin, s.layoutDigest)
			];
			const [host] = s.hosts;
			host.detach();
			for (const run of members(host))
				expect(await outcome(run)).to.deep.equal(
					throws(
						'ERR_BEIGNET_LN_NOT_READY asset channels have not started on this wallet'
					)
				);
			host.attach(
				Object.assign(
					Object.create(opening.sides[0].wallet) as AssetLightningWallet,
					{ network: 'mainnet' }
				),
				NO_HISTORY
			);
			for (const run of members(host))
				expect(await outcome(run)).to.deep.equal(
					throws('An asset channel closes cooperatively on regtest only')
				);
		});

		it("F4: a store restored with an opening's locator refuses all three members", async () => {
			await refusesRestored(opening, 'tap/recovery/v1/dual-opening/');
		});

		it('an opener that cannot pay, and a digest of the engine out of form', async () => {
			const s = await (await Session.of(opening)).propose();
			const b = s.bitcoin;
			s.bitcoin = { ...b, balances: [0n, b.fundingSats] };
			expect(await outcome(() => s.describeOne(1))).to.deep.equal(
				throws("The channel's opener cannot pay for this close at this feerate")
			);
			s.bitcoin = b;
			expect(
				await outcome(() =>
					s.hosts[0].prepareClose(
						s.context(0),
						s.raws,
						b,
						Buffer.alloc(31, 0x77)
					)
				)
			).to.have.property('throws');
			expect(Object.keys(s.kept(0))).to.deep.equal([s.attemptKey(0)]);
		});
	});

	describe('P: a hostile peer', () => {
		it("P1: a proposal of another attempt, with an extra field, with this side's keys, and this side's own changed", async () => {
			const s = await (await Session.of(opening)).propose();
			const peer = JSON.parse(s.raws[1].toString('utf8')) as Record<
				string,
				unknown
			>;
			const own = JSON.parse(s.raws[0].toString('utf8')) as typeof peer;
			const form = 'Unexpected asset close proposal';
			const copied = "The peer's asset close proposal repeats this side's key";
			const cases: [string, AssetOpenPair<Buffer>, string][] = [
				[
					'attempt',
					[s.raws[0], pack({ ...peer, attempt: 'ab'.repeat(32) })],
					form
				],
				['field', [s.raws[0], pack({ ...peer, note: 1 })], form],
				[
					'consent key',
					[s.raws[0], pack({ ...peer, consentKey: own.consentKey })],
					copied
				],
				[
					'script key',
					[s.raws[0], pack({ ...peer, scriptKey: own.scriptKey })],
					copied
				],
				[
					'own',
					[pack({ ...own, anchorKey: peer.anchorKey }), s.raws[1]],
					"Asset close proposals differ from this side's own"
				]
			];
			for (const [name, raws, text] of cases)
				expect(await outcome(() => s.describeOne(0, raws)), name).to.deep.equal(
					throws(text)
				);
			expect(Object.keys(s.kept(0))).to.deep.equal([s.attemptKey(0)]);
		});

		it('P2: an authorization with a missing, extra, short or foreign signature, or a key it needs not or a wrong one, is refused at finalize with nothing kept; the honest one then passes', async () => {
			const keys = [pub(71), pub(72)];
			const s = await Session.of(grouped, {
				scripts: [p2wpkh(1), bip86(keys[1])]
			});
			s.watched[1].taproot = [keys[1]];
			await s.until('authorize');
			const [own, peer] = s.auths.map((raw) =>
				unpack<{ signatures: string[]; plainKey?: string }>(raw)
			);
			expect([own.signatures.length, peer.signatures.length]).to.deep.equal([
				2, 2
			]);
			const signed = peer.signatures;
			const foreign = hex(sign(Buffer.alloc(32, 5), 99));
			const hostile: Record<string, object> = {
				missing: { ...peer, signatures: signed.slice(1) },
				none: { ...peer, signatures: [] },
				extra: { ...peer, signatures: [...signed, foreign] },
				short: { ...peer, signatures: [signed[0].slice(2), signed[1]] },
				foreign: { ...peer, signatures: [foreign, signed[1]] },
				swapped: { ...peer, signatures: [signed[1], signed[0]] },
				'no key': { version: 1, signatures: signed },
				'a wrong key': { ...peer, plainKey: hex(keys[0]) },
				'a key off the curve': { ...peer, plainKey: '02' + 'ff'.repeat(32) },
				'an extra field': { ...peer, note: 1 },
				'another version': { ...peer, version: 2 },
				'a list out of form': { ...peer, signatures: 'ab' }
			};
			for (const [name, change] of Object.entries(hostile)) {
				expect(
					await outcome(() =>
						s.plans[0].finalize(s.consents, [s.auths[0], pack(change)])
					),
					name
				).to.have.property('throws');
				expect(allRows(s.stores[0])[s.partKey('final')], name).to.equal(
					undefined
				);
			}
			for (const name of ['missing', 'extra', 'short', 'an extra field'])
				expect(
					await outcome(() =>
						s.plans[0].finalize(s.consents, [s.auths[0], pack(hostile[name])])
					),
					name
				).to.deep.equal(throws('Invalid asset close authorization'));
			// A key at the side whose script needs none.
			expect(
				await outcome(() =>
					s.plans[1].finalize(s.consents, [
						pack({ ...own, plainKey: hex(keys[0]) }),
						s.auths[1]
					])
				)
			).to.have.property('throws');
			// A consent that is not the peer's signs nothing and completes nothing.
			expect(
				await outcome(() =>
					s.plans[0].finalize([s.consents[0], s.consents[0]], s.auths)
				)
			).to.have.property('throws');
			await s.finalize();
			await checkClose(s);
		});

		it("the peer's consent is checked before anything is signed", async () => {
			const s = await (await Session.of(opening)).until('consent');
			const before = s.watched[0].calls.length;
			expect(
				await outcome(() =>
					s.plans[0].authorize([
						s.consents[0],
						sign(Buffer.from(s.plans[0].digest), 98)
					])
				)
			).to.have.property('throws');
			expect(s.watched[0].calls.length).to.equal(before);
		});
	});

	describe('the signatures', () => {
		/** `ts-tap`'s lightning exports as the source reads them, some replaced while `run` runs. */
		const withCore = async <V>(
			over: Partial<typeof lightning>,
			run: () => Promise<V>
		): Promise<V> => {
			const tap = createRequire(__filename)('ts-tap') as {
				lightning: typeof lightning;
			};
			const real = tap.lightning;
			tap.lightning = new Proxy(real, {
				get: (_t, key): unknown =>
					key in over ? over[key as keyof typeof over] : Reflect.get(real, key)
			});
			try {
				return await run();
			} finally {
				tap.lightning = real;
			}
		};

		it("only a spend of this parent, at its joint script key and of an issuance it holds, takes this side's share", async () => {
			const real = (
				createRequire(__filename)('ts-tap') as { lightning: typeof lightning }
			).lightning.authorizeDualFunding;
			const changes: Record<
				string,
				(s: lightning.DualFundingSpend) => lightning.DualFundingSpend
			> = {
				outpoint: (x) => ({
					...x,
					outpoint: { hash: x.outpoint.hash, index: x.outpoint.index + 1 }
				}),
				'script key': (x) => ({ ...x, scriptKey: pub(3) }),
				issuance: (x) => ({ ...x, assetId: Buffer.alloc(32, 3) })
			};
			for (const [name, change] of Object.entries(changes)) {
				const s = await (await Session.of(opening)).until('consent');
				const signs = (): number =>
					s.watched[0].calls.filter((c) => c === 'sign').length;
				const before = signs();
				expect(
					await outcome(() =>
						withCore(
							{ authorizeDualFunding: (...a) => real(...a).map(change) },
							() => s.plans[0].authorize(s.consents)
						)
					),
					name
				).to.deep.equal(throws('Unexpected asset close signing input'));
				expect(signs(), name).to.equal(before);
				expect(allRows(s.stores[0])[s.partKey('auth')], name).to.equal(
					undefined
				);
			}
		});

		it('a funding already spent is not authorized', async () => {
			const s = await (await Session.of(opening)).until('consent');
			devices[0].flags.unspent = false;
			const before = s.watched[0].calls.length;
			try {
				expect(
					await outcome(() => s.plans[0].authorize(s.consents))
				).to.deep.equal(
					throws('The channel funding this close spends was spent')
				);
			} finally {
				devices[0].flags.unspent = true;
			}
			// Read, and nothing signed after it.
			expect(s.watched[0].calls.slice(before)).to.deep.equal(['unspent']);
			expect(allRows(s.stores[0])[s.partKey('auth')]).to.equal(undefined);
		});

		it('a state that moved on is not signed, before the work of a call or during it', async () => {
			const s = await (await Session.of(opening)).until('prepare');
			const state = s.live[0];
			const calls: [string, () => Promise<unknown>][] = [
				['consent', (): Promise<unknown> => s.plans[0].consent()],
				['auth', (): Promise<unknown> => s.plans[0].authorize(s.consents)],
				[
					'final',
					(): Promise<unknown> => s.plans[0].finalize(s.consents, s.auths)
				]
			];
			for (const [part, call] of calls) {
				s.live[0] = undefined;
				const before = s.watched[0].calls.length;
				expect(await outcome(call), part).to.deep.equal(throws(T.state));
				expect(s.watched[0].calls.length, part).to.equal(before);
				s.live[0] = state;
				if (part !== 'final') {
					s.watched[0].hook = (): void => void (s.live[0] = undefined);
					expect(await outcome(call), part).to.deep.equal(throws(T.state));
					s.watched[0].hook = undefined;
				}
				expect(allRows(s.stores[0])[s.partKey(part)], part).to.equal(undefined);
				s.live[0] = state;
				if (part === 'consent') await s.consent();
				if (part === 'auth') await s.authorize();
			}
		});
	});

	describe('A: abandons', () => {
		it('A1: an abandon after any step leaves the key set alone, and every later member refuses', async () => {
			for (const [n, step] of STEPS.entries()) {
				const s = await (await Session.of(opening)).until(step);
				const keys = closeRows(s.stores[0])[s.keysKey(0)];
				await s.abandonOne(0);
				expect(closeRows(s.stores[0]), step).to.deep.equal({
					[s.keysKey(0)]: keys
				});
				const later: (() => Promise<unknown>)[] = [
					(): Promise<unknown> => s.describeOne(0),
					(): Promise<unknown> => s.prepareOne(0)
				];
				if (n >= 2) later.push((): Promise<unknown> => s.plans[0].consent());
				if (n >= 3)
					later.push((): Promise<unknown> => s.plans[0].authorize(s.consents));
				if (n >= 4)
					later.push((): Promise<unknown> =>
						s.plans[0].finalize(s.consents, s.auths)
					);
				if (n >= 5) later.push((): Promise<unknown> => s.retainOne(0));
				for (const run of later)
					expect(await outcome(run), step).to.deep.equal(throws(ENDED));
				expect(closeRows(s.stores[0]), step).to.deep.equal({
					[s.keysKey(0)]: keys
				});
				// The peer's rows are its own.
				expect(Object.keys(s.kept(1)).length, step).to.be.greaterThan(0);
			}
		});

		it('A1: an abandon while a member waits, at each wait it has: the late member refuses and writes nothing', async () => {
			const members: [(typeof STEPS)[number] | undefined, string][] = [
				['propose', 'describe'],
				['propose', 'prepare'],
				['prepare', 'consent'],
				['consent', 'authorize']
			];
			const run = (s: Session, member: string): Promise<unknown> =>
				({
					describe: () => s.describeOne(0),
					prepare: () => s.prepareOne(0),
					consent: () => s.plans[0].consent(),
					authorize: () => s.plans[0].authorize(s.consents)
				})[member]!();
			for (const [step, member] of members) {
				const dry = await (await Session.of(opening)).until(step!);
				const from = dry.watched[0].calls.length;
				await run(dry, member);
				const waits = dry.watched[0].calls.length - from;
				expect(waits, member).to.be.greaterThan(0);
				for (let at = 0; at < waits; at++) {
					const s = await (await Session.of(opening)).until(step!);
					let n = 0;
					s.watched[0].hook = async (): Promise<void> => {
						if (n++ === at) await s.abandonOne(0);
					};
					expect(await outcome(() => run(s, member)), member).to.deep.equal(
						throws(ENDED)
					);
					expect(s.kept(0), member).to.deep.equal({});
				}
			}
		});

		it('A1: an abandon while a member waits for the wallet lock', async () => {
			for (const member of ['consent', 'authorize', 'finalize'] as const) {
				const before = STEPS[STEPS.indexOf(member) - 1];
				const s = await (await Session.of(opening)).until(before);
				let release!: () => void;
				const held = opening.sides[0].wallet.lock(
					'wallet',
					() => new Promise<void>((done) => (release = done))
				);
				const late = outcome(() =>
					member === 'consent'
						? s.plans[0].consent()
						: member === 'authorize'
							? s.plans[0].authorize(s.consents)
							: s.plans[0].finalize(s.consents, s.auths)
				);
				await s.abandonOne(0);
				release();
				await held;
				expect(await late, member).to.deep.equal(throws(ENDED));
				expect(s.kept(0), member).to.deep.equal({});
			}
		});

		it('A1: attempt A held while its keys are made, B proposed, A released: A refuses, and B keeps its row', async () => {
			const s = await Session.of(opening);
			const a = s.context(0);
			let ended = false;
			a.currentParent = (): IAssetCloseParent | undefined =>
				ended ? undefined : s.state();
			let release!: () => void;
			const gate = new Promise<void>((done) => (release = done));
			let reached!: () => void;
			const waiting = new Promise<void>((done) => (reached = done));
			s.watched[0].hook = (): Promise<void> => {
				reached();
				return gate;
			};
			const late = outcome(() => s.hosts[0].proposeClose(a));
			await waiting;
			// The engine's new session ends A before it starts B.
			ended = true;
			await s.hosts[0].abandonClose(a, 'replaced');
			expect(closeRows(s.stores[0])).to.deep.equal({});
			s.attempt = sha('close B');
			const b = s.hosts[0].proposeClose(s.context(0));
			release();
			expect(await late).to.deep.equal(throws(T.state));
			await b;
			expect(Object.keys(s.kept(0))).to.deep.equal([s.attemptKey(0)]);
			expect(s.watched[0].calls.filter((c) => c === 'derive').length).to.equal(
				3
			);
			// Called again after B: neither revived nor a sweep of B.
			expect(await outcome(() => s.hosts[0].proposeClose(a))).to.deep.equal(
				throws(T.state)
			);
			expect(Object.keys(s.kept(0))).to.deep.equal([s.attemptKey(0)]);
		});

		it('A2: an attempt this host never saw writes nothing, before a start too, nor does a repeat; and one of another peer refuses', async () => {
			const s = await (await Session.of(opening)).until('consent');
			const kept = closeRows(s.stores[0]);
			await s.abandonOne(0, { attempt: Buffer.alloc(32, 0xab) });
			await s.abandonOne(0, { channelId: 'ab'.repeat(32) });
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
			expect(
				await outcome(() => s.abandonOne(0, { peer: hex(pub(29)) }))
			).to.deep.equal(throws('Cannot abandon another asset close attempt'));
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
			s.restart(false);
			await s.abandonOne(0, { attempt: Buffer.alloc(32, 0xab) });
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
			await s.abandonOne(0);
			await s.abandonOne(0);
			expect(s.kept(0)).to.deep.equal({});
			const empty = storeOf({});
			await new DualCloseHost(empty).abandonClose(s.context(0), 'unknown');
			expect(allRows(empty)).to.deep.equal({});
		});

		it('A2: the abandon has written by the time it returns, before it is awaited', async () => {
			const s = await (await Session.of(opening)).until('consent');
			const done = s.abandonOne(0);
			expect(s.kept(0)).to.deep.equal({});
			await done;
		});

		it('A3: a retained attempt and a newer one beside it: each stays whole whatever becomes of the other', async () => {
			const s = await wholeClose(opening);
			const first = s.attempt;
			const kept = s.kept(0);
			s.attempt = sha('close newer');
			await s.until('consent');
			expect(Object.keys(s.kept(0)).length).to.equal(
				Object.keys(kept).length + 2
			);
			await s.abandonOne(0, { attempt: first });
			const both = s.kept(0);
			for (const [key, value] of Object.entries(kept))
				expect(both[key], key).to.equal(value);
			expect(both).to.include.keys(s.attemptKey(0), s.partKey('consent'));
			// The newer one still completes.
			await s.authorize();
			await s.finalize();
			await s.retainOne(0);
			for (const [key, value] of Object.entries(kept))
				expect(s.kept(0)[key], key).to.equal(value);
			expect(s.row(0).retained?.txid).to.equal(s.txid());
			// Nor does an end of the newer one touch either.
			const two = s.kept(0);
			await s.abandonOne(0);
			expect(s.kept(0)).to.deep.equal(two);
		});

		it('A4: twenty attempts leave one key set and one attempt, and none of another channel', async () => {
			const s = await Session.of(opening);
			const foreign = {
				[`${NAMESPACE}attempt/${'ab'.repeat(32)}/${'cd'.repeat(32)}`]: '{}'
			};
			s.stores[0].transaction((tx) => {
				for (const [key, value] of Object.entries(foreign)) tx.put(key, value);
			});
			for (let n = 0; n < 20; n++) {
				s.attempt = sha('close of twenty ' + n);
				await s.propose();
				if (n % 5 === 0) await s.until('consent');
			}
			expect(closeRows(s.stores[0])).to.have.all.keys(
				s.keysKey(0),
				s.attemptKey(0),
				...Object.keys(foreign)
			);
			expect(s.watched[0].calls.filter((c) => c === 'derive').length).to.equal(
				3
			);
		});

		it('A4: a channel with sixteen retained closes refuses a seventeenth, and keeps them all', async () => {
			const s = await wholeClose(opening);
			const row = s.kept(0)[s.attemptKey(0)];
			const plant = (n: number): void =>
				s.stores[0].transaction((tx) =>
					tx.put(s.attemptKey(0, sha('close retained ' + n)), row)
				);
			for (let n = 1; n < 15; n++) plant(n);
			s.attempt = sha('close sixteenth');
			await s.propose();
			await s.abandonOne(0);
			plant(15);
			const kept = closeRows(s.stores[0]);
			s.attempt = sha('close seventeenth');
			expect(
				await outcome(() => s.hosts[0].proposeClose(s.context(0)))
			).to.deep.equal(throws('This channel has too many unfinished closes'));
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
		});

		it('a retained close stays whole whatever abandon names it', async () => {
			const s = await wholeClose(opening);
			const kept = closeRows(s.stores[0]);
			await s.abandonOne(0);
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
			expect(
				await outcome(() => s.hosts[0].proposeClose(s.context(0)))
			).to.deep.equal(throws('This asset close is already retained'));
			await s.abandonOne(0);
			s.restart(false);
			await s.abandonOne(0);
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
			expect(s.final(0).receipts.length).to.equal(1);
		});

		it('a known attempt with another parent or another role refuses, and keeps its row', async () => {
			const s = await (await Session.of(grouped)).propose();
			const kept = closeRows(s.stores[0]);
			for (const change of [
				{ outpoint: '00'.repeat(32) + ':0' },
				{ stateNumber: '1' },
				{ priorDigest: 'ab'.repeat(32) },
				{ isInitiator: false }
			]) {
				const row = JSON.stringify({ ...s.row(0), ...change });
				s.stores[0].transaction((tx) => tx.put(s.attemptKey(0), row));
				for (const run of [
					(): Promise<unknown> => s.hosts[0].proposeClose(s.context(0)),
					(): Promise<unknown> => s.describeOne(0)
				])
					expect(await outcome(run)).to.deep.equal(
						throws('Asset close attempt changed its parent, peer or role')
					);
				expect(s.kept(0)).to.deep.equal({ [s.attemptKey(0)]: row });
				s.stores[0].transaction((tx) =>
					tx.put(s.attemptKey(0), kept[s.attemptKey(0)])
				);
			}
		});
	});

	describe('R: restarts and the retain', () => {
		it('R1: a restart after any step from finalize on reads the close back whole', async () => {
			const s = await (await Session.of(opening)).until('finalize');
			const before = s.stores.map(closeRows);
			s.restart();
			// The plan built again answers what was kept.
			const first = s.finals;
			const calls = s.watched.map((w) => w.calls.filter((c) => c === 'sign'));
			await s.prepare();
			await s.finalize();
			expect(s.finals).to.deep.equal(first);
			expect(
				s.watched.map((w) => w.calls.filter((c) => c === 'sign'))
			).to.deep.equal(calls);
			expect(s.stores.map(closeRows)).to.deep.equal(before);
			// The retain needs no start.
			s.restart(false);
			await s.both((i) => s.retainOne(i));
			const kept = s.stores.map(closeRows);
			s.restart(false);
			await s.both((i) => s.retainOne(i));
			expect(s.stores.map(closeRows)).to.deep.equal(kept);
			s.restart();
			await checkClose(s);
			// The retain changed the attempt's row alone.
			for (const i of [0, 1])
				expect(closeRows(s.stores[i])).to.deep.equal({
					...before[i],
					[s.attemptKey(i)]: kept[i][s.attemptKey(i)]
				});
		});

		it('R2: a repeat of the retain writes nothing; another digest or txid, no kept transaction, another peer or an ended attempt refuses', async () => {
			const s = await (await Session.of(opening)).until('authorize');
			const receipt = { txid: 'ab'.repeat(32) };
			expect(await outcome(() => s.retainOne(0, receipt))).to.deep.equal(
				throws('Asset close has no proofs of this transaction')
			);
			await s.finalize();
			expect(await outcome(() => s.retainOne(0, receipt))).to.deep.equal(
				throws('Asset close has no proofs of this transaction')
			);
			expect(
				await outcome(() => s.retainOne(0, { peer: hex(pub(29)) }))
			).to.deep.equal(throws(ENDED));
			expect(
				await outcome(() => s.retainOne(0, { channelId: 'ab'.repeat(32) }))
			).to.deep.equal(throws(ENDED));
			for (const over of [
				{ finalDigest: 'AB'.repeat(32) },
				{ txid: 'ab' },
				{ attempt: Buffer.alloc(31) }
			])
				expect(await outcome(() => s.retainOne(0, over))).to.have.property(
					'throws'
				);
			expect(s.row(0).retained).to.equal(undefined);
			// On disk before it returns.
			const done = s.retainOne(0);
			expect(s.row(0).retained?.txid).to.equal(s.txid());
			await done;
			const kept = closeRows(s.stores[0]);
			const transaction = s.stores[0].transaction.bind(s.stores[0]);
			let writes = 0;
			s.stores[0].transaction = (run): ReturnType<typeof run> =>
				transaction((tx) =>
					run(
						new Proxy(tx, {
							get: (t, key): unknown => {
								if (key === 'put' || key === 'remove') writes++;
								const value: unknown = Reflect.get(t, key);
								return typeof value === 'function' ? value.bind(t) : value;
							}
						})
					)
				);
			await s.retainOne(0);
			expect(writes).to.equal(0);
			for (const over of [{ finalDigest: 'ab'.repeat(32) }, receipt])
				expect(await outcome(() => s.retainOne(0, over))).to.deep.equal(
					throws('Asset close was retained as another')
				);
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
			await s.abandonOne(1);
			expect(await outcome(() => s.retainOne(1))).to.deep.equal(throws(ENDED));
			expect(s.kept(1)).to.deep.equal({});
		});

		it('a row out of form refuses, and is neither read past nor written over', async () => {
			const s = await (await Session.of(opening)).until('finalize');
			const text = throws('Unreadable asset close record');
			const rows = closeRows(s.stores[0]);
			const attempt = s.attemptKey(0),
				keys = s.keysKey(0),
				final = s.partKey('final');
			const json = (key: string): object => JSON.parse(rows[key]) as object;
			const cases: [string, string, () => Promise<unknown>][] = [];
			const propose = (): Promise<unknown> =>
				s.hosts[0].proposeClose(s.context(0));
			for (const bad of [
				'{',
				'null',
				JSON.stringify({ ...json(attempt), version: 2 }),
				JSON.stringify({ ...json(attempt), stateNumber: 0 }),
				JSON.stringify({ ...json(attempt), retained: {} }),
				rows[attempt] + ' '
			]) {
				cases.push([attempt, bad, propose]);
				cases.push([attempt, bad, (): Promise<unknown> => s.abandonOne(0)]);
				cases.push([attempt, bad, (): Promise<unknown> => s.retainOne(0)]);
			}
			cases.push([
				keys,
				JSON.stringify({ ...json(keys), anchor: undefined }),
				propose
			]);
			cases.push([
				keys,
				JSON.stringify({ ...json(keys), version: 2 }),
				(): Promise<unknown> => s.describeOne(0)
			]);
			for (const change of [
				{ version: 2 },
				{ txid: 'ab' },
				{ transaction: '' },
				{ receipts: undefined },
				{ receipts: [{ outputIndex: -1, assetId: id, file: 'AA==' }] },
				{ receipts: [{ outputIndex: 0, assetId: id, file: 'A' }] }
			]) {
				const bad = JSON.stringify({ ...json(final), ...change });
				cases.push([final, bad, (): Promise<unknown> => s.retainOne(0)]);
				cases.push([
					final,
					bad,
					(): Promise<unknown> => s.plans[0].finalize(s.consents, s.auths)
				]);
			}
			cases.push([
				s.partKey('consent'),
				'?',
				(): Promise<unknown> => s.plans[0].consent()
			]);
			for (const [key, bad, run] of cases) {
				s.stores[0].transaction((tx) => tx.put(key, bad));
				expect(await outcome(run), `${key} ${bad}`).to.deep.equal(text);
				expect(closeRows(s.stores[0])).to.deep.equal({ ...rows, [key]: bad });
				s.stores[0].transaction((tx) => tx.put(key, rows[key]));
			}
		});
	});

	it("K1: a retained close changes neither holder's claim of a force close", async () => {
		const own = await openUpdateWorld(false, 5, {}, { payouts: true });
		try {
			const channelOf = own.opened;
			const at = openingParent(
				'a channel to force close',
				channelOf,
				own.devices,
				[41, 42],
				{
					[hex(channelOf.idA)]: [410n, 0n],
					[hex(channelOf.idB)]: [0n, 250n]
				}
			);
			const s = await (await Session.of(at)).until('finalize');
			await s.both((i) => s.retainOne(i));
			// The opener's commitment, each holder claiming its own output.
			const { exits } = channelOf;
			const commit = tapchannelmsg.decodeCommitment(unhex(exits[0].proofs));
			const parentTx = commit.localAssets[0].proof.anchorTx;
			await channelOf.env.wallet.broadcast(parentTx);
			await channelOf.env.chain.waitForConfirmation(parentTx);
			const commitment = Transaction.fromBuffer(proof.encodeTx(parentTx));
			for (const i of [0, 1] as const) {
				const claims: [string, Rows][] = [];
				// Each claim derives the sweep's keys from the same place.
				const ring = at.sides[i].wallet.keys as unknown as {
					next: Map<number, number>;
				};
				const next = new Map(ring.next);
				for (const store of [
					storeOf(allRows(at.sides[i].store)),
					s.stores[i]
				]) {
					const before = closeRows(store);
					ring.next = new Map(next);
					const wallet = Object.assign(
						Object.create(at.sides[i].wallet) as AssetLightningWallet,
						{
							chain: Object.assign(Object.create(channelOf.env.chain), {
								isAnchorUnspent: async (
									op: { hash: Buffer; index: number },
									script: Buffer
								): Promise<boolean> =>
									op.hash.equals(commitment.getHash()) &&
									script.equals(commitment.outs[op.index].script)
							})
						}
					);
					const funding = new DualFundingWallet(
						wallet,
						store,
						{
							contribution: (): undefined => undefined,
							selectContribution: async (): Promise<never> => {
								throw Error('Unexpected opening');
							}
						},
						NO_HISTORY
					);
					try {
						const sweep = await funding.recoverOutput({
							candidate: {
								channelId: at.sides[i].channelId,
								fundingTxHex: own.tx.toHex(),
								fundingOutputIndex: 0,
								minimumDepth: 3,
								isInitiator: i === 0,
								inputs: []
							},
							walletGeneration: 5,
							virtualPayout: {
								channelId: at.sides[i].channelId,
								fundingTxid: own.tx.getId(),
								fundingOutputIndex: 0,
								stateNumber: '0',
								revocationPubkey: unhex(exits[0].payoutRevocationKey!)
							},
							parent: commitment,
							holder: i === 0 ? 'local' : 'remote',
							outputIndex: i,
							feeRate: 1,
							delay: i === 0 ? 12 : 1,
							exitProofs: unhex(exits[0].proofs),
							fundingProofs: encodeFundingEvidence(
								channelOf.attempt,
								channelOf.result.prove().map((r) => r.provenance)
							),
							signSweep: () => [Buffer.alloc(64)]
						} as unknown as IAssetOpeningPayout);
						expect(sweep, String(i)).to.not.equal(undefined);
						expect(closeRows(store)).to.deep.equal(before);
						claims.push([
							sweep!.toHex(),
							Object.fromEntries(
								Object.entries(allRows(store)).filter(
									([key]) => !key.startsWith(NAMESPACE)
								)
							)
						]);
					} finally {
						funding.close();
					}
				}
				expect(claims[1], String(i)).to.deep.equal(claims[0]);
			}
		} finally {
			for (const w of own.wallets) w.close();
		}
	});

	it('SCAN: nothing outside the three new files names the host or its rows, and a backup carries none of them', async () => {
		const src = path.join(__dirname, '../src');
		const files = (readdirSync(src, { recursive: true }) as string[]).filter(
			(f) => f.endsWith('.ts')
		);
		expect(files.length).to.be.greaterThan(50);
		const naming = files.filter((f) =>
			/DualCloseHost|dual-close\/v1\//.test(
				readFileSync(path.join(src, f), 'utf8')
			)
		);
		expect(naming.sort()).to.deep.equal([
			'lightning-close-store.ts',
			'lightning-dual-close.ts'
		]);
		const s = await wholeClose(opening);
		const { rows } = assetLightningBackup(s.stores[0]);
		expect(rows.length).to.be.greaterThan(0);
		expect(JSON.stringify(rows)).to.not.include('dual-close');
	});
});
