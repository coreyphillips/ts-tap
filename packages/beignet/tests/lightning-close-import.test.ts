import { expect } from 'chai';
import { asset, encoding, proof, tapfreighter, tapgarden } from '../../../src';
import { MemoryCourier } from '../../../src/courier';
import type { AnchorTemplate } from '../../../src/tapsend';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import type { CloseFinal, CloseKeys } from '../src/lightning-close-store';
import type { DualCloseHost } from '../src/lightning-dual-close';
import {
	bytes,
	hex,
	ownedScript,
	unbytes
} from '../src/lightning-dual-funding-data';
import type { UpdateWorld } from './lightning-dual-update-world';
import {
	childFunding,
	copyOf,
	nextTag,
	outcome,
	pair,
	paidRounds,
	recordFunding,
	revocable,
	rowsOf,
	seedParents,
	sha,
	spliceOf,
	spliceOut,
	throws,
	world,
	type Era
} from './lightning-conversion-era-world';
import {
	allRows,
	checkClose,
	closeRows,
	eraParent,
	groupedParents,
	importParent,
	lockedUnits,
	NAMESPACE,
	NO_HISTORY,
	openedParent,
	receiptOf,
	seedAt,
	Session,
	splicedParents,
	watchedWallet,
	wholeClose,
	type ImportSide,
	type Opened,
	type Parent
} from './lightning-close-world';

/*
 * The import of a confirmed cooperative close (#202 TC3): the engine names
 * the close it signed once it is 6 deep, and each host brings its own units
 * home from the proofs it kept.
 */

const SHALLOW = throws('This close is not 6 blocks deep yet');
const NO_PROOFS = throws('No proofs of this close are kept on this device');
const MISMATCH = throws('The proofs kept of this close do not match it');
const OTHER = throws('Another close of this channel was imported');
const JOINT = throws(
	"The wallet's records of this channel's funding do not match"
);

type ImportSession = Session & {
	parent: Parent & { imports: [ImportSide, ImportSide] };
};
const importKey = (s: Session, i: number): string =>
	`${NAMESPACE}import/${s.parent.sides[i].channelId}`;
/** A session over wallets of its own, each told to keep the anchors it gains. */
const session = async (parent: Parent): Promise<ImportSession> => {
	const s = (await Session.of(await importParent(parent))) as ImportSession;
	for (const w of s.watched) w.kept = [];
	return s;
};
/** A close both sides retained, confirmed `deep` blocks. */
const closed = async (parent: Parent, deep = 6): Promise<ImportSession> => {
	const s = await session(parent);
	await s.until('finalize');
	await checkClose(s);
	await s.both((i) => s.retainOne(i));
	if (deep > 1) s.parent.env.chain.mine(deep - 1);
	return s;
};
const confirm = (
	s: Session,
	i: number,
	over: Partial<Parameters<DualCloseHost['confirmClose']>[0]> = {}
): Promise<void> => s.hosts[i].confirmClose(receiptOf(s, i, over));
const records = (
	s: ImportSession,
	i: number
): Promise<tapgarden.OwnedAssetRecord[]> =>
	s.parent.imports[i].stores.assets.listAssets();
/** What side `i`'s wallet can spend, by issuance. */
const owned = async (
	s: ImportSession,
	i: number
): Promise<Record<string, bigint>> => {
	const sums: Record<string, bigint> = {};
	for (const r of await records(s, i))
		if (!r.watchOnly && !r.spent && !r.spentExternally)
			sums[r.assetId] = (sums[r.assetId] ?? 0n) + BigInt(r.amount);
	return sums;
};
const joint = async (
	s: ImportSession,
	i: number
): Promise<tapgarden.OwnedAssetRecord[]> =>
	(await records(s, i)).filter((r) => r.anchorOutPoint === s.parent.outpoint);
/** The rows of the store and of the wallet, to compare before and after a refusal. */
const everything = async (
	s: ImportSession,
	i: number
): Promise<[Record<string, string>, tapgarden.OwnedAssetRecord[]]> => [
	allRows(s.stores[i]),
	await records(s, i)
];
/** Side `i`'s call refuses with `refused`, and changes neither store. */
const refuses = async (
	s: ImportSession,
	i: number,
	refused: unknown,
	over: Partial<Parameters<DualCloseHost['confirmClose']>[0]> = {},
	name = ''
): Promise<void> => {
	const before = await everything(s, i);
	expect(await outcome(() => confirm(s, i, over)), name).to.deep.equal(refused);
	expect(await everything(s, i), name).to.deep.equal(before);
};
/** Rewrites one row of side `i`'s store. */
const rewrite = <T>(
	s: Session,
	i: number,
	key: string,
	change: (row: T) => unknown
): void =>
	s.stores[i].transaction((tx) =>
		tx.put(key, JSON.stringify(change(JSON.parse(tx.get(key)!) as T)))
	);

