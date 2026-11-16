import { expect } from 'chai';
import { lightning, proof, rfq } from 'ts-tap';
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

/**
 * A grouped asset in a channel: stablecoins are issued so. One asset ID of
 * a group a channel, named by its group in what the wallet says of it and
 * in what it asks a peer.
 */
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

	it('refuses, before anything is written or funded, several asset IDs, a collectible, and a group the asset is not of', async () => {
		const made = opening();
		await holds(made, { groupKey: GROUP.toString('hex') });
		const other = Buffer.alloc(32, 9);
		await holds(made, { assetId: other, type: 1 });
		const before = [...made.backend.rows.keys()].sort();
		const refused: object[] = [
			// Two tranches of a group, with the group named.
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

	it("turns down a peer's channel of several asset IDs before the wallet is asked, and takes one of a grouped asset as a channel of its group", async () => {
		const seen: lightning.IncomingFundingProposal[] = [];
		const started = startedService(peers(), {
			acceptIncoming: (proposal) => {
				seen.push(proposal);
				return true;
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
			outputs: lightning.IncomingFundingProposal['outputs']
		): lightning.IncomingFundingProposal => ({
			peer: KEY,
			pendingChannelId: Buffer.alloc(32, seed),
			expiresAt: 5_000n,
			assets: outputs.map((output, index) => ({
				assetId: index ? Buffer.alloc(32, index) : FUNDED_ASSET,
				amount: output.amount
			})),
			inputProofs: [GROUPED],
			outputs
		});
		expect(await accept(proposal(1, [GROUPED.asset, GROUPED.asset]))).to.equal(
			false
		);
		expect(seen).to.deep.equal([]);
		expect(
			started.errors.map((error) => (error as { code?: string }).code)
		).to.deep.equal([CODE]);
		const taken = await accept(proposal(2, [GROUPED.asset]));
		expect(taken && taken.groupKey?.equals(GROUP)).to.equal(true);
		expect(seen).to.have.length(1);
		expect(seen[0].groupKey?.equals(GROUP)).to.equal(true);
		// An asset of no group is taken as before, and declares none.
		const plain = await accept(proposal(3, [FUNDED.asset]));
		expect(plain && 'groupKey' in plain).to.equal(false);
		expect(seen[1].groupKey).to.equal(undefined);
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
