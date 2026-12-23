import { expect } from 'chai';
import { createHash } from 'crypto';
import { proof, tapgarden, type tapfreighter } from '../../../src';
import type { lightning } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import type { Env } from '../../../tests/unit/tapgarden_fixtures';
import type {
	CloseAttempt,
	CloseFinal,
	CloseKeys
} from '../src/lightning-close-store';
import { DualCloseHost } from '../src/lightning-dual-close';
import {
	fundingFiles,
	hex,
	ownedScript,
	point,
	unbytes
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
	IAssetClosePlan
} from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';
import type {
	UpdateChange,
	UpdateHtlc
} from '../src/lightning-dual-update-types';
import {
	CANDIDATE,
	pair,
	partsOf,
	recordFunding,
	rowsOf,
	seedDigest,
	sha,
	storeOf,
	taker,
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
 * Two wallet hosts over the parents of a cooperative close (#202 TC2), and
 * a whole close between them: shared by the files that agree, import and
 * switch one on.
 */

export const NAMESPACE = 'dual-close/v1/';
export const ENDED = 'This asset close attempt has ended';

/** One device of a channel to close, the opener first in every pair. */
export interface Side {
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	channelId: string;
	peer: string;
}
/** A channel state as the engine names it, and what each side holds there. */
export interface Parent {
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

export const allRows = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(tx.keys('').map((key) => [key, tx.get(key)!]))
	);
export const closeRows = (store: lightning.LightningStore): Rows =>
	Object.fromEntries(
		Object.entries(allRows(store)).filter(([key]) => key.startsWith(NAMESPACE))
	);
export const p2wpkh = (n: number): Buffer =>
	Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, n)]);
export const bip86 = (key: Buffer): Buffer =>
	Buffer.concat([
		Buffer.of(0x51, 32),
		proof.taprootOutputKey(key, Buffer.alloc(0)).subarray(-32)
	]);

export const NO_HISTORY = {
	fetchProvenance: async (): Promise<never> => {
		throw Error('Unexpected external history');
	}
};
/** What a member of a side is about to do: a test acts here, while the member waits. */
export type Hook = (
	step: 'derive' | 'sign' | 'unspent' | 'protect'
) => void | Promise<void>;
export interface Watched {
	hook?: Hook;
	calls: string[];
	/** The BIP 86 keys the side's bitcoin wallet knows; none, a wallet without the method. */
	taproot?: Buffer[];
	/** The outpoints the side's bitcoin wallet was told to keep; none, a wallet without the method. */
	kept?: string[];
}
/** `wallet` with its waits watched, its own keys, chain and stores beneath. */
export const watchedWallet = (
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
			(w.taproot || w.kept) && {
				...(w.taproot && {
					noAssetAllocations: (tx: proof.MsgTx): { internalKey: Buffer }[] =>
						tx.txOut.flatMap((out) =>
							w
								.taproot!.filter((key) => bip86(key).equals(out.pkScript))
								.map((internalKey) => ({ internalKey }))
						)
				}),
				...(w.kept && {
					protectAnchor: async (outpoint: string): Promise<void> => {
						await step('protect');
						w.kept!.push(outpoint);
					}
				})
			}
	});
	return wallet as unknown as AssetLightningWallet;
};