/** The outputs of side `i`'s import, whole: records, files, anchors and the row. */
const checkImported = async (
	s: ImportSession,
	i: 0 | 1,
	before: Record<string, bigint>
): Promise<void> => {
	const { parent } = s;
	const name = `${parent.name}, side ${i}`;
	const final = s.final(i);
	const keys = s.keys(i);
	const expected = { ...before };
	for (const [id, units] of Object.entries(parent.units))
		if (units[i] > 0n) expected[id] = (expected[id] ?? 0n) + units[i];
	expect(await owned(s, i), name).to.deep.equal(expected);
	const spent = await joint(s, i);
	expect(spent.length, name).to.be.greaterThan(0);
	for (const r of spent)
		expect([r.watchOnly, r.spent ?? false, r.spentExternally], name)
			.to //
			.deep.equal([true, false, true]);
	const mine = (await records(s, i)).filter((r) =>
		r.anchorOutPoint.startsWith(final.txid)
	);
	expect(mine.map((r) => r.assetId).sort(), name).to.deep.equal(
		final.receipts.map((r) => r.assetId).sort()
	);
	const height = await parent.env.chain.txBlockHeight(
		Buffer.from(final.txid, 'hex').reverse()
	);
	let blockHash = '';
	for (const r of mine) {
		expect(r.watchOnly, name).to.equal(false);
		expect(r.scriptKey, name).to.equal(hex(ownedScript(keys.script)));
		expect(r.scriptKeyDescriptor, name).to.deep.equal(keys.script);
		expect(r.anchorKeyDescriptor, name).to.deep.equal(keys.anchor);
		expect(r.amount, name).to.equal(String(parent.units[r.assetId][i]));
		const file = proof.decodeFile(
			(await parent.imports[i].stores.proofs.getProofFile(
				r.assetId,
				r.scriptKey,
				r.anchorOutPoint
			))!
		);
		const read = await proof.verifyFile(file, parent.context);
		expect(hex(asset.encodeAsset(read.asset)), name).to.equal(r.asset);
		const last = proof.fileLastProof(file);
		expect(last.blockHeight, name).to.equal(height);
		blockHash = hex(Buffer.from(proof.blockHash(last.blockHeader)).reverse());
	}
	expect(s.watched[i].kept, name).to.deep.equal([
		...new Set(mine.map((r) => r.anchorOutPoint))
	]);
	const row = JSON.parse(allRows(s.stores[i])[importKey(s, i)]) as {
		blockHash: string;
	};
	expect(row, name).to.deep.equal({
		version: 1,
		peer: parent.sides[i].peer,
		attempt: hex(s.attempt),
		finalDigest: s.finalDigest,
		txid: final.txid,
		blockHash: blockHash || row.blockHash,
		blockHeight: height
	});
	expect(row.blockHash, name).to.match(/^[0-9a-f]{64}$/);
};

