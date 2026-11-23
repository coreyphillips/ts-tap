import { expect } from 'chai';
import * as native from 'beignet/lightning';
import {
	asset as tapAsset,
	lightning,
	proof,
	rfq,
	tapchannel,
	tapchannelmsg
} from 'ts-tap';
import {
	decodeAssetFunding,
	encodeAssetFunding
} from '../src/lightning-channel';
import {
	assetLightningBackup,
	restoreAssetLightningBackup
} from '../src/lightning-backup';
import type * as entry from '../src/lightning';
import {
	fakeChannel,
	FUNDED,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	GROUP,
	GROUPED,
	innards,
	KEY,
	payable,
	quotingPeer,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const ROWS = 'tap/ln/tap/channel/v1/';
const CODE = 'ERR_BEIGNET_LN_CHANNEL_ASSETS';
const peers = (): Started['node']['peers'] => [
	{ pubkey: PEER, remoteInit: {}, records: lightning.nativeAssetFeatures() }
];
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
/** A record of the wallet for the funded asset, of the group or of none. */
const holds = async (
	started: Started,
	more: { groupKey?: string; type?: number; assetId?: Buffer } = {}
): Promise<void> =>
	started.wallet.stores.assets.putAsset({
		assetId: (more.assetId ?? FUNDED_ASSET).toString('hex'),
		scriptKey: FUNDED.asset.scriptKey.toString('hex'),
		name: 'test',
		type: more.type ?? 0,
		amount: FUNDED_AMOUNT.toString(),
		anchorOutPoint: '11'.repeat(32) + ':0',
		...(more.groupKey ? { groupKey: more.groupKey } : {})
	} as never);

const groupedOutputs = (count: number): tapchannelmsg.AssetOutput[] =>
	Array.from({ length: count }, (_, index) => {
		const amount = BigInt((index + 1) * 10);
		const coin = {
			...GROUPED.asset,
			amount,
			genesis: { ...GROUPED.asset.genesis, tag: `channel issuance ${index}` }
		};
		const id = tapAsset.assetId(coin);
		return {
			assetId: id,
			amount,
			proof: {
				...GROUPED,
				asset: {
					...coin,
					scriptKey: tapchannel.channelFundingScriptKey(
						count === 1 ? undefined : id
					)
				}
			}
		};
	});

describe('a channel of a grouped asset', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	/** A started service whose funding wallet notes the terms it is given, and funds nothing. */
	const opening = (): Started & {
		terms: lightning.FundingTerms[];
		request(seed: number, more?: object): entry.OpenAssetChannel;
	} => {
		const started = startedService(peers());
		const terms: lightning.FundingTerms[] = [];
		innards(started.service).fundingWallet.prepare = async (request: {
			terms: lightning.FundingTerms;
		}): Promise<never> => {
			terms.push(request.terms);
			throw new Error('the test funds nothing');
		};
		return Object.assign(started, {
			terms,
			request: (seed: number, more: object = {}): entry.OpenAssetChannel => ({
				pendingChannelId: Buffer.alloc(32, seed),
				peer: KEY,
				assets: [{ assetId: FUNDED_ASSET, amount: 100n }],
				fundingSatoshis: 100_000n,
				feeRate: 1,
				...more
			})
		});
	};

	it('opens as a channel of the group, whether the caller names the group or not', async () => {
		const made = opening();
		await holds(made, { groupKey: GROUP.toString('hex') });
		await rejection(made.service.openChannel(made.request(1)));
		await rejection(
			made.service.openChannel(made.request(2, { groupKey: GROUP }))
		);
		expect(made.terms).to.have.length(2);
		for (const terms of made.terms) {
			expect(terms.groupKey?.equals(GROUP)).to.equal(true);
			expect(terms.assets).to.deep.equal([
				{ assetId: FUNDED_ASSET, amount: 100n }
			]);
		}
		// An asset of no group opens as before.
		const plain = opening();
		await holds(plain);
		await rejection(plain.service.openChannel(plain.request(3)));
		expect(plain.terms.map((terms) => terms.groupKey)).to.deep.equal([
			undefined
		]);
	});

	it('quotes Bitcoin fees for zero units of an unfamiliar ID without writing wallet rows', async () => {
		const made = opening();
		const before = [...made.backend.rows];
		const quote = await made.service.quoteFunding(
			made.request(7, {
				assets: [{ assetId: Buffer.alloc(32, 98), amount: 0n }],
				groupKey: GROUP
			})
		);
		expect(quote).to.deep.equal({
			feeSatoshis: 276n,
			vsize: 276,
			reserveSatoshis: 1000n
		});
		expect([...made.backend.rows]).to.deep.equal(before);
		expect(made.terms).to.be.empty;
	});

	for (const count of [2, 3]) {
		it(`quotes a shared anchor and opens ${count} issuances by named or inferred group`, async () => {
			const made = opening();
			const outputs = groupedOutputs(count);
			const assets = outputs.map(({ assetId, amount }) => ({
				assetId,
				amount
			}));
			for (const item of assets)
				await holds(made, {
					assetId: item.assetId,
					groupKey: GROUP.toString('hex')
				});
			const before = [...made.backend.rows];
			const single = await made.service.quoteFunding(
				made.request(1, { assets: assets.slice(0, 1) })
			);
			for (const named of [false, true]) {
				const request = made.request(named ? 8 : 9, {
					assets,
					...(named ? { groupKey: GROUP } : {})
				});
				expect(await made.service.quoteFunding(request)).to.deep.equal(single);
				if (!named) expect([...made.backend.rows]).to.deep.equal(before);
				await rejection(made.service.openChannel(request));
				expect(made.terms.at(-1)).to.deep.include({ assets, groupKey: GROUP });
				const row = JSON.parse(
					made.backend.rows.get(
						ROWS + 'destination/' + request.pendingChannelId.toString('hex')
					)!
				);
				expect(
					row.scripts.map((item: { assetId: string }) => item.assetId)
				).to.deep.equal(assets.map((item) => item.assetId.toString('hex')));
				expect(
					new Set(
						row.scripts.map(
							(item: { key: { index: number } }) => item.key.index
						)
					).size
				).to.equal(count);
			}
		});
	}

	it('shares destination keys and a reservation under overlapping retries, and rejects a different issuance set', async () => {
		const made = opening(),
			all = groupedOutputs(3);
		const balances = all.map(({ assetId, amount }) => ({ assetId, amount }));
		for (const { assetId } of balances)
			await holds(made, { assetId, groupKey: GROUP.toString('hex') });
		const request = made.request(15, {
			assets: balances.slice(0, 2),
			groupKey: GROUP
		});
		const different = { ...request, assets: balances.slice(1) };
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const derive = made.wallet.keys.deriveNextKey.bind(made.wallet.keys);
		let keys = 0;
		made.wallet.keys.deriveNextKey = async (
			family
		): ReturnType<typeof derive> => {
			keys++;
			await barrier;
			return derive(family);
		};
		const preparations: lightning.FundingTerms[] = [];
		const owner = request.pendingChannelId.toString('hex');
		let reservations = 0;
		const store = made.wallet.stores.assets;
		const reserve = async (terms: lightning.FundingTerms): Promise<void> => {
			preparations.push(terms);
			const records = (await store.listAssets()).filter((coin) =>
				terms.assets.some((out) => out.assetId.toString('hex') === coin.assetId)
			);
			// Rechecking this owner's existing reservation has no effect, as in FundingWallet.
			if (records.some((coin) => coin.reservedBy !== owner)) {
				expect(await store.reserveAssets!(owner, records)).to.equal(true);
				reservations++;
			}
		};
		let previous = Promise.resolve();
		innards(made.service).fundingWallet.prepare = async ({
			terms
		}: {
			terms: lightning.FundingTerms;
		}): Promise<never> => {
			previous = previous.then(() => reserve(terms));
			await previous;
			throw new Error('funding was recorded');
		};
		const first = rejection(made.service.openChannel(request));
		await settle();
		const retry = rejection(made.service.openChannel(request));
		const competing = rejection(made.service.openChannel(different));
		await settle();
		release();
		const [one, two, changed] = await Promise.all([first, retry, competing]);
		expect(one).to.equal('Error: funding was recorded');
		expect(two).to.equal(one);
		expect(changed).to.be.a('string').and.not.equal(one);
		expect(keys).to.equal(3);
		expect(reservations).to.equal(1);
		const row = JSON.parse(
			made.backend.rows.get(ROWS + 'destination/' + owner)!
		);
		expect(
			row.scripts.map((item: { assetId: string }) => item.assetId)
		).to.deep.equal(request.assets.map((out) => out.assetId.toString('hex')));
		for (const terms of preparations)
			expect(terms.assets).to.deep.equal(request.assets);
		expect(
			(await store.listAssets())
				.filter((coin) => coin.reservedBy === owner)
				.map((coin) => coin.assetId)
				.sort()
		).to.deep.equal(
			request.assets.map((out) => out.assetId.toString('hex')).sort()
		);
	});

	it('refuses, before anything is written or funded, unsupported sets, a collectible and an unconfirmed group', async () => {
		const made = opening();
		await holds(made, { groupKey: GROUP.toString('hex') });
		const other = Buffer.alloc(32, 9);
		await holds(made, { assetId: other, type: 1 });
		const grouped = groupedOutputs(4);
		for (const item of grouped)
			await holds(made, {
				assetId: item.assetId,
				groupKey: GROUP.toString('hex')
			});
		const otherGroup = Buffer.alloc(32, 6),
			ungrouped = Buffer.alloc(32, 5);
		await holds(made, { assetId: otherGroup, groupKey: KEY.toString('hex') });
		await holds(made, { assetId: ungrouped });
		const units = (id: Buffer): lightning.AssetBalance => ({
			assetId: id,
			amount: 1n
		});
		const before = [...made.backend.rows.keys()].sort();
		const refused: object[] = [
			{ assets: grouped.map((out) => units(out.assetId)) },
			{ assets: [units(FUNDED_ASSET), units(FUNDED_ASSET)] },
			{ assets: [units(FUNDED_ASSET), units(otherGroup)] },
			{ assets: [units(FUNDED_ASSET), units(ungrouped)] },
			// The second ID has no record to establish membership.
			{
				assets: [
					{ assetId: FUNDED_ASSET, amount: 60n },
					{ assetId: Buffer.alloc(32, 8), amount: 40n }
				],
				groupKey: GROUP
			},
			{ assets: [] },
			// A collectible.
			{ assets: [{ assetId: other, amount: 1n }] },
			// Another group than the asset's.
			{ groupKey: KEY }
		];
		for (const more of refused) {
			expect(
				await rejection(made.service.openChannel(made.request(4, more)))
			).to.equal(CODE);
			if ((more as { assets?: unknown[] }).assets?.length !== 0)
				expect(
					await rejection(
						made.service.quoteFunding({
							...made.request(4, more),
							feeRate: 1
						})
					)
				).to.equal(CODE);
		}
		// A group named for an asset of none.
		const plain = opening();
		await holds(plain);
		expect(
			await rejection(
				plain.service.openChannel(plain.request(5, { groupKey: GROUP }))
			)
		).to.equal(CODE);
		expect(
			await rejection(
				made.service.openChannel(
					made.request(6, { groupKey: Buffer.alloc(32, 2) })
				)
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
		expect(made.terms).to.deep.equal([]);
		expect(plain.terms).to.deep.equal([]);
		expect([...made.backend.rows.keys()].sort()).to.deep.equal(before);
	});

	it('admits verified proposals of one to three grouped issuances and prepares every shutdown key', async () => {
		const seen: lightning.IncomingFundingProposal[] = [];
		let permitted = true;
		const started = startedService(peers(), {
			acceptIncoming: (proposal) => {
				seen.push(proposal);
				return permitted;
			}
		});
		const accept = (
			innards(started.service).funding as {
				options: {
					acceptIncoming(
						proposal: lightning.IncomingFundingProposal
					): Promise<false | lightning.IncomingFundingAcceptance>;
				};
			}
		).options.acceptIncoming;
		const proposal = (
			seed: number,
			outputs: tapchannelmsg.AssetOutput[]
		): lightning.IncomingFundingProposal => ({
			peer: KEY,
			pendingChannelId: Buffer.alloc(32, seed),
			expiresAt: 5_000n,
			assets: outputs.map(({ assetId, amount }) => ({ assetId, amount })),
			inputProofs: outputs.map((out) => out.proof),
			outputs: outputs.map((out) => out.proof.asset)
		});
		for (const count of [1, 2, 3]) {
			const offer = proposal(count, groupedOutputs(count));
			const taken = await accept(offer);
			expect(taken && taken.groupKey).to.deep.equal(GROUP);
			expect(seen).to.have.length(count);
			expect(seen.at(-1)).to.deep.include({
				assets: offer.assets,
				groupKey: GROUP
			});
			const row = JSON.parse(
				started.backend.rows.get(
					ROWS + 'destination/' + offer.pendingChannelId.toString('hex')
				)!
			);
			expect(
				row.scripts.map((item: { assetId: string }) => item.assetId)
			).to.deep.equal(offer.assets.map((item) => item.assetId.toString('hex')));
		}
		const plain = await accept(
			proposal(4, [
				{ assetId: FUNDED_ASSET, amount: FUNDED_AMOUNT, proof: FUNDED }
			])
		);
		expect(plain && 'groupKey' in plain).to.equal(false);
		expect(seen.at(-1)?.groupKey).to.equal(undefined);
		permitted = false;
		const refused = proposal(5, groupedOutputs(2));
		expect(await accept(refused)).to.equal(false);
		expect(seen).to.have.length(5);
		expect(
			started.backend.rows.has(
				ROWS + 'destination/' + refused.pendingChannelId.toString('hex')
			)
		).to.equal(false);
	});

	it('says with a code of its own that a group cannot be shown to be real, without a resolver or when it fails', async () => {
		const resolverOf = (
			started: Started
		): ((key: Buffer) => Promise<proof.File>) =>
			(
				innards(started.service).funding as {
					options: {
						verification: {
							resolveGroupProof(key: Buffer): Promise<proof.File>;
						};
					};
				}
			).options.verification.resolveGroupProof;
		expect(
			await rejection(resolverOf(startedService(peers()))(GROUP))
		).to.equal('ERR_BEIGNET_LN_GROUP_PROOF');
		const asked: string[] = [];
		const failing = startedService(peers(), {
			groupProofResolver: async (key) => {
				asked.push(key);
				throw new Error('the proof server is away');
			}
		});
		expect(await rejection(resolverOf(failing)(GROUP))).to.equal(
			'ERR_BEIGNET_LN_GROUP_PROOF'
		);
		expect(asked).to.deep.equal([GROUP.toString('hex')]);
		// What a resolver gives is handed on as a file, for the library to
		// verify before it believes the group.
		const file = proof.encodeFile(proof.newFile(0, [FUNDED]));
		const given = startedService(peers(), {
			groupProofResolver: async () => file
		});
		expect((await resolverOf(given)(GROUP)).proofs).to.have.length(1);
	});

	const ready = (
		declared = true
	): Started & { channel: FakeChannel; asked: rfq.QuoteRequest[] } => {
		const started = startedService(peers());
		// 50 units on this side of a channel of the grouped asset.
		const channel = fakeChannel(1, PEER, 'NORMAL', 50n, {
			proof: GROUPED,
			...(declared ? { groupKey: GROUP } : {})
		});
		started.node.channels.push(channel);
		return Object.assign(started, { channel, asked: quotingPeer(started) });
	};

	interface MixedHtlc {
		id: bigint;
		direction: native.channel.HtlcDirection;
		paymentHash: Buffer;
		state: native.channel.HtlcState;
		auxiliaryAmount: bigint;
	}
	const mixed = (): ReturnType<typeof ready> & {
		outputs: tapchannelmsg.AssetOutput[];
		htlcs: Map<string, MixedHtlc>;
	} => {
		const made = ready();
		const outputs = groupedOutputs(3);
		const data = decodeAssetFunding(made.channel.info.channelData);
		data.channel.fundedAssets = outputs;
		const channelData = encodeAssetFunding(data);
		const signed = new Map<bigint, { customData: Buffer }>();
		const htlcs = new Map<string, MixedHtlc>();
		const parts = (amounts: bigint[]): tapchannelmsg.AssetOutput[] =>
			amounts.flatMap((amount, index) => {
				if (!amount) return [];
				const out = outputs[index];
				return [
					{
						...out,
						amount,
						proof: { ...out.proof, asset: { ...out.proof.asset, amount } }
					}
				];
			});
		const commitment = {
			localAssets: parts([7n, 10n, 3n]),
			remoteAssets: parts([1n, 6n, 23n]),
			outgoingHtlcAssets: new Map([[7n, parts([2n, 3n, 0n])]]),
			incomingHtlcAssets: new Map([[8n, parts([0n, 1n, 4n])]]),
			auxLeaves: {
				outgoingHtlcLeaves: new Map(),
				incomingHtlcLeaves: new Map()
			}
		};
		signed.set(4n, { customData: tapchannelmsg.encodeCommitment(commitment) });
		for (const [id, direction] of [
			[7n, native.channel.HtlcDirection.OFFERED],
			[8n, native.channel.HtlcDirection.RECEIVED]
		] as const) {
			htlcs.set(`${direction.toLowerCase()}-${id}`, {
				id,
				direction,
				paymentHash: Buffer.alloc(32, Number(id)),
				state: native.channel.HtlcState.COMMITTED,
				auxiliaryAmount: 5n
			});
		}
		Object.assign(made.channel.info, {
			channelData,
			localAssetBalance: 20n,
			remoteAssetBalance: 30n
		});
		Object.assign(made.channel.state, {
			localCommitmentNumber: 4n,
			htlcs,
			auxiliaryState: {
				channelData,
				localBalance: 20n,
				remoteBalance: 30n,
				localCommitments: signed,
				remoteCommitments: new Map()
			}
		});
		return { ...made, outputs, htlcs };
	};

	const splitOf = (service: Started['service']): (bigint | undefined)[][] =>
		service.channels()[0].assets.map(({ local, remote }) => [local, remote]);
	const split = [
		[7n, 1n],
		[10n, 6n],
		[3n, 23n]
	];
	const unknown = Array.from({ length: 3 }, () => [undefined, undefined]);

	it('uses the signed local view only while both totals and directional HTLCs match', () => {
		const made = mixed();
		expect(splitOf(made.service)).to.deep.equal(split);
		const old = made.htlcs.get('offered-7')!;
		made.htlcs.delete('offered-7');
		made.htlcs.set('offered-9', { ...old, id: 9n });
		expect(splitOf(made.service)).to.deep.equal(unknown);
		made.htlcs.delete('offered-9');
		made.htlcs.set('offered-7', { ...old, auxiliaryAmount: 4n });
		made.htlcs.get('received-8')!.auxiliaryAmount = 6n;
		expect(splitOf(made.service)).to.deep.equal(unknown);
		made.htlcs.get('received-8')!.auxiliaryAmount = 5n;
		made.htlcs.set('offered-7', old);
		expect(splitOf(made.service)).to.deep.equal(split);
		made.channel.info.localAssetBalance = 15n;
		made.channel.info.remoteAssetBalance = 35n;
		expect(splitOf(made.service)).to.deep.equal(unknown);
		expect(made.service.channels()[0]).to.deep.include({
			localAssetBalance: 15n,
			remoteAssetBalance: 35n
		});
		made.channel.info.localAssetBalance = 20n;
		made.channel.info.remoteAssetBalance = 30n;
		made.channel.state.localCommitmentNumber = 5n;
		expect(splitOf(made.service)).to.deep.equal(unknown);
	});

	it('keeps an observed split for a missing or closed channel, restores it and reads earlier totals-only records', async () => {
		const made = mixed();
		await made.service.resume();
		made.node.channels.splice(0);
		expect(made.service.channels()[0].engine).to.equal('missing');
		expect(splitOf(made.service)).to.deep.equal(split);
		const restored = startedService(peers());
		restoreAssetLightningBackup(
			restored.store,
			assetLightningBackup(made.store)
		);
		expect(splitOf(restored.service)).to.deep.equal(split);
		const key = ROWS + 'last/' + made.channel.info.channelId.toString('hex');
		const row = JSON.parse(made.backend.rows.get(key)!);
		made.backend.rows.set(key, JSON.stringify({ ...row, state: 'CLOSED' }));
		expect(made.service.channels()[0].state).to.equal('CLOSED');
		expect(splitOf(made.service)).to.deep.equal(split);
		// Recreate precisely the assets entries written by the v1 totals-only writer.
		const old = {
			...row,
			assets: made.outputs.map((out) => ({
				assetId: out.assetId.toString('hex'),
				amount: out.amount.toString()
			}))
		};
		const legacy = startedService(peers());
		legacy.backend.rows.set(key, JSON.stringify(old));
		expect(splitOf(legacy.service)).to.deep.equal(unknown);
		legacy.backend.rows.set(
			key,
			JSON.stringify({
				...old,
				assets: [{ assetId: FUNDED_ASSET.toString('hex'), amount: '50' }]
			})
		);
		expect(splitOf(legacy.service)).to.deep.equal([[20n, 30n]]);
	});

	it('stores newer aggregate totals without carrying over an earlier per-ID split', async () => {
		const made = mixed();
		await made.service.resume();
		made.channel.info.localAssetBalance = 15n;
		made.channel.info.remoteAssetBalance = 35n;
		await made.service.resume();
		made.node.channels.splice(0);
		expect(made.service.channels()[0]).to.deep.include({
			localAssetBalance: 15n,
			remoteAssetBalance: 35n
		});
		expect(splitOf(made.service)).to.deep.equal(unknown);
	});

	it('routes a mixed channel by group and receives both grouped wire encodings', async () => {
		for (const placeholder of [false, true]) {
			const made = mixed();
			const limited = made.service.paymentLimits();
			expect(limited).to.have.length(1);
			expect(limited[0]).to.deep.include({
				groupKey: GROUP,
				maxSend: 20n,
				maxReceive: 30n
			});
			const amount = 15n;
			const invoice = payable(made, amount).invoice;
			expect(
				await rejection(
					made.service.quotePayment({
						invoice,
						asset: { assetId: made.outputs[0].assetId },
						channelId: made.channel.info.channelId
					})
				)
			).to.be.a('string');
			const groupQuote = await made.service.quotePayment({
				invoice,
				asset: { groupKey: GROUP },
				channelId: made.channel.info.channelId
			});
			expect(groupQuote.assetAmount).to.equal(amount);
			const terms = await made.service.quoteInvoice({
				asset: { groupKey: GROUP },
				amount
			});
			const incoming = await made.service.createInvoice({
				quoteId: terms.quoteId
			});
			const balances = placeholder
				? [{ assetId: GROUP.subarray(1), amount }]
				: [
						{ assetId: made.outputs[0].assetId, amount: 5n },
						{ assetId: made.outputs[1].assetId, amount: 10n }
					];
			const result = made.node.receiveHtlc(made.channel, {
				paymentHash: incoming.paymentHash,
				wireAmountMsat: 354000n,
				customRecords: lightning.htlcToCustomRecords({
					balances,
					rfqId: terms.quoteId
				})
			});
			expect(result.value).to.be.a('bigint');
			made.node.settleReceived(made.channel, result.htlcId);
			await settle();
			expect(
				made.service
					.invoices()
					.find((item) => item.paymentHash.equals(incoming.paymentHash))
			).to.deep.include({ status: 'paid', receivedAssetAmount: amount });
		}
	});

	it('is named by its group in the channel list and in what one payment can carry', async () => {
		const made = ready();
		const [listed] = made.service.channels();
		expect(listed.groupKey?.equals(GROUP)).to.equal(true);
		expect(listed.assets.map((item) => item.assetId)).to.deep.equal([
			FUNDED_ASSET
		]);
		const [limit] = made.service.paymentLimits();
		expect(limit.groupKey?.equals(GROUP)).to.equal(true);
		expect(limit.assetId).to.equal(undefined);
		expect(limit.maxSend).to.equal(50n);
		expect(limit.maxReceive).to.equal(FUNDED_AMOUNT - 50n);
	});

	/** An HTLC of the peer for an invoice, its units under `id`. */
	const pays = (
		made: ReturnType<typeof ready>,
		invoice: entry.AssetInvoiceView,
		quoteId: Buffer,
		id: Buffer
	): bigint | undefined => {
		const taken = made.node.receiveHtlc(made.channel, {
			paymentHash: invoice.paymentHash,
			wireAmountMsat: 354_000n,
			customRecords: lightning.htlcToCustomRecords({
				balances: [{ assetId: id, amount: 40n }],
				rfqId: quoteId
			})
		});
		// The engine settles what the provider valued.
		if (taken.value !== undefined)
			made.node.settleReceived(made.channel, taken.htlcId);
		return taken.value;
	};
	const invoiced = async (
		made: ReturnType<typeof ready>,
		asset: { groupKey: Buffer } | { assetId: Buffer }
	): Promise<{ invoice: entry.AssetInvoiceView; quoteId: Buffer }> => {
		const quote = await made.service.quoteInvoice({ asset, amount: 40n });
		return {
			quoteId: quote.quoteId,
			invoice: await made.service.createInvoice({ quoteId: quote.quoteId })
		};
	};

	it('is paid into under an invoice that names the group, by an HTLC in units of the asset ID or of the group', async () => {
		const made = ready();
		const one = await invoiced(made, { groupKey: GROUP });
		// The peer is asked for a price under the name of the group.
		expect(
			lightning.quoteAssetSpecifier(made.asked[0]).groupKey?.equals(GROUP)
		).to.equal(true);
		expect(pays(made, one.invoice, one.quoteId, FUNDED_ASSET)).to.be.a(
			'bigint'
		);
		await settle();
		// The way upstream writes the units of a channel of a group: under
		// the group's key without its first byte.
		const two = await invoiced(made, { groupKey: GROUP });
		expect(pays(made, two.invoice, two.quoteId, GROUP.subarray(1))).to.be.a(
			'bigint'
		);
		await settle();
		expect(
			made.service
				.invoices()
				.map((item) => [item.status, item.receivedAssetAmount])
		).to.deep.equal([
			['paid', 40n],
			['paid', 40n]
		]);
	});

	it('is paid into under an invoice that names the asset ID only by an HTLC in units of that asset ID', async () => {
		const made = ready();
		const one = await invoiced(made, { assetId: FUNDED_ASSET });
		expect(
			lightning.quoteAssetSpecifier(made.asked[0]).assetId?.equals(FUNDED_ASSET)
		).to.equal(true);
		// Units under the group's name are not what this invoice asked for.
		expect(() =>
			pays(made, one.invoice, one.quoteId, GROUP.subarray(1))
		).to.throw();
		expect(pays(made, one.invoice, one.quoteId, FUNDED_ASSET)).to.be.a(
			'bigint'
		);
		await settle();
		expect(
			made.service
				.invoices()
				.map((item) => [item.status, item.receivedAssetAmount])
		).to.deep.equal([['paid', 40n]]);
	});

	it('refuses units under the name of the group in a channel whose own data declares none', async () => {
		const made = ready(false);
		const quote = await made.service.quoteInvoice({
			asset: { groupKey: GROUP },
			amount: 40n
		});
		const invoice = await made.service.createInvoice({
			quoteId: quote.quoteId
		});
		expect(() =>
			made.node.hooks!.provider.validateHtlc(
				made.channel.state as never,
				{
					customRecords: lightning.htlcToCustomRecords({
						balances: [{ assetId: GROUP.subarray(1), amount: 40n }],
						rfqId: quote.quoteId
					})
				} as never
			)
		).to.throw(/do not belong to this channel/);
		// Units of its asset ID are taken, for an invoice that names the group.
		expect(
			made.node.receiveHtlc(made.channel, {
				paymentHash: invoice.paymentHash,
				wireAmountMsat: 354_000n,
				customRecords: lightning.htlcToCustomRecords({
					balances: [{ assetId: FUNDED_ASSET, amount: 40n }],
					rfqId: quote.quoteId
				})
			}).value
		).to.be.a('bigint');
	});

	it('pays out under a quote asked by the name of the group, with an HTLC in units of its asset ID', async () => {
		const made = ready();
		const invoice = payable(made).invoice;
		// `payable` set the route; the peer answers the quote request.
		made.asked = quotingPeer(made);
		const quoted = await made.service.quotePayment({
			invoice,
			asset: { groupKey: GROUP }
		});
		expect(
			lightning.quoteAssetSpecifier(made.asked[0]).groupKey?.equals(GROUP)
		).to.equal(true);
		expect(quoted.assetAmount).to.equal(25n);
		expect(
			await made.service.payInvoice({
				quoteId: quoted.quoteId,
				maxAssetAmount: quoted.assetAmount
			})
		).to.deep.include({ status: 'pending', assetAmount: 25n });
		const sent = (
			made.channel.state.htlcs as Map<
				string,
				{ customRecords: Map<bigint, Buffer> }
			>
		).get('offered-0')!;
		const htlc = lightning.htlcFromCustomRecords(sent.customRecords);
		expect(
			htlc.balances.map((balance) => [
				balance.assetId.toString('hex'),
				balance.amount
			])
		).to.deep.equal([[FUNDED_ASSET.toString('hex'), 25n]]);
		expect(htlc.rfqId?.equals(quoted.quoteId)).to.equal(true);
		expect(
			[...made.backend.rows.keys()].some((key) =>
				key.startsWith(ROWS + 'sent/')
			)
		).to.equal(true);
	});

	it('closes cooperatively and by force as any channel does, and its recovery is taken up', async () => {
		const made = ready();
		await made.service.closeChannel({ channelId: made.channel.info.channelId });
		await made.service.closeChannel({
			channelId: made.channel.info.channelId,
			force: true
		});
		expect(made.node.closed.map((call) => call[0])).to.deep.equal([
			'close',
			'force'
		]);
		await settle();
		expect(
			made.events
				.filter((event) => event.type === 'recovery')
				.map((event) => event.type === 'recovery' && event.status)
		).to.deep.equal(['pending']);
	});
});