let attempts = 0;
/** One close of `parent` between two hosts, each over its own copy of its side's store. */
export class Session {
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
export const STEPS = [
	'propose',
	'describe',
	'prepare',
	'consent',
	'authorize',
	'finalize'
] as const;

/** The outputs, digests and proofs of a finalized close, each holder's units against the parent's ledger. */
export const checkClose = async (s: Session): Promise<void> => {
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
export const wholeClose = async (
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

export type Opened = Awaited<ReturnType<typeof openChannel>>;
export type Device = Awaited<ReturnType<Opened['device']>>;
export const openingParent = (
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
export const eraParent = (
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
export const seedAt = (
	era: Era
): Pick<Parent, 'outpoint' | 'fundingKeys' | 'state' | 'prior'> => ({
	outpoint: recordFunding(era).outpoint,
	fundingKeys: [pub(CANDIDATE[0]), pub(CANDIDATE[1])],
	state: era.N,
	prior: seedDigest(era)
});
/** The units an era's funding locks, from its proofs alone: they hold a change output's too. */
export const lockedUnits = (funding: EraFunding): bigint =>
	fundingFiles(funding.proofs).files.reduce((n, file) => {
		const last = proof.decodeProof(
			file.proofs[file.proofs.length - 1].proofBytes
		);
		return last.inclusionProof.outputIndex === funding.index
			? n + last.asset.amount
			: n;
	}, 0n);
/** An opening at state 0: 410 units the opener's, 250 the acceptor's. */
export const openedParent = async (): Promise<{
	channel: Opened;
	devices: Device[];
	id: string;
	opening: Parent;
}> => {
	const channel = await openChannel();
	const devices = [await channel.device(0, 5), await channel.device(1, 5)];
	await Promise.all(devices.map((d) => d.importConfirmed(true)));
	const id = hex(channel.idA);
	const opening = openingParent('an opening', channel, devices, [41, 42], {
		[id]: [410n, 250n]
	});
	return { channel, devices, id, opening };
};
/**
 * Two issuances of one group, after rounds that moved units both ways
 * (`grouped`), and the same channel while the units are in payments.
 */
export const groupedParents = async (): Promise<{
	rounds: UpdateWorld;
	grouped: Parent;
	paying: Parent;
}> => {
	const rounds = await openUpdateWorld(false, 5, {}, { payouts: true });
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
	const paying = at(1n, one, {});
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
	const grouped = at(2n, two, { [a]: [340n, 70n], [b]: [30n, 220n] });
	return { rounds, grouped, paying };
};
/** An adopted splice of an opening, by the device that started it. */
export const splicedParents = async (): Promise<Parent[]> => {
	const spliced: Parent[] = [];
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
	return spliced;
};

/** What an import of side `i` reads and writes, its own and nobody else's. */
export interface ImportSide {
	stores: tapgarden.MintStores;
	/** The chain as the side's wallet reads it: a test replaces a member. */
	chain: tapfreighter.TransferChain & {
		transactionStatus?(
			txid: Buffer,
			pkScript: Buffer
		): Promise<'confirmed' | 'unconfirmed' | 'absent'>;
	};
	/** The outpoints another transaction spent. */
	spent: Set<string>;
}
/**
 * `parent` with stores and a chain of each side's own, so an import writes
 * into no other test's wallet. The chain reads the parent's: a broadcast
 * output is unspent until `spent` names it, and a transaction is confirmed
 * once the chain has mined it.
 */
export const importParent = async (
	parent: Parent
): Promise<Parent & { imports: [ImportSide, ImportSide] }> => {
	const made = await Promise.all(
		parent.sides.map(async (side) => {
			const { wallet } = side;
			const stores = tapgarden.memoryMintStores();
			for (const record of await wallet.stores.assets.listAssets()) {
				await stores.assets.putAsset({ ...record });
				const at = [
					record.assetId,
					record.scriptKey,
					record.anchorOutPoint
				] as const;
				const file = await wallet.stores.proofs.getProofFile(...at);
				if (file) await stores.proofs.putProofFile(at[0], at[1], file, at[2]);
			}
			const spent = new Set<string>();
			const { chain, wallet: bitcoin } = parent.env;
			const sent = (id: Buffer): proof.MsgTx | undefined =>
				bitcoin.broadcasts.find((tx) => proof.txid(tx).equals(id));
			const own: ImportSide['chain'] = Object.assign(
				Object.create(wallet.chain) as ImportSide['chain'],
				{
					// Bound: the fake chain counts its blocks on itself.
					currentHeight: () => chain.currentHeight(),
					txBlockHeight: (id: Buffer) => chain.txBlockHeight(id),
					verifyHeader: (
						...at: Parameters<typeof chain.verifyHeader>
					): Promise<void> => chain.verifyHeader(...at),
					waitForConfirmation: (
						...at: Parameters<typeof chain.waitForConfirmation>
					): ReturnType<typeof chain.waitForConfirmation> =>
						chain.waitForConfirmation(...at),
					transactionStatus: async (
						id: Buffer
					): Promise<'confirmed' | 'unconfirmed' | 'absent'> =>
						chain.txBlockHeight(id).then(
							() => 'confirmed',
							() => (sent(id) ? 'unconfirmed' : 'absent')
						),
					isAnchorUnspent: async (
						...[at, script]: Parameters<typeof wallet.chain.isAnchorUnspent>
					): Promise<boolean> =>
						!spent.has(point(at)) &&
						(sent(at.hash)?.txOut[at.index]?.pkScript.equals(script) === true ||
							(await wallet.chain.isAnchorUnspent(at, script)))
				}
			);
			return {
				side: {
					...side,
					wallet: Object.assign(Object.create(wallet) as AssetLightningWallet, {
						stores,
						chain: own
					})
				},
				own: { stores, chain: own, spent }
			};
		})
	);
	return {
		...parent,
		sides: pair(made.map((m) => m.side)),
		imports: pair(made.map((m) => m.own))
	};
};
/** The receipt the engine confirms side `i`'s close with: the transaction as the chain holds it. */
export const receiptOf = (
	s: Session,
	i: number,
	over: Partial<Parameters<DualCloseHost['confirmClose']>[0]> = {}
): Parameters<DualCloseHost['confirmClose']>[0] => {
	const tx = proof.decodeTx(unbytes(s.final(i).transaction));
	tx.txIn[0].witness = [Buffer.alloc(64, 7)];
	return {
		channelId: s.parent.sides[i].channelId,
		peer: s.parent.sides[i].peer,
		attempt: Buffer.from(s.attempt),
		finalDigest: s.finalDigest,
		txid: s.final(i).txid,
		transaction: proof.encodeTx(tx),
		...over
	};
};