/** Side `i` sends 1 unit of each issuance it imported to another wallet, with its own keys. */
const sendOn = async (s: ImportSession, i: 0 | 1): Promise<void> => {
	const { parent } = s;
	const { env, imports } = parent;
	const { keys } = parent.sides[i].wallet;
	const courier = new MemoryCourier();
	const config = {
		network: 'regtest' as const,
		wallet: {
			fundTransfer: async (
				template: AnchorTemplate
			): Promise<{ psbt: string; template: AnchorTemplate }> => ({
				psbt: hex(proof.encodeTx(template.tx)),
				template
			}),
			signTransfer: async (psbt: string): Promise<proof.MsgTx> => {
				const tx = proof.decodeTx(Buffer.from(psbt, 'hex'));
				for (const input of tx.txIn) input.witness = [Buffer.alloc(64, 1)];
				return tx;
			},
			broadcast: (tx: proof.MsgTx): Promise<void> => env.wallet.broadcast(tx)
		},
		courier: (): MemoryCourier => courier
	};
	const receiverKeys = new TestKeys(Buffer.alloc(32, 33));
	const receiver = new tapfreighter.Freighter({
		...config,
		keyRing: receiverKeys,
		signer: receiverKeys,
		chain: imports[i].chain,
		stores: tapfreighter.memoryFreighterStores()
	});
	const sender = new tapfreighter.Freighter({
		...config,
		keyRing: keys,
		signer: keys,
		chain: imports[i].chain,
		stores: tapfreighter.memoryFreighterStores(imports[i].stores)
	});
	for (const record of (await records(s, i)).filter((r) =>
		r.anchorOutPoint.startsWith(s.final(i).txid)
	)) {
		const a = asset.decodeAsset(Buffer.from(record.asset, 'hex'));
		const to = await receiver.createAddress({
			genesis: a.genesis,
			...(a.groupKey && { groupKey: a.groupKey.groupPubKey }),
			amount: 1n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const before = (await owned(s, i))[record.assetId];
		const sent = await sender.send({ addresses: [to], feeRate: 1 });
		await sender.waitForConfirmation(sent.id);
		expect((await owned(s, i))[record.assetId], parent.name).to.equal(
			before - 1n
		);
	}
};
/** Both sides import a whole close of `parent`, and each spends what it got. */
const wholeImport = async (parent: Parent): Promise<ImportSession> => {
	const s = await closed(parent);
	const before = await s.both((i) => owned(s, i));
	await s.both((i) => confirm(s, i));
	for (const i of [0, 1] as const) {
		await checkImported(s, i, before[i]);
		await sendOn(s, i);
	}
	return s;
};

describe('the import of a confirmed cooperative close (#202 TC3)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) this.skip();
	});

	let opening: Parent;
	let channel: Opened;
	let rounds: UpdateWorld;
	let grouped: Parent;
	before(async () => {
		({ opening, channel } = await openedParent());
		({ rounds, grouped } = await groupedParents());
	});
	after(() => {
		for (const w of rounds?.wallets ?? []) w.close();
	});

	describe("I1: each holder's units are its own", () => {
		it('an opening at state 0', async () => {
			expect(channel.idA.length).to.equal(32);
			await wholeImport(opening);
		});

		it('two issuances after rounds that moved both', async () => {
			const s = await wholeImport(grouped);
			for (const i of [0, 1]) expect(s.final(i).receipts.length).to.equal(2);
		});

		it('a splice each side started', async () => {
			for (const parent of await splicedParents()) await wholeImport(parent);
		});

		for (const [w, N, initiator] of [
			[1, '0', 1],
			[2, '4', 0]
		] as const)
			it(`role world ${w} at a seed of ${N}: the seed with every unit at one side, after rounds, and after rounds over a splice`, async () => {
				const era = await world(w, N);
				const record = recordFunding(era);
				const total = lockedUnits(record);
				const at = seedAt(era);
				const seed = await wholeImport(eraParent(era, 'its seed', at, total));
				// The side with none has nothing to import, and its row all the same.
				const none = [0, 1].filter((i) => !seed.final(i).receipts.length);
				expect(none.length).to.equal(1);
				const paid: Era = {
					...era,
					seats: pair(era.seats.map((x) => copyOf(x, rowsOf(x.store))))
				};
				const first = await paidRounds(paid, record, `import ${w}${N} record`);
				await wholeImport(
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
				const last = await paidRounds(
					era,
					childFunding(era, child),
					`import ${w}${N} child`
				);
				await wholeImport(
					eraParent(
						era,
						'after rounds over a splice',
						{
							outpoint: child.child[0].outpoint,
							fundingKeys: pair(child.keys.map(pub)),
							state: last.state,
							prior: last.digest
						},
						total - 10n,
						70n
					)
				);
			});
	});

	describe('I2: the depth', () => {
		it('short of 6 blocks it throws, without waiting for the chain, and at 6 the next call passes', async () => {
			const s = await closed(opening, 1);
			const { chain } = s.parent.env;
			for (let deep = 1; deep < 6; deep++) {
				const waits = chain.depths.length;
				await refuses(s, 0, SHALLOW, {}, String(deep));
				expect(chain.depths.length, String(deep)).to.equal(waits);
				chain.mine();
			}
			await confirm(s, 0);
			expect(allRows(s.stores[0])).to.have.property(importKey(s, 0));
		});

		it('a close in the mempool, one the chain does not know, and one at no height', async () => {
			const s = await session(opening);
			await s.until('finalize');
			await s.both((i) => s.retainOne(i));
			await refuses(s, 0, SHALLOW);
			const tx = proof.decodeTx(s.finals[0].transaction);
			await s.parent.env.wallet.broadcast(tx);
			await refuses(s, 0, SHALLOW);
			await s.parent.env.chain.waitForConfirmation(tx, 6);
			const { chain } = s.parent.imports[0];
			const { txBlockHeight, transactionStatus } = chain;
			chain.txBlockHeight = async (): Promise<number> => 0;
			await refuses(s, 0, SHALLOW);
			chain.txBlockHeight = txBlockHeight;
			chain.transactionStatus = async (): Promise<'unconfirmed'> =>
				'unconfirmed';
			await refuses(s, 0, SHALLOW);
			chain.transactionStatus = transactionStatus;
			await confirm(s, 0);
		});

		it('a chain that cannot say whether a transaction is confirmed', async () => {
			const s = await closed(opening);
			s.parent.imports[0].chain.transactionStatus = undefined;
			await refuses(
				s,
				0,
				throws('This chain does not say whether a close is confirmed')
			);
		});

		it('a block at another height than the one read, and one that does not hold the close', async () => {
			const s = await closed(opening);
			const { chain } = s.parent.imports[0];
			const moved = throws('The block of this close changed while it was read');
			const { txBlockHeight, waitForConfirmation } = chain;
			chain.txBlockHeight = async (id): Promise<number> =>
				(await txBlockHeight(id)) - 1;
			await refuses(s, 0, moved);
			chain.txBlockHeight = txBlockHeight;
			chain.waitForConfirmation = async (
				...at
			): ReturnType<typeof waitForConfirmation> => {
				const block = await waitForConfirmation(...at);
				return { ...block, txIndex: 0 };
			};
			await refuses(s, 0, moved);
			chain.waitForConfirmation = waitForConfirmation;
			await confirm(s, 0);
		});

		it('a close whose block was replaced since is imported at the block it is in now', async () => {
			const s = await closed(opening);
			const before = await owned(s, 1);
			s.parent.env.chain.replace(proof.decodeTx(s.finals[1].transaction));
			await confirm(s, 1);
			await checkImported(s, 1, before);
		});
	});

	describe('I3: what is not the close kept here', () => {
		it('another transaction, digest, txid, peer or attempt', async () => {
			const s = await closed(opening);
			const raw = receiptOf(s, 0).transaction;
			const tx = proof.decodeTx(raw);
			tx.txOut[0].value += 1n;
			const wrong = throws(
				'This transaction is not the close kept on this device'
			);
			await refuses(s, 0, wrong, { transaction: proof.encodeTx(tx) });
			await refuses(s, 0, wrong, { transaction: Buffer.alloc(3) });
			await refuses(s, 0, NO_PROOFS, { finalDigest: 'fe'.repeat(32) });
			await refuses(s, 0, NO_PROOFS, { txid: 'aa'.repeat(32) });
			await refuses(s, 0, NO_PROOFS, { peer: hex(pub(29)) });
			await refuses(s, 0, NO_PROOFS, { attempt: sha('another') });
			for (const over of [
				{ finalDigest: 'FE' },
				{ txid: '' },
				{ transaction: undefined as unknown as Buffer }
			])
				await refuses(s, 0, throws('Invalid asset close receipt'), over);
			// The witnesses are the chain's: with none it is the same close.
			await confirm(s, 0, { transaction: s.finals[0].transaction });
		});

		it('an attempt never retained, and one whose proofs do not read', async () => {
			const s = await session(opening);
			await s.until('finalize');
			await checkClose(s);
			s.parent.env.chain.mine(5);
			await refuses(s, 0, NO_PROOFS);
			await s.retainOne(0);
			const key = s.partKey('final');
			const kept = allRows(s.stores[0])[key];
			s.stores[0].transaction((tx) => tx.put(key, kept + ' '));
			await refuses(s, 0, throws('Unreadable asset close record'));
			expect(allRows(s.stores[0])).to.not.have.property(importKey(s, 0));
			s.stores[0].transaction((tx) => tx.remove(key));
			const receipt = {
				...receiptOf(s, 1),
				channelId: s.parent.sides[0].channelId,
				peer: s.parent.sides[0].peer
			};
			expect(
				await outcome(() => s.hosts[0].confirmClose(receipt))
			).to.deep.equal(NO_PROOFS);
			s.stores[0].transaction((tx) => tx.put(key, kept));
			await confirm(s, 0);
		});

		it("a receipt at another index, of another issuance, or whose file is the other holder's", async () => {
			const s = await closed(grouped);
			const key = s.partKey('final');
			const kept = allRows(s.stores[0])[key];
			const theirs = s.final(1).receipts;
			for (const [name, change] of [
				[
					'index',
					(f: CloseFinal): CloseFinal => ({
						...f,
						receipts: f.receipts.map((r) => ({
							...r,
							outputIndex: r.outputIndex + 1
						}))
					})
				],
				[
					'issuance',
					(f: CloseFinal): CloseFinal => ({
						...f,
						receipts: f.receipts.map((r, n) => ({
							...r,
							assetId: f.receipts[1 - n].assetId
						}))
					})
				],
				['holder', (f: CloseFinal): CloseFinal => ({ ...f, receipts: theirs })]
			] as [string, (f: CloseFinal) => CloseFinal][]) {
				rewrite(s, 0, key, change);
				await refuses(s, 0, MISMATCH, {}, name);
				s.stores[0].transaction((tx) => tx.put(key, kept));
			}
			await confirm(s, 0);
		});

		it('a file that ends at an earlier transaction', async () => {
			const s = await closed(opening);
			const key = s.partKey('final');
			const kept = allRows(s.stores[0])[key];
			rewrite<CloseFinal>(s, 0, key, (f) => ({
				...f,
				receipts: f.receipts.map((r) => {
					const file = proof.decodeFile(unbytes(r.file));
					file.proofs.pop();
					return { ...r, file: bytes(proof.encodeFile(file)) };
				})
			}));
			await refuses(s, 0, MISMATCH);
			s.stores[0].transaction((tx) => tx.put(key, kept));
		});

		it('the proofs of another close of the channel, at the same output, keys and block', async () => {
			const s = await closed(opening);
			const older = s.attempt;
			const receipt = receiptOf(s, 0);
			const tx = proof.decodeTx(s.finals[0].transaction);
			const key = s.partKey('final');
			const kept = allRows(s.stores[0])[key];
			// The same outputs at another fee.
			s.attempt = sha('another fee');
			s.bitcoin = { ...s.bitcoin, feeratePerKw: 400 };
			await s.until('finalize');
			await s.retainOne(0);
			const other = s.final(0);
			const theirs = proof.decodeTx(s.finals[0].transaction);
			expect(proof.txid(theirs).equals(proof.txid(tx))).to.equal(false);
			// A chain that shows both in one block, so only the transaction tells
			// them apart.
			const { chain } = s.parent.imports[0];
			const height = await chain.txBlockHeight(proof.txid(tx));
			const twice = (b: Buffer): Buffer => encoding.sha256(encoding.sha256(b));
			const header: proof.BlockHeader = {
				version: 0x20000000,
				prevBlock: Buffer.alloc(32, 3),
				merkleRoot: twice(Buffer.concat([proof.txid(tx), proof.txid(theirs)])),
				timestamp: 1_700_000_000,
				bits: 0x207fffff,
				nonce: 99
			};
			const both = [tx, theirs];
			const indexOf = (id: Buffer): number =>
				both.findIndex((t) => proof.txid(t).equals(id));
			const { txBlockHeight, waitForConfirmation, verifyHeader } = chain;
			chain.txBlockHeight = async (id): Promise<number> =>
				indexOf(id) < 0 ? txBlockHeight(id) : height;
			chain.waitForConfirmation = async (
				...at
			): ReturnType<typeof waitForConfirmation> => {
				const txIndex = indexOf(proof.txid(at[0]));
				return txIndex < 0
					? waitForConfirmation(...at)
					: { header, height, transactions: both, txIndex };
			};
			chain.verifyHeader = async (...at): Promise<void> => {
				if (!proof.blockHash(at[0]).equals(proof.blockHash(header)))
					await verifyHeader(...at);
			};
			// The wallet's proof verifier reads the same chain.
			const { wallet } = s.parent.sides[0];
			const context = {
				...wallet.freighter.verifierContext(),
				headerVerifier: chain.verifyHeader
			};
			Object.assign(wallet, {
				freighter: Object.assign(Object.create(wallet.freighter) as object, {
					verifierContext: () => context
				})
			});
			s.attempt = older;
			expect(other.receipts.map((r) => [r.outputIndex, r.assetId]))
				.to //
				.deep.equal(s.final(0).receipts.map((r) => [r.outputIndex, r.assetId]));
			rewrite<CloseFinal>(s, 0, key, (f) => ({
				...f,
				receipts: other.receipts
			}));
			const before = await everything(s, 0);
			expect(
				await outcome(() => s.hosts[0].confirmClose(receipt))
			).to.deep.equal(MISMATCH);
			expect(await everything(s, 0)).to.deep.equal(before);
			// Its own proofs pass in that very block.
			s.stores[0].transaction((t) => t.put(key, kept));
			await s.hosts[0].confirmClose(receipt);
			expect(allRows(s.stores[0])).to.have.property(importKey(s, 0));
		});

		it('keys this wallet does not hold, or that are not the ones the close paid', async () => {
			const s = await closed(opening);
			const key = s.keysKey(0);
			const kept = allRows(s.stores[0])[key];
			const next = async (): Promise<tapgarden.KeyRecord> =>
				tapgarden.keyRecord(
					await s.parent.sides[0].wallet.keys.deriveNextKey(212)
				);
			const [mine, foreign] = [await next(), s.keys(1)];
			for (const name of ['script', 'anchor'] as const) {
				rewrite<CloseKeys>(s, 0, key, (k) => ({
					...k,
					[name]: foreign[name]
				}));
				await refuses(
					s,
					0,
					throws('This wallet does not hold the keys of this close'),
					{},
					name
				);
				rewrite<CloseKeys>(s, 0, key, (k) => ({
					...(JSON.parse(kept) as CloseKeys),
					version: k.version,
					[name]: mine
				}));
				await refuses(s, 0, MISMATCH, {}, name);
				s.stores[0].transaction((tx) => tx.put(key, kept));
			}
			await confirm(s, 0);
		});

		it("joint records of the funding that are missing, of another issuance, spent, reserved or this wallet's own", async () => {
			const s = await closed(grouped);
			const { stores } = s.parent.imports[0];
			const { assets } = stores;
			const list = assets.listAssets.bind(assets);
			const at = (r: tapgarden.OwnedAssetRecord): boolean =>
				r.anchorOutPoint === s.parent.outpoint;
			type Held = tapgarden.OwnedAssetRecord[];
			const cases: [string, (all: Held) => Held][] = [
				['none', (all): Held => all.filter((r) => !at(r))],
				[
					'one issuance short',
					(all): Held => {
						const gone = all.find(at)!;
						return all.filter((r) => r !== gone);
					}
				],
				...(
					[
						['owned', { watchOnly: false }],
						['spent', { spent: true }],
						['reserved', { reservedBy: 'a parcel' }]
					] as const
				).map(([name, change]): [string, (all: Held) => Held] => [
					name,
					(all): Held => {
						const first = all.findIndex(at);
						return all.map((r, n) => (n === first ? { ...r, ...change } : r));
					}
				])
			];
			for (const [name, change] of cases) {
				assets.listAssets = async (filter): Promise<Held> =>
					change(await list(filter));
				const before = allRows(s.stores[0]);
				expect(await outcome(() => confirm(s, 0)), name).to.deep.equal(JOINT);
				expect(allRows(s.stores[0]), name).to.deep.equal(before);
			}
			assets.listAssets = list;
			expect((await joint(s, 0)).every((r) => !r.spentExternally)).to.equal(
				true
			);
			await confirm(s, 0);
		});

		it('a wallet that takes no transition, or refuses this one, gets no row', async () => {
			const s = await closed(opening);
			const { stores } = s.parent.imports[0];
			const commit = stores.commitAssetTransition;
			stores.commitAssetTransition = undefined;
			await refuses(
				s,
				0,
				throws('This wallet cannot import a close: its stores commit none')
			);
			stores.commitAssetTransition = async (): Promise<boolean> => false;
			await refuses(
				s,
				0,
				throws('The wallet refused the import of this close')
			);
			stores.commitAssetTransition = commit;
			await confirm(s, 0);
		});

		it('another network than regtest', async () => {
			const s = await closed(opening);
			s.hosts[0].attach(
				Object.assign(Object.create(s.parent.sides[0].wallet) as object, {
					network: 'mainnet'
				}) as Parameters<DualCloseHost['attach']>[0],
				NO_HISTORY
			);
			await refuses(
				s,
				0,
				throws('An asset channel closes cooperatively on regtest only')
			);
		});
	});

	describe('I4: a crash between the transition and the row', () => {
		/** Side 0's transition is written and its row is not. */
		const crashed = async (): Promise<ImportSession> => {
			const s = await closed(opening);
			const { stores } = s.parent.imports[0];
			const commit = stores.commitAssetTransition!;
			stores.commitAssetTransition = async (transition): Promise<boolean> => {
				await commit(transition);
				throw Error('the process ended');
			};
			expect(await outcome(() => confirm(s, 0))).to.deep.equal(
				throws('the process ended')
			);
			stores.commitAssetTransition = commit;
			expect(allRows(s.stores[0])).to.not.have.property(importKey(s, 0));
			return s;
		};

		it('the next call finishes, after a restart too, and imports nothing twice', async () => {
			for (const restart of [false, true]) {
				const s = await crashed();
				const held = await records(s, 0);
				if (restart) s.restart();
				await confirm(s, 0);
				expect(await records(s, 0)).to.deep.equal(held);
				expect(allRows(s.stores[0])).to.have.property(importKey(s, 0));
				await sendOn(s, 0);
			}
		});

		it('units the wallet spent meanwhile stay spent, by its own record and by the chain', async () => {
			const s = await crashed();
			const mine = (await records(s, 0)).filter((r) =>
				r.anchorOutPoint.startsWith(s.final(0).txid)
			);
			expect(mine.length).to.equal(1);
			await s.parent.imports[0].stores.assets.putAsset({
				...mine[0],
				spent: true
			});
			s.parent.imports[0].spent.add(mine[0].anchorOutPoint);
			const before = await owned(s, 0);
			await confirm(s, 0);
			expect(await owned(s, 0)).to.deep.equal(before);
			const [now] = (await records(s, 0)).filter(
				(r) => r.anchorOutPoint === mine[0].anchorOutPoint
			);
			expect([now.spent, now.spentExternally]).to.deep.equal([true, true]);
		});

		it('an output another device of this seed spent is imported as spent on the chain', async () => {
			const s = await closed(opening);
			const before = await owned(s, 0);
			s.parent.imports[0].spent.add(
				`${s.final(0).txid}:${s.final(0).receipts[0].outputIndex}`
			);
			await confirm(s, 0);
			expect(await owned(s, 0)).to.deep.equal(before);
		});
	});

	describe('I5: a second call', () => {
		it('resolves at once, before a start too, and writes nothing; another receipt refuses', async () => {
			const s = await closed(opening);
			await confirm(s, 0);
			const kept = await everything(s, 0);
			const waits = s.parent.env.chain.depths.length;
			for (const attached of [true, false]) {
				s.restart(attached);
				await confirm(s, 0);
				for (const over of [
					{ attempt: sha('another') },
					{ finalDigest: 'fe'.repeat(32) },
					{ txid: 'aa'.repeat(32) }
				])
					expect(await outcome(() => confirm(s, 0, over))).to.deep.equal(OTHER);
			}
			expect(await everything(s, 0)).to.deep.equal(kept);
			expect(s.parent.env.chain.depths.length).to.equal(waits);
		});

		it('at the same time joins the first: one transition, and both resolve', async () => {
			const s = await closed(opening);
			const { stores } = s.parent.imports[0];
			const commit = stores.commitAssetTransition!;
			let commits = 0;
			stores.commitAssetTransition = (transition): Promise<boolean> => {
				commits++;
				return commit(transition);
			};
			const { chain } = s.parent.imports[0];
			const status = chain.transactionStatus!;
			let reads = 0;
			chain.transactionStatus = (...at): ReturnType<typeof status> => {
				reads++;
				return status(...at);
			};
			await Promise.all([confirm(s, 0), confirm(s, 0), confirm(s, 0)]);
			expect([commits, reads]).to.deep.equal([1, 1]);
		});

		it('at the same time fails with the first, after one look at the chain', async () => {
			const s = await closed(opening);
			const { chain } = s.parent.imports[0];
			const status = chain.transactionStatus!;
			let reads = 0;
			chain.transactionStatus = async (): Promise<'unconfirmed'> => {
				reads++;
				return 'unconfirmed';
			};
			const calls = [0, 1, 2].map(() => outcome(() => confirm(s, 0)));
			expect(await Promise.all(calls)).to.deep.equal([
				SHALLOW,
				SHALLOW,
				SHALLOW
			]);
			expect(reads).to.equal(1);
			chain.transactionStatus = status;
			await confirm(s, 0);
		});

		it('of the same close in other bytes waits for the first, then finds it imported', async () => {
			const s = await closed(opening);
			const first = confirm(s, 0);
			const [, second] = await Promise.all([
				first,
				outcome(() => confirm(s, 0, { transaction: s.finals[0].transaction }))
			]);
			// The same close without its witnesses: found imported.
			expect(second).to.deep.equal({ value: undefined });
		});

		it('before a start refuses, and the next one after it imports', async () => {
			const s = await closed(opening);
			s.restart(false);
			await refuses(
				s,
				0,
				throws(
					'ERR_BEIGNET_LN_NOT_READY asset channels have not started on this wallet'
				)
			);
			s.restart();
			await confirm(s, 0);
		});
	});

	describe('I6: the other closes of the channel', () => {
		it('go with the import, retained or not, and the imported one stays whole', async () => {
			const s = await closed(opening);
			const older = s.attempt;
			const receipt = receiptOf(s, 0);
			// A newer close both sides retained, and one never finished.
			s.attempt = sha('newer');
			await s.until('finalize');
			await s.both((i) => s.retainOne(i));
			const newer = s.attempt;
			s.attempt = sha('unfinished');
			await s.until('consent');
			// Another channel's close in the same store.
			const next = await closed(grouped);
			expect(next.parent.sides[0].channelId).to.not.equal(
				s.parent.sides[0].channelId
			);
			const theirs = closeRows(next.stores[0]);
			s.stores[0].transaction((tx) => {
				for (const [key, value] of Object.entries(theirs)) tx.put(key, value);
			});
			const before = closeRows(s.stores[0]);
			await s.hosts[0].confirmClose(receipt);
			const { [importKey(s, 0)]: row, ...after } = closeRows(s.stores[0]);
			expect(JSON.parse(row)).to.include({ attempt: hex(older) });
			const gone = [hex(newer), hex(s.attempt)];
			expect(after).to.deep.equal(
				Object.fromEntries(
					Object.entries(before).filter(
						([key]) => !gone.some((attempt) => key.includes(attempt))
					)
				)
			);
			for (const key of [
				s.keysKey(0),
				s.attemptKey(0, older),
				s.partKey('final', older),
				...Object.keys(theirs)
			])
				expect(after, key).to.have.property(key);
		});

		it('and no other close is proposed', async () => {
			const s = await closed(opening);
			await confirm(s, 0);
			const kept = closeRows(s.stores[0]);
			for (const attempt of [sha('after the import'), s.attempt]) {
				s.attempt = attempt;
				expect(
					await outcome(() => s.hosts[0].proposeClose(s.context(0)))
				).to.deep.equal(throws('A close of this channel was already imported'));
			}
			expect(closeRows(s.stores[0])).to.deep.equal(kept);
		});
	});

	it('I7: an import stands whatever abandon names it', async () => {
		// Before: the retained close stays, and is imported.
		const s = await closed(opening);
		await s.abandonOne(0);
		// During: while the import waits for the chain, and inside the lock.
		const { chain, stores } = s.parent.imports[0];
		const status = chain.transactionStatus!;
		chain.transactionStatus = async (...at): ReturnType<typeof status> => {
			await s.abandonOne(0);
			return status(...at);
		};
		const commit = stores.commitAssetTransition!;
		stores.commitAssetTransition = async (transition): Promise<boolean> => {
			await s.abandonOne(0);
			return commit(transition);
		};
		const before = await owned(s, 0);
		await confirm(s, 0);
		// After, a repeat and before a start too.
		const kept = await everything(s, 0);
		for (const attached of [true, false]) {
			s.restart(attached);
			await s.abandonOne(0);
			await s.abandonOne(0, { attempt: sha('another') });
		}
		expect(await everything(s, 0)).to.deep.equal(kept);
		await checkImported(s, 0, before);
	});

	describe('I8: a stop', () => {
		it('while the chain is read or the anchors are kept: nothing is written, and the next start imports', async () => {
			for (const at of [
				'status',
				'height',
				'block',
				'unspent',
				'protect'
			] as const) {
				const s = await closed(opening);
				const { chain } = s.parent.imports[0];
				const [host] = s.hosts;
				const stopping = <A extends unknown[], R>(
					run: (...args: A) => Promise<R>
				): ((...args: A) => Promise<R>) => {
					return async (...args) => {
						host.detach();
						return run(...args);
					};
				};
				const was = { ...chain };
				if (at === 'status')
					chain.transactionStatus = stopping(chain.transactionStatus!);
				if (at === 'height')
					chain.txBlockHeight = stopping(chain.txBlockHeight);
				if (at === 'block')
					chain.waitForConfirmation = stopping(chain.waitForConfirmation);
				if (at === 'unspent')
					chain.isAnchorUnspent = stopping(chain.isAnchorUnspent);
				if (at === 'protect')
					s.watched[0].hook = (step): void => {
						if (step === 'protect') host.detach();
					};
				await refuses(
					s,
					0,
					throws('The wallet stopped before this close was imported'),
					{},
					at
				);
				Object.assign(chain, was);
				s.watched[0].hook = undefined;
				s.attach(host, 0);
				await confirm(s, 0);
			}
		});

		it('a run a stopped wallet left waiting holds up nobody', async () => {
			const s = await closed(opening);
			const { chain } = s.parent.imports[0];
			const status = chain.transactionStatus!;
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			chain.transactionStatus = async (...at): ReturnType<typeof status> => {
				await held;
				return status(...at);
			};
			const [host] = s.hosts;
			const first = outcome(() => confirm(s, 0));
			// The same wallet started again.
			host.detach();
			s.watched[0].kept = [];
			host.attach(
				watchedWallet(s.parent.sides[0].wallet, s.watched[0]),
				NO_HISTORY
			);
			chain.transactionStatus = status;
			await confirm(s, 0);
			const kept = await everything(s, 0);
			release();
			// It finds the close imported, and writes nothing.
			expect(await first).to.deep.equal({ value: undefined });
			expect(await everything(s, 0)).to.deep.equal(kept);
		});

		it('its listener is told once, after the row, and cannot change the result', async () => {
			const s = await closed(opening);
			const told: [string, boolean][] = [];
			s.hosts[0].imported((channelId) => {
				told.push([channelId, importKey(s, 0) in allRows(s.stores[0])]);
				throw Error('the listener failed');
			});
			await Promise.all([confirm(s, 0), confirm(s, 0)]);
			await confirm(s, 0);
			expect(told).to.deep.equal([[s.parent.sides[0].channelId, true]]);
		});
	});

	it('a whole close with no import leaves no import row', async () => {
		const s = await wholeClose(opening);
		expect(allRows(s.stores[0])).to.not.have.property(importKey(s, 0));
	});
});
