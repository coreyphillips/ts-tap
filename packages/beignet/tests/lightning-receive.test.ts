import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'doberge';
import type * as entry from '../src/lightning';
import {
	auxiliaryInvoiceError,
	fakeChannel,
	fakeOrdinaryChannel,
	FUNDED_ASSET,
	innards,
	KEY,
	peerInvoice,
	quotingPeer,
	rejection,
	routesThrough,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type FakeHtlc,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const ROWS = 'tap/ln/tap/channel/v1/';
/** One unit a satoshi, as two user wallets agree. */
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
/** 6,500,000 units a bitcoin: 250 units come back from millisatoshis as 249. */
const ROUNDING: rfq.FixedPoint = { coefficient: 6_500_000n, scale: 0 };
/** 125.00005 units a millisatoshi: 250 units have a face of one millisatoshi. */
const COARSE: rfq.FixedPoint = { coefficient: 12_500_005_000_000n, scale: 0 };
/** Lets what was put off until after an engine hook run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
const { Feature } = native.features;
/** Each routing hint of an invoice, as `node/short channel id` of each hop. */
const hopsOf = (hints: native.invoice.IRoutingHintHop[][] = []): string[][] =>
	hints.map((hint) =>
		hint.map(
			(hop) =>
				`${hop.pubkey.toString('hex')}/${hop.shortChannelId.toString('hex')}`
		)
	);
/** The short channel id of a quote's alias, in hex. */
const aliasOf = (quoteId: Buffer): string => {
	const scid = Buffer.alloc(8);
	scid.writeBigUInt64BE(rfq.quoteIdToScid(quoteId));
	return scid.toString('hex');
};

/**
 * Invoices made for real: the service, the payments, the quote book and the
 * invoice book are the library's own. The peer answers quote requests over
 * the fake node's custom messages, and the fake node makes the invoice,
 * asks the provider about each HTLC that reaches it and settles what the
 * provider accepts, as the engine does.
 */
describe('an invoice of the Lightning entry, and what the wallet says was received for it', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	type Made = Started & {
		channel: FakeChannel;
		asked: rfq.QuoteRequest[];
		rate: rfq.FixedPoint | undefined;
		/** An HTLC of the peer for the invoice, carrying `units` under `quoteId`. */
		pays(
			invoice: entry.AssetInvoiceView,
			quoteId: Buffer,
			units: bigint
		): { htlcId: bigint; value: bigint | undefined };
	};
	const ready = (rate: rfq.FixedPoint | undefined = NOMINAL): Made => {
		const started = startedService();
		// 50 units on this side of a channel of 300: 250 can come in.
		const channel = fakeChannel(1, PEER, 'NORMAL', 50n);
		started.node.channels.push(channel);
		const made = Object.assign(started, {
			channel,
			rate,
			asked: [] as rfq.QuoteRequest[],
			pays: (
				invoice: entry.AssetInvoiceView,
				quoteId: Buffer,
				units: bigint
			): { htlcId: bigint; value: bigint | undefined } =>
				started.node.receiveHtlc(channel, {
					paymentHash: invoice.paymentHash,
					wireAmountMsat: 354_000n,
					customRecords: lightning.htlcToCustomRecords({
						balances: [{ assetId: FUNDED_ASSET, amount: units }],
						rfqId: quoteId
					})
				})
		});
		made.asked = quotingPeer(started, () => made.rate);
		return made;
	};
	const invoiceEvents = (made: Started): entry.AssetLightningEvent[] =>
		made.events.filter((event) => event.type === 'invoice');

	describe('the quote for an invoice', () => {
		it('asks the peer of a channel that can receive the amount, and keeps what it answers', async () => {
			const made = ready();
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			expect(made.asked).to.have.length(1);
			expect(made.asked[0]).to.include({
				transferType: rfq.TransferType.ReceivePayment,
				maxInAsset: 250n,
				minInAsset: 250n
			});
			expect(quote).to.include({
				assetAmount: 250n,
				milliSatoshi: 250_000n,
				priced: false
			});
			expect(quote.peer.equals(KEY)).to.equal(true);
			expect(quote.quoteId.equals(made.asked[0].id)).to.equal(true);
			expect(
				JSON.parse(
					made.backend.rows.get(
						ROWS + 'invoice-quote/' + quote.quoteId.toString('hex')
					)!
				)
			).to.include({ peer: PEER, amount: '250' });
		});

		it('refuses more than any channel can receive, and asks no peer', async () => {
			const made = ready();
			expect(
				await rejection(
					made.service.quoteInvoice({
						asset: { assetId: FUNDED_ASSET },
						amount: 251n
					})
				)
			).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_INBOUND');
			expect(made.asked).to.have.length(0);
		});

		it('says so when the peer gives no price', async () => {
			const made = ready();
			made.rate = undefined;
			expect(
				await rejection(
					made.service.quoteInvoice({
						asset: { assetId: FUNDED_ASSET },
						amount: 250n
					})
				)
			).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
		});

		it('refuses a rate under which far fewer units would be worth the invoice, and keeps nothing of it', async () => {
			const made = ready(COARSE);
			expect(
				await rejection(
					made.service.quoteInvoice({
						asset: { assetId: FUNDED_ASSET },
						amount: 250n
					})
				)
			).to.equal('ERR_BEIGNET_LN_RATE_TOO_COARSE');
			expect(made.asked).to.have.length(1);
			// The peer's answer was not kept: nothing can be paid under it.
			expect(
				new lightning.QuoteBook(made.store, {
					now: (): bigint => made.clock.now
				}).get(KEY, made.asked[0].id)
			).to.equal(undefined);
			expect(
				[...made.backend.rows.keys()].filter((key) =>
					key.startsWith(ROWS + 'invoice-quote/')
				)
			).to.deep.equal([]);
		});

		it('takes a rate that rounds a payer down by one unit, and no more', async () => {
			const made = ready(ROUNDING);
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			expect(quote.milliSatoshi).to.equal(3_846_153n);
			expect(quote.priced).to.equal(true);
		});
	});

	describe('the quotes a peer asks this wallet for', () => {
		type Sent = { type: number; payload: Buffer };
		/** What this wallet answers the peer, and the peer asking for a quote to be paid under. */
		const peerAsks = (
			made: Made
		): { sent: Sent[]; ask(seed: number, units?: bigint): Promise<Sent> } => {
			const sent: Sent[] = [];
			const answer = made.node.sendRawCustomMessage as (
				...args: unknown[]
			) => void;
			made.node.sendRawCustomMessage = (
				peer: string,
				type: number,
				payload: Buffer
			): void => {
				sent.push({ type, payload });
				answer(peer, type, payload);
			};
			return {
				sent,
				ask: async (seed: number, units = 10n): Promise<Sent> => {
					made.node.emit('raw-custom-message', {
						peerPubkey: PEER,
						type: rfq.RFQ_REQUEST_TYPE,
						payload: rfq.encodeRequest({
							version: 1,
							id: Buffer.alloc(32, seed),
							transferType: rfq.TransferType.ReceivePayment,
							expiry: made.clock.now + 86_400n,
							inAsset: { assetId: FUNDED_ASSET },
							outAsset: { assetId: Buffer.alloc(32) },
							maxInAsset: units
						})
					});
					await settle();
					return sent[sent.length - 1];
				}
			};
		};
		const issued = (made: Made): lightning.StoredQuote[] =>
			new lightning.QuoteBook(made.store, {
				now: (): bigint => made.clock.now
			})
				.list()
				.filter((quote) => quote.origin === 'local');

		it('are priced at one unit a satoshi and live an hour, however long the peer asks for', async () => {
			const made = ready();
			const peer = peerAsks(made);
			const answer = await peer.ask(0x31);
			expect(answer.type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			const accept = rfq.decodeAccept(answer.payload);
			expect(accept.expiry).to.equal(made.clock.now + 3_600n);
			expect(accept.inAssetRate).to.deep.equal(NOMINAL);
			expect(issued(made)).to.have.length(1);
		});

		it('are bounded for each peer, and never keep the wallet from a quote of its own', async () => {
			const made = ready();
			const peer = peerAsks(made);
			for (let i = 0; i < 8; i++)
				expect((await peer.ask(0x31 + i)).type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			// The ninth is turned down: the peer holds as many as one peer may.
			expect((await peer.ask(0x50)).type).to.equal(rfq.RFQ_REJECT_TYPE);
			expect(issued(made)).to.have.length(8);
			// One it holds is answered again, as it was.
			expect((await peer.ask(0x31)).type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			// The wallet's own quotes are not counted with them.
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			const invoice = await made.service.createInvoice({
				quoteId: quote.quoteId
			});
			expect(invoice.assetAmount).to.equal(250n);
			// An hour on they are over, and the peer is given quotes again.
			made.clock.now += 3_601n;
			expect((await peer.ask(0x51)).type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			expect(issued(made).length).to.be.lessThan(9);
		});

		const sentQuote = (made: Made, id: bigint): Buffer | undefined => {
			const htlcs = made.channel.state.htlcs as Map<string, FakeHtlc>;
			const sent = htlcs.get(`offered-${id}`)!;
			return lightning.htlcFromCustomRecords(sent.customRecords).rfqId;
		};

		it('keeps the negotiated quote on the wire and never revives a used payment attempt', async () => {
			const made = ready();
			const peer = peerAsks(made);
			const id = Buffer.alloc(32, 0x31);
			expect((await peer.ask(0x31)).type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			const { invoice, preimage } = peerInvoice(made, id, 10n, 0x31);
			const quote = (): Promise<entry.AssetPaymentQuoteView> =>
				made.service.quotePayment({
					invoice,
					asset: { assetId: FUNDED_ASSET }
				});
			const pay = (quoteId: Buffer): Promise<entry.AssetPaymentView> =>
				made.service.payInvoice({ quoteId, maxAssetAmount: 10n });
			const first = await quote();
			expect(first.quoteIds).to.deep.equal([id]);
			expect(first.quoteId).not.to.deep.equal(id);
			expect(await rejection(pay(id))).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			expect(made.node.sends).to.have.length(0);
			await pay(first.quoteId);
			expect(sentQuote(made, 0n)).to.deep.equal(id);
			made.node.endHtlc(made.channel, 0n, 'failed');
			await settle();
			const next = await quote();
			expect(next.quoteIds).to.deep.equal([id]);
			expect(next.quoteId).not.to.deep.equal(first.quoteId);
			expect(await rejection(pay(first.quoteId))).to.equal(
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			);
			expect(made.node.sends).to.have.length(1);
			await pay(next.quoteId);
			expect(sentQuote(made, 1n)).to.deep.equal(id);
			made.node.endHtlc(made.channel, 1n, 'fulfilled', { preimage });
			await settle();
			expect(issued(made)[0].spent).to.equal(true);
			expect(made.channel.info.localAssetBalance).to.equal(40n);
			expect(made.asked).to.deep.equal([]);
		});

		it('refuses a peer invoice when only parts can route, without asking for a replacement quote', async () => {
			const made = ready();
			const peer = peerAsks(made);
			const id = Buffer.alloc(32, 0x31);
			expect((await peer.ask(0x31)).type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			const bits = native.features.FeatureFlags.empty();
			bits.setCompulsory(Feature.TLV_ONION);
			bits.setCompulsory(Feature.PAYMENT_SECRET);
			bits.setOptional(Feature.BASIC_MPP);
			const { invoice } = peerInvoice(made, id, 10n, 0x31, bits);
			// The channel has room for both parts and their bitcoin carriers.
			Object.assign(made.channel, { spendableMsat: 90_000_000n });
			const routes = routesThrough(made, { limitMsat: 5_000n });
			const params = { invoice, asset: { assetId: FUNDED_ASSET } };
			const refused = await made.service
				.quotePayment(params)
				.catch((error: unknown) => error);
			expect(refused).to.have.property('code', 'ERR_BEIGNET_LN_PAYMENT');
			expect(refused).to.have.nested.property('details.noRoute', true);
			expect(routes.map((route) => route.amountMsat)).to.deep.equal([10_000n]);
			expect(made.asked).to.deep.equal([]);
			expect(made.node.sends).to.deep.equal([]);
			expect(
				[...made.backend.rows.keys()].some((key) =>
					key.startsWith(ROWS + 'pay-quote/')
				)
			).to.equal(false);
			routesThrough(made, { limitMsat: 10_000n });
			const quote = await made.service.quotePayment(params);
			expect(quote.quoteIds).to.deep.equal([id]);
			expect(quote.parts).to.equal(1);
		});

		/**
		 * The peer makes an invoice under the quote of `seed`, and this wallet
		 * pays it to the end. Returns the invoice.
		 */
		const paysPeer = async (
			made: Made,
			seed: number,
			units: bigint
		): Promise<string> => {
			const quoteId = Buffer.alloc(32, seed);
			const theirs = peerInvoice(made, quoteId, units, seed);
			const htlcId = made.channel.info.nextLocalHtlcId;
			const quote = await made.service.quotePayment({
				invoice: theirs.invoice,
				asset: { assetId: FUNDED_ASSET }
			});
			// Paid under the quote the invoice names, and no other.
			expect(quote.quoteIds).to.deep.equal([quoteId]);
			expect(quote.quoteId).not.to.deep.equal(quoteId);
			await made.service.payInvoice({
				quoteId: quote.quoteId,
				maxAssetAmount: units
			});
			expect(sentQuote(made, htlcId)).to.deep.equal(quoteId);
			made.node.endHtlc(made.channel, htlcId, 'fulfilled', {
				preimage: theirs.preimage
			});
			await settle();
			return theirs.invoice;
		};

		it('prices twenty invoices of the peer in a row within the hour a quote lives, each paid under its quote', async () => {
			const made = ready();
			const peer = peerAsks(made);
			const began = made.clock.now;
			for (let i = 0; i < 20; i++) {
				expect(
					(await peer.ask(0x31 + i, 2n)).type,
					`invoice ${i + 1}`
				).to.equal(rfq.RFQ_ACCEPT_TYPE);
				await paysPeer(made, 0x31 + i, 2n);
			}
			// No time went by: every quote is within its hour, and spent.
			expect(made.clock.now).to.equal(began);
			expect(issued(made)).to.have.length(20);
			expect(issued(made).every((quote) => quote.spent === true)).to.equal(
				true
			);
			expect(made.channel.info.localAssetBalance).to.equal(10n);
			expect(made.errors).to.deep.equal([]);
		});

		it('still refuses the ninth while eight are unpaid, gives the place of one that was paid, and pays nothing twice under it', async () => {
			const made = ready();
			const peer = peerAsks(made);
			for (let i = 0; i < 8; i++)
				expect((await peer.ask(0x31 + i, 2n)).type).to.equal(
					rfq.RFQ_ACCEPT_TYPE
				);
			expect((await peer.ask(0x50, 2n)).type).to.equal(rfq.RFQ_REJECT_TYPE);
			const invoice = await paysPeer(made, 0x31, 2n);
			// One place is free, and one only.
			expect((await peer.ask(0x51, 2n)).type).to.equal(rfq.RFQ_ACCEPT_TYPE);
			expect((await peer.ask(0x52, 2n)).type).to.equal(rfq.RFQ_REJECT_TYPE);
			// The wallet's own record refuses to pay the invoice again.
			expect(
				await rejection(
					made.service.quotePayment({
						invoice,
						asset: { assetId: FUNDED_ASSET }
					})
				)
			).to.equal('ERR_BEIGNET_LN_ALREADY_PAID');
			// So does the quote, where that record is not asked.
			const payments = (
				made.service as unknown as {
					payments: {
						quotePayment(params: {
							channelId: Buffer;
							invoice: string;
							asset: rfq.AssetSpecifier;
						}): Promise<unknown>;
					};
				}
			).payments;
			let said: unknown;
			try {
				await payments.quotePayment({
					channelId: made.channel.info.channelId,
					invoice,
					asset: { assetId: FUNDED_ASSET }
				});
			} catch (error) {
				said = error;
			}
			expect((said as { code?: string }).code).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			expect(String(said)).to.include('the quote it names is spent');
			// And no second HTLC is reserved under it.
			const book = new lightning.QuoteBook(made.store, {
				now: (): bigint => made.clock.now
			});
			expect(() =>
				book.reserve(KEY, Buffer.alloc(32, 0x31), {
					circuit: `${made.channel.info.channelId.toString('hex')}:OFFERED:9`,
					paymentHash: 'aa'.repeat(32),
					assetAmount: '2',
					milliSatoshi: '2000'
				})
			).to.throw('quote is spent');
		});
	});

	describe('an invoice whose record could not be written', () => {
		/** The engine makes the invoice, and the record's write then fails. */
		const halfMade = async (
			made: Made
		): Promise<{ quote: entry.AssetInvoiceQuoteView; hash: string }> => {
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			const create = made.node.createInvoice as (params: unknown) => unknown;
			made.node.createInvoice = (params: unknown): unknown => {
				const result = create(params);
				made.backend.broken = 'set';
				return result;
			};
			expect(
				await rejection(made.service.createInvoice({ quoteId: quote.quoteId }))
			).to.equal('ERR_LIGHTNING_STORAGE');
			made.backend.broken = undefined;
			made.node.createInvoice = create;
			expect(made.node.invoices.size).to.equal(1);
			expect(made.service.invoices()).to.deep.equal([]);
			return { quote, hash: [...made.node.invoices.keys()][0] };
		};

		it('is still not paid with Bitcoin: the row written before the engine was asked stands in for it', async () => {
			const made = ready();
			const { hash } = await halfMade(made);
			const face = made.node.invoices.get(hash)!.amountMsat;
			// The engine has an invoice plain Bitcoin could pay at its face.
			expect(() =>
				made.node.receiveHtlc(made.channel, {
					paymentHash: Buffer.from(hash, 'hex'),
					wireAmountMsat: face
				})
			).to.throw('never with Bitcoin');
			// Asked about the hash, the wallet wrote the record it lacked.
			expect(made.service.invoices()).to.have.length(1);
			expect(made.service.invoices()[0]).to.include({
				assetAmount: 250n,
				status: 'open'
			});
			expect(
				[...made.backend.rows.keys()].filter((key) =>
					key.startsWith(ROWS + 'invoice-making/')
				)
			).to.deep.equal([]);
		});

		it('is not paid with Bitcoin while its record is being made, by a whole HTLC or a part, over the asset channel or an ordinary one beside it', async () => {
			for (const [over, inParts] of [
				['asset', false],
				['asset', true],
				['ordinary', false],
				['ordinary', true]
			] as const) {
				const made = ready();
				const ordinary = fakeOrdinaryChannel(2, PEER, Buffer.alloc(8, 0x22));
				made.node.channels.push(ordinary);
				const { hash } = await halfMade(made);
				// The engine has an invoice plain Bitcoin could pay at its face,
				// and the record is still being made when the HTLC comes.
				const face = made.node.invoices.get(hash)!.amountMsat;
				const part = face / 2n;
				const named = `${over}${inParts ? ', a part' : ''}`;
				expect(
					() =>
						made.node.receiveHtlc(over === 'asset' ? made.channel : ordinary, {
							paymentHash: Buffer.from(hash, 'hex'),
							wireAmountMsat: inParts ? part : face,
							...(inParts ? { declaredMsat: part, totalMsat: face } : {})
						}),
					named
				).to.throw('never with Bitcoin');
				expect(made.service.invoices(), named).to.have.length(1);
				expect(made.node.invoices.get(hash)!.settledAt, named).to.equal(
					undefined
				);
			}
		});

		it('is paid with its asset all the same, and gets its record on the next look without an HTLC', async () => {
			const paid = ready();
			const first = await halfMade(paid);
			const { htlcId, value } = paid.node.receiveHtlc(paid.channel, {
				paymentHash: Buffer.from(first.hash, 'hex'),
				wireAmountMsat: 354_000n,
				customRecords: lightning.htlcToCustomRecords({
					balances: [{ assetId: FUNDED_ASSET, amount: 250n }],
					rfqId: first.quote.quoteId
				})
			});
			expect(value).to.equal(250_000n);
			paid.node.settleReceived(paid.channel, htlcId);
			await settle();
			expect(paid.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
			const looked = ready();
			await halfMade(looked);
			await looked.service.resume();
			expect(looked.service.invoices()).to.have.length(1);
		});

		it('refuses an invoice the peer has no Bitcoin left to pay through or is away for, each by its code, and makes it with the same quote after', async () => {
			const made = ready();
			const state = made.channel.state as unknown as {
				remoteBalanceMsat: bigint;
				localConfig: { channelReserveSatoshis: bigint };
				remoteConfig: { dustLimitSatoshis: bigint };
			};
			const asked = state.localConfig.channelReserveSatoshis,
				dust = state.remoteConfig.dustLimitSatoshis;
			const kept = (asked > dust ? asked : dust) * 1000n;
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			// The peer holds the units, and one millisatoshi less Bitcoin
			// above its reserve than a payment carries.
			state.remoteBalanceMsat = kept + 354_999n;
			expect(made.service.channels()[0]).to.include({
				carrierSatoshis: 355n,
				peerSpendableSatoshis: 354n,
				receivablePayments: 0
			});
			let refused:
				{ code?: string; details?: Record<string, unknown> } | undefined;
			await made.service
				.createInvoice({ quoteId: quote.quoteId })
				.catch((error: typeof refused) => {
					refused = error;
				});
			expect(refused?.code).to.equal('ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED');
			expect(refused?.details).to.deep.equal({
				channelId: made.channel.info.channelId.toString('hex'),
				carrierSatoshis: 355n,
				spendableSatoshis: 354n,
				missingSatoshis: 1n
			});
			expect(made.node.invoices.size).to.equal(0);
			// Exactly a carrier above the reserve: one payment can come.
			state.remoteBalanceMsat = kept + 355_000n;
			expect(made.service.channels()[0]).to.include({ receivablePayments: 1 });
			// The peer is away: said as that, and nothing is made.
			const peers = made.node.peers;
			made.node.peers = [];
			expect(
				await rejection(made.service.createInvoice({ quoteId: quote.quoteId }))
			).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
			expect(made.node.invoices.size).to.equal(0);
			made.node.peers = peers;
			const invoice = await made.service.createInvoice({
				quoteId: quote.quoteId
			});
			expect(invoice.assetAmount).to.equal(250n);
		});

		it('leaves other hashes alone while one is being made, and drops the row when the engine made nothing', async () => {
			const made = ready();
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			const create = made.node.createInvoice;
			made.node.createInvoice = (): never => {
				throw new Error('the engine is going away');
			};
			expect(
				await rejection(made.service.createInvoice({ quoteId: quote.quoteId }))
			).to.contain('going away');
			made.node.createInvoice = create;
			const rows = (): string[] =>
				[...made.backend.rows.keys()].filter((key) =>
					key.startsWith(ROWS + 'invoice-making/')
				);
			expect(rows()).to.have.length(1);
			// A hash the engine has no invoice for is none of this wallet's.
			expect(
				made.node.hooks!.valueIncomingHtlc!({
					state: {} as never,
					peerPubkey: PEER,
					channelId: Buffer.alloc(32, 1),
					htlcId: 0n,
					paymentHash: Buffer.alloc(32, 0x77),
					wireAmountMsat: 1_000n,
					customRecords: new Map(),
					hopPayload: {},
					isFinalHop: true,
					acceptedHtlcs: []
				} as never)
			).to.equal(undefined);
			await made.service.resume();
			expect(rows()).to.deep.equal([]);
			expect(made.service.invoices()).to.deep.equal([]);
		});
	});

	describe('the invoice', () => {
		const invoiced = async (
			made: Made,
			amount = 250n
		): Promise<{
			quote: entry.AssetInvoiceQuoteView;
			invoice: entry.AssetInvoiceView;
		}> => {
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount
			});
			return {
				quote,
				invoice: await made.service.createInvoice({ quoteId: quote.quoteId })
			};
		};

		it('is an invoice of the engine for the quoted value, on record here, and a quote makes one', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const key = invoice.paymentHash.toString('hex');
			expect(made.node.invoices.get(key)).to.include({ amountMsat: 250_000n });
			expect(invoice.bolt11).to.equal(made.node.invoices.get(key)!.bolt11);
			expect(made.service.invoices()).to.have.length(1);
			expect(made.service.invoices()[0]).to.include({
				assetAmount: 250n,
				receivedAssetAmount: 0n,
				milliSatoshi: 250_000n,
				status: 'open',
				bolt11: invoice.bolt11
			});
			expect(
				await rejection(made.service.createInvoice({ quoteId: quote.quoteId }))
			).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			expect(made.node.invoices.size).to.equal(1);
		});

		/** The one hop of the invoice's hint: the peer and the quote's short channel id. */
		const hintOf = (
			invoice: entry.AssetInvoiceView
		): {
			pubkey: string;
			scid: string;
			feeBaseMsat: number;
			feeProportionalMillionths: number;
			cltvExpiryDelta: number;
		} => {
			const hints = native.invoice.decode(invoice.bolt11).routingHints ?? [];
			expect(hints).to.have.length(1);
			expect(hints[0]).to.have.length(1);
			const hop = hints[0][0];
			return {
				pubkey: hop.pubkey.toString('hex'),
				scid: hop.shortChannelId.toString('hex'),
				feeBaseMsat: hop.feeBaseMsat,
				feeProportionalMillionths: hop.feeProportionalMillionths,
				cltvExpiryDelta: hop.cltvExpiryDelta
			};
		};

		it("names the peer's own terms for the channel in its hint, as the peer's channel_update gives them", async () => {
			const made = ready();
			// The terms of a peer whose operator changed lnd's defaults: each
			// is other than what the hint names without the peer's terms.
			(
				made.channel.state as { remoteForwardingPolicy?: unknown }
			).remoteForwardingPolicy = {
				feeBaseMsat: 2500,
				feeProportionalMillionths: 300,
				cltvExpiryDelta: 100,
				htlcMinimumMsat: 1000n,
				htlcMaximumMsat: null,
				timestamp: 1_795_104_451
			};
			const { quote, invoice } = await invoiced(made);
			const scid = Buffer.alloc(8);
			scid.writeBigUInt64BE(rfq.quoteIdToScid(quote.quoteId));
			expect(hintOf(invoice)).to.deep.equal({
				pubkey: PEER,
				scid: scid.toString('hex'),
				feeBaseMsat: 2500,
				feeProportionalMillionths: 300,
				cltvExpiryDelta: 100
			});
		});

		it("names a peer's terms of no fee as they are, as a primary of this engine sends them, and not lnd's defaults", async () => {
			const made = ready();
			(
				made.channel.state as { remoteForwardingPolicy?: unknown }
			).remoteForwardingPolicy = {
				feeBaseMsat: 0,
				feeProportionalMillionths: 0,
				cltvExpiryDelta: 40,
				htlcMinimumMsat: 1000n,
				htlcMaximumMsat: null,
				timestamp: 1_795_104_451
			};
			const { invoice } = await invoiced(made);
			expect(hintOf(invoice)).to.include({
				pubkey: PEER,
				feeBaseMsat: 0,
				feeProportionalMillionths: 0,
				cltvExpiryDelta: 40
			});
		});

		it("names lnd's default terms in its hint while the wallet holds none of the peer's for the channel, as Lightning Labs peers keep them", async () => {
			const made = ready();
			const lnd = {
				feeBaseMsat: 1000,
				feeProportionalMillionths: 1,
				cltvExpiryDelta: 80
			};
			// The peer has sent no terms for the channel.
			expect(made.channel.state).to.not.have.property('remoteForwardingPolicy');
			expect(hintOf((await invoiced(made)).invoice)).to.include({
				pubkey: PEER,
				...lnd
			});
			// None, as the engine writes it, and terms with no delta, which do
			// not read.
			for (const held of [
				null,
				{ feeBaseMsat: 0, feeProportionalMillionths: 0, timestamp: 1 }
			]) {
				(
					made.channel.state as { remoteForwardingPolicy?: unknown }
				).remoteForwardingPolicy = held;
				expect(hintOf((await invoiced(made)).invoice)).to.include(lnd);
			}
		});

		it("names a delta of at least 40 in its hint whatever the peer's terms say, since a node of this engine forwards with no less", async () => {
			const made = ready();
			(
				made.channel.state as { remoteForwardingPolicy?: unknown }
			).remoteForwardingPolicy = {
				feeBaseMsat: 1000,
				feeProportionalMillionths: 1,
				cltvExpiryDelta: 18,
				htlcMinimumMsat: 1000n,
				htlcMaximumMsat: null,
				timestamp: 1_795_104_451
			};
			const { invoice } = await invoiced(made);
			expect(hintOf(invoice)).to.include({
				feeBaseMsat: 1000,
				feeProportionalMillionths: 1,
				cltvExpiryDelta: 40
			});
		});

		it("carries only its quote's hint on a wallet that also holds an ordinary channel, offers basic_mpp as the engine's rule allows, and is paid through that hint", async () => {
			const made = ready();
			const scid = Buffer.alloc(8, 0x22);
			const ordinary = fakeOrdinaryChannel(2, PEER, scid);
			made.node.channels.push(ordinary);
			// An ordinary invoice of the node has the channel's hint, and
			// offers basic_mpp.
			const create = made.node.createInvoice as (
				params: Record<string, unknown>
			) => { bolt11: string };
			const plain = native.invoice.decode(
				create({ amountMsat: 1_000n, description: 'Bitcoin' }).bolt11
			);
			expect(hopsOf(plain.routingHints)).to.deep.equal([
				[`${PEER}/${scid.toString('hex')}`]
			]);
			expect(plain.featureBits?.hasFeature(Feature.BASIC_MPP)).to.equal(true);
			// The asset invoice has the quote's hint alone. It offers
			// basic_mpp: the node collects its parts, the peer's channel holds
			// two HTLCs at once, and a unit is worth less than a carrier.
			const { quote, invoice } = await invoiced(made);
			const decoded = native.invoice.decode(invoice.bolt11);
			expect(hopsOf(decoded.routingHints)).to.deep.equal([
				[`${PEER}/${aliasOf(quote.quoteId)}`]
			]);
			const features = decoded.featureBits!;
			expect(features.hasFeature(Feature.BASIC_MPP)).to.equal(true);
			expect(features.isCompulsory(Feature.TLV_ONION)).to.equal(true);
			expect(features.isCompulsory(Feature.PAYMENT_SECRET)).to.equal(true);
			// The ordinary channel is none of the wallet's asset channels.
			expect(
				made.service.channels().map((channel) => channel.channelId)
			).to.deep.equal([made.channel.info.channelId]);
			// Bitcoin over the ordinary channel does not settle the invoice;
			// the asset HTLC over the quote's channel does.
			expect(() =>
				made.node.receiveHtlc(ordinary, {
					paymentHash: invoice.paymentHash,
					wireAmountMsat: invoice.milliSatoshi
				})
			).to.throw('never with Bitcoin');
			const { htlcId } = made.pays(invoice, quote.quoteId, 250n);
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
		});

		describe('an ordinary invoice of the node that the peer pays with Bitcoin over the asset channel', () => {
			const { COMPLETED, PENDING } = native.node.PaymentStatus;
			const { OUTGOING } = native.node.PaymentDirection;
			/** The asset channel and an ordinary channel beside it, with the one peer. */
			const beside = (): Made & { ordinary: FakeChannel } => {
				const made = ready();
				const ordinary = fakeOrdinaryChannel(2, PEER, Buffer.alloc(8, 0x22));
				made.node.channels.push(ordinary);
				return Object.assign(made, { ordinary });
			};
			/** An ordinary invoice the engine makes for the node, as a host asks for one: its payment hash. */
			const ordinaryInvoice = (
				made: Started,
				amountMsat: bigint,
				hold = false
			): Buffer =>
				(
					made.node.createInvoice as (params: Record<string, unknown>) => {
						paymentHash: Buffer;
					}
				)({ amountMsat, description: 'Bitcoin', ...(hold ? { hold } : {}) })
					.paymentHash;
			/** What the wallet answers the engine about each HTLC, in the order asked. */
			const answers = (made: Started): (bigint | undefined)[] => {
				const hooks = made.node.hooks!;
				const ask = hooks.valueIncomingHtlc!;
				const said: (bigint | undefined)[] = [];
				hooks.valueIncomingHtlc = (context): bigint | undefined => {
					const value = ask(context);
					said.push(value);
					return value;
				};
				return said;
			};
			/** The outcomes of HTLCs the wallet's payments report, as they report them. */
			const outcomes = (made: Started): unknown[] => {
				const options = (
					innards(made.service).payments as {
						options: { onHtlc?: (outcome: unknown) => void };
					}
				).options;
				const told: unknown[] = [];
				const onHtlc = options.onHtlc;
				options.onHtlc = (outcome): void => {
					told.push(outcome);
					onHtlc?.(outcome);
				};
				return told;
			};
			/** The two sides of a channel, in bitcoin and in units. */
			const sides = (
				channel: FakeChannel
			): {
				localBalanceMsat: bigint;
				remoteBalanceMsat: bigint;
				localAssetBalance: bigint;
				remoteAssetBalance: bigint;
			} => {
				const {
					localBalanceMsat,
					remoteBalanceMsat,
					localAssetBalance,
					remoteAssetBalance
				} = channel.info;
				return {
					localBalanceMsat,
					remoteBalanceMsat,
					localAssetBalance,
					remoteAssetBalance
				};
			};
			const statusOf = (made: Started, hash: Buffer): unknown =>
				(made.node.getPayment(hash) as { status?: unknown } | undefined)
					?.status;
			/** The peer of a second asset channel: the negation of the generator point. */
			const OTHER_PEER = '03' + KEY.subarray(1).toString('hex');

			it('takes a plain HTLC for it at its wire amount, and its settle moves that bitcoin to the wallet side of the asset channel and no units', async () => {
				const made = beside();
				const told = outcomes(made);
				const hash = ordinaryInvoice(made, 2_000_000n);
				const before = sides(made.channel);
				const { htlcId, value } = made.node.receiveHtlc(made.channel, {
					paymentHash: hash,
					wireAmountMsat: 2_000_000n
				});
				expect(value).to.equal(2_000_000n);
				made.node.settleReceived(made.channel, htlcId);
				await settle();
				expect(sides(made.channel)).to.deep.equal({
					...before,
					localBalanceMsat: before.localBalanceMsat + 2_000_000n,
					remoteBalanceMsat: before.remoteBalanceMsat - 2_000_000n
				});
				expect(statusOf(made, hash)).to.equal(COMPLETED);
				// None of the wallet's asset business: no outcome, no invoice of its own.
				expect(told).to.deep.equal([]);
				expect(invoiceEvents(made)).to.deep.equal([]);
				expect(made.service.invoices()).to.deep.equal([]);
				expect(made.errors).to.deep.equal([]);
			});

			it('answers its wire amount for a plain HTLC that carries less than its onion declares or the invoice asks, and the engine refuses it with nothing moved', () => {
				const made = beside();
				const said = answers(made);
				const hash = ordinaryInvoice(made, 2_000_000n);
				const before = sides(made.channel);
				// The onion declares what the HTLC carries, short of the face.
				expect(() =>
					made.node.receiveHtlc(made.channel, {
						paymentHash: hash,
						wireAmountMsat: 1_500_000n,
						declaredMsat: 1_500_000n
					})
				).to.throw('incorrect_or_unknown_payment_details');
				// The onion declares the face, and the HTLC carries less.
				expect(() =>
					made.node.receiveHtlc(made.channel, {
						paymentHash: hash,
						wireAmountMsat: 1_500_000n
					})
				).to.throw('final_incorrect_htlc_amount');
				// A part of a declared total below the face.
				expect(() =>
					made.node.receiveHtlc(made.channel, {
						paymentHash: hash,
						wireAmountMsat: 500_000n,
						declaredMsat: 500_000n,
						totalMsat: 1_000_000n
					})
				).to.throw('incorrect_or_unknown_payment_details');
				expect(said).to.deep.equal([1_500_000n, 1_500_000n, 500_000n]);
				expect(sides(made.channel)).to.deep.equal(before);
				expect(statusOf(made, hash)).to.equal(undefined);
			});

			it('refuses a plain HTLC for an ordinary hold invoice over the asset channel, where it would stay while held, and leaves one over the ordinary channel beside it to the engine', async () => {
				const made = beside();
				const told = outcomes(made);
				const kept = ordinaryInvoice(made, 2_000_000n, true);
				const before = sides(made.channel);
				expect(() =>
					made.node.receiveHtlc(made.channel, {
						paymentHash: kept,
						wireAmountMsat: 2_000_000n
					})
				).to.throw('hold invoice');
				expect(sides(made.channel)).to.deep.equal(before);
				expect(statusOf(made, kept)).to.equal(undefined);
				// Over the ordinary channel it is none of the wallet's business:
				// the engine holds it as it would with no provider.
				const context = made.node.incomingContext(made.ordinary, {
					paymentHash: kept,
					wireAmountMsat: 2_000_000n,
					htlcId: 0n
				});
				expect(context.invoice).to.include({ hold: true });
				expect(made.node.hooks!.valueIncomingHtlc!(context as never)).to.equal(
					undefined
				);
				await settle();
				expect(told).to.deep.equal([]);
				expect(invoiceEvents(made)).to.deep.equal([]);
			});

			it('values each part of a payment in two parts as its channel says, the asset channel part at its wire amount and the ordinary one as none of its business, and the set settles', async () => {
				const made = beside();
				const said = answers(made);
				const hash = ordinaryInvoice(made, 2_000_000n);
				const asset = sides(made.channel);
				const ordinary = sides(made.ordinary);
				const over = made.node.receiveHtlc(made.channel, {
					paymentHash: hash,
					wireAmountMsat: 1_200_000n,
					declaredMsat: 1_200_000n,
					totalMsat: 2_000_000n
				});
				expect(over.value).to.equal(1_200_000n);
				// The set waits for the rest of the total.
				expect(statusOf(made, hash)).to.equal(undefined);
				const other = made.node.receiveHtlc(made.ordinary, {
					paymentHash: hash,
					wireAmountMsat: 800_000n,
					declaredMsat: 800_000n,
					totalMsat: 2_000_000n
				});
				expect(other.value).to.equal(undefined);
				expect(said).to.deep.equal([1_200_000n, undefined]);
				// Settled whole: each part's bitcoin on the wallet side of its channel.
				expect(statusOf(made, hash)).to.equal(COMPLETED);
				expect(sides(made.channel)).to.deep.equal({
					...asset,
					localBalanceMsat: asset.localBalanceMsat + 1_200_000n,
					remoteBalanceMsat: asset.remoteBalanceMsat - 1_200_000n
				});
				expect(sides(made.ordinary)).to.deep.equal({
					...ordinary,
					localBalanceMsat: ordinary.localBalanceMsat + 800_000n,
					remoteBalanceMsat: ordinary.remoteBalanceMsat - 800_000n
				});
			});

			it('collects two plain parts that both come over the asset channel, and settles them whole', async () => {
				const made = beside();
				const told = outcomes(made);
				const said = answers(made);
				const hash = ordinaryInvoice(made, 2_000_000n);
				const before = sides(made.channel);
				for (const part of [1_200_000n, 800_000n])
					expect(
						made.node.receiveHtlc(made.channel, {
							paymentHash: hash,
							wireAmountMsat: part,
							declaredMsat: part,
							totalMsat: 2_000_000n
						}).value
					).to.equal(part);
				await settle();
				expect(said).to.deep.equal([1_200_000n, 800_000n]);
				expect(statusOf(made, hash)).to.equal(COMPLETED);
				expect(sides(made.channel)).to.deep.equal({
					...before,
					localBalanceMsat: before.localBalanceMsat + 2_000_000n,
					remoteBalanceMsat: before.remoteBalanceMsat - 2_000_000n
				});
				expect(told).to.deep.equal([]);
			});

			it('takes a plain part over an asset channel of another peer at its wire amount, in one set with a part over the first', async () => {
				const made = beside();
				const other = fakeChannel(3, OTHER_PEER, 'NORMAL', 50n);
				made.node.channels.push(other);
				const said = answers(made);
				const hash = ordinaryInvoice(made, 2_000_000n);
				const before = [sides(made.channel), sides(other)];
				for (const channel of [made.channel, other])
					made.node.receiveHtlc(channel, {
						paymentHash: hash,
						wireAmountMsat: 1_000_000n,
						declaredMsat: 1_000_000n,
						totalMsat: 2_000_000n
					});
				await settle();
				expect(said).to.deep.equal([1_000_000n, 1_000_000n]);
				expect(statusOf(made, hash)).to.equal(COMPLETED);
				expect([sides(made.channel), sides(other)]).to.deep.equal(
					before.map((side) => ({
						...side,
						localBalanceMsat: side.localBalanceMsat + 1_000_000n,
						remoteBalanceMsat: side.remoteBalanceMsat - 1_000_000n
					}))
				);
			});

			it('refuses a part with units for it while a plain set of it is collected, and the plain set still completes', async () => {
				const made = beside();
				const hash = ordinaryInvoice(made, 2_000_000n);
				const plainPart = {
					paymentHash: hash,
					wireAmountMsat: 1_000_000n,
					declaredMsat: 1_000_000n,
					totalMsat: 2_000_000n
				};
				made.node.receiveHtlc(made.channel, plainPart);
				expect(() =>
					made.node.receiveHtlc(made.channel, {
						...plainPart,
						wireAmountMsat: 354_000n,
						customRecords: lightning.htlcToCustomRecords({
							balances: [{ assetId: FUNDED_ASSET, amount: 100n }],
							rfqId: Buffer.alloc(32, 3)
						})
					})
				).to.throw('cannot settle a Bitcoin invoice');
				expect(statusOf(made, hash)).to.equal(undefined);
				made.node.receiveHtlc(made.ordinary, plainPart);
				await settle();
				expect(statusOf(made, hash)).to.equal(COMPLETED);
			});

			it('refuses a plain HTLC over the asset channel of a hash the node is paying before the wallet is asked', () => {
				const made = beside();
				const said = answers(made);
				// The node pays the hash of an invoice of its own: it holds an
				// outgoing payment record of one, and offered an HTLC of the other.
				const recorded = ordinaryInvoice(made, 2_000_000n);
				made.node.payments.set(recorded.toString('hex'), {
					paymentHash: recorded,
					direction: OUTGOING,
					status: PENDING
				});
				const offered = ordinaryInvoice(made, 2_000_000n);
				(made.ordinary.state.htlcs as Map<string, unknown>).set('offered-0', {
					id: 0n,
					direction: native.channel.HtlcDirection.OFFERED,
					state: native.channel.HtlcState.COMMITTED,
					paymentHash: offered,
					amountMsat: 2_000_000n,
					customRecords: new Map()
				});
				for (const paymentHash of [recorded, offered])
					expect(() =>
						made.node.receiveHtlc(made.channel, {
							paymentHash,
							wireAmountMsat: 2_000_000n
						})
					).to.throw('a payment hash this node is paying');
				expect(said).to.deep.equal([]);
			});

			it('still refuses a plain HTLC for an asset invoice, over the asset channel or the ordinary one: it is paid with its asset', async () => {
				const made = beside();
				const { invoice } = await invoiced(made);
				for (const channel of [made.channel, made.ordinary])
					expect(() =>
						made.node.receiveHtlc(channel, {
							paymentHash: invoice.paymentHash,
							wireAmountMsat: invoice.milliSatoshi
						})
					).to.throw('never with Bitcoin');
				expect(made.service.invoices()[0]).to.include({
					status: 'open',
					receivedAssetAmount: 0n
				});
			});

			it('takes a plain HTLC for it over the asset channel while the row of an asset invoice the engine failed to make stands, and leaves the row', async () => {
				const made = beside();
				const quote = await made.service.quoteInvoice({
					asset: { assetId: FUNDED_ASSET },
					amount: 250n
				});
				const create = made.node.createInvoice;
				made.node.createInvoice = (): never => {
					throw new Error('the engine is going away');
				};
				expect(
					await rejection(
						made.service.createInvoice({ quoteId: quote.quoteId })
					)
				).to.contain('going away');
				made.node.createInvoice = create;
				const rows = (): string[] =>
					[...made.backend.rows.keys()].filter((key) =>
						key.startsWith(ROWS + 'invoice-making/')
					);
				expect(rows()).to.have.length(1);
				const hash = ordinaryInvoice(made, 2_000_000n);
				expect(
					made.node.receiveHtlc(made.channel, {
						paymentHash: hash,
						wireAmountMsat: 2_000_000n
					}).value
				).to.equal(2_000_000n);
				expect(rows()).to.have.length(1);
				expect(made.service.invoices()).to.deep.equal([]);
			});

			it('answers the same plain HTLC the same when it is asked again, and after a restart', async () => {
				const made = beside();
				const hash = ordinaryInvoice(made, 2_000_000n);
				const asked = { paymentHash: hash, wireAmountMsat: 2_000_000n };
				const context = made.node.incomingContext(made.channel, {
					...asked,
					htlcId: 0n
				});
				const value = made.node.hooks!.valueIncomingHtlc!;
				expect(value(context as never)).to.equal(2_000_000n);
				expect(value(context as never)).to.equal(2_000_000n);
				// A new process over what this one left: its rows, and the
				// engine's invoices and channels.
				const again = startedService();
				for (const [key, row] of made.backend.rows)
					again.backend.rows.set(key, row);
				for (const [key, kept] of made.node.invoices)
					again.node.invoices.set(key, kept);
				again.node.channels.push(made.channel, made.ordinary);
				await again.service.resume();
				expect(
					again.node.hooks!.valueIncomingHtlc!(
						again.node.incomingContext(made.channel, {
							...asked,
							htlcId: 0n
						}) as never
					)
				).to.equal(2_000_000n);
				expect(again.node.receiveHtlc(made.channel, asked).value).to.equal(
					2_000_000n
				);
			});

			it('leaves a plain HTLC over the asset channel for a hash the node has no invoice of to the engine, which refuses it', () => {
				const made = beside();
				const said = answers(made);
				expect(() =>
					made.node.receiveHtlc(made.channel, {
						paymentHash: Buffer.alloc(32, 0x5e),
						wireAmountMsat: 2_000_000n
					})
				).to.throw('not one the host knows');
				expect(said).to.deep.equal([undefined]);
			});
		});

		it('is asked of the engine as an asset invoice, with the hint of its quote and no other option', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			expect(made.node.invoiceCalls).to.have.length(1);
			const [asked] = made.node.invoiceCalls;
			expect(Object.keys(asked).sort()).to.deep.equal([
				'amountMsat',
				'assetInvoice',
				'description',
				'expiry',
				'extraRoutingHints',
				'minFinalCltvExpiry'
			]);
			// The field alone, with no inParts in it.
			expect(asked.assetInvoice).to.deep.equal({});
			expect(asked.amountMsat).to.equal(invoice.milliSatoshi);
			expect(
				hopsOf(asked.extraRoutingHints as native.invoice.IRoutingHintHop[][])
			).to.deep.equal([[`${PEER}/${aliasOf(quote.quoteId)}`]]);
		});

		it('reads paid with the units the HTLC brought, beside the amount invoiced', async () => {
			const made = ready(ROUNDING);
			const { quote, invoice } = await invoiced(made);
			// A payer who reads the face sends 249 units: one under, by rounding.
			const { htlcId, value } = made.pays(invoice, quote.quoteId, 249n);
			expect(value).to.equal(invoice.milliSatoshi);
			expect(made.service.invoices()[0]).to.include({
				status: 'open',
				receivedAssetAmount: 0n
			});
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				assetAmount: 250n,
				receivedAssetAmount: 249n
			});
			expect(invoiceEvents(made)).to.have.length(1);
			expect(invoiceEvents(made)[0]).to.include({
				status: 'paid',
				assetAmount: 250n,
				receivedAssetAmount: 249n
			});
		});

		it('counts an HTLC once, however often the engine says it settled', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const { htlcId } = made.pays(invoice, quote.quoteId, 250n);
			made.node.settleReceived(made.channel, htlcId);
			// Delivered again, as after a crash before the hook returned.
			made.node.hooks!.onHtlcResolved!({
				htlcId,
				direction: 1,
				paymentHash: invoice.paymentHash,
				auxiliaryAmount: 250n,
				outcome: 'fulfilled',
				state: made.channel.state as never,
				peerPubkey: PEER,
				channelId: made.channel.info.channelId
			} as never);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
		});

		it('still reads paid, with what was received, once the engine has forgotten the payment', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const { htlcId } = made.pays(invoice, quote.quoteId, 250n);
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			made.clock.now += 86_401n;
			expect(made.node.getPayment(invoice.paymentHash)).to.equal(undefined);
			const listed = made.service
				.invoices()
				.find((kept) => kept.paymentHash.equals(invoice.paymentHash));
			expect(listed).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
		});

		it('keeps the hash of a paid invoice for good once its record is pruned, with how it ended', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const { htlcId } = made.pays(invoice, quote.quoteId, 250n);
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			// Past the invoice's hour and the day its end stays readable.
			made.clock.now += 3_600n + 86_400n + 1n;
			await made.service.resume();
			expect(made.service.invoices()).to.deep.equal([]);
			expect(
				JSON.parse(
					made.backend.rows.get(
						ROWS + 'invoice-gone/' + invoice.paymentHash.toString('hex')
					)!
				)
			).to.include({ status: 'paid', received: '250' });
			expect(
				made.backend.rows.has(
					ROWS + 'received/' + invoice.paymentHash.toString('hex')
				)
			).to.equal(false);
		});

		it('lets nothing settle an invoice whose record went with its time, though the engine still has it', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			made.clock.now += 3_600n + 86_400n + 1n;
			await made.service.resume();
			expect(made.service.invoices()).to.deep.equal([]);
			// The engine keeps the invoice, and would settle it for its face.
			expect(
				made.node.invoices.has(invoice.paymentHash.toString('hex'))
			).to.equal(true);
			expect(() =>
				made.node.receiveHtlc(made.channel, {
					paymentHash: invoice.paymentHash,
					wireAmountMsat: invoice.milliSatoshi
				})
			).to.throw('past its time');
			expect(() => made.pays(invoice, quote.quoteId, 250n)).to.throw(
				'past its time'
			);
			expect(
				made.node.invoices.get(invoice.paymentHash.toString('hex'))!.settledAt
			).to.equal(undefined);
		});

		it('is found by its payment hash, and says how it ended also once its record has gone', async () => {
			for (const [status, units] of [
				['paid', 250n],
				['expired', 0n],
				['lost', 0n]
			] as const) {
				const made = ready();
				const { quote, invoice } = await invoiced(made);
				const { paymentHash } = invoice;
				const stands = (): unknown => made.service.invoice(paymentHash);
				expect(stands()).to.deep.equal({
					paymentHash,
					status: 'open',
					receivedAssetAmount: 0n
				});
				if (status !== 'expired') {
					const { htlcId } = made.pays(invoice, quote.quoteId, 250n);
					made.node.settleReceived(made.channel, htlcId);
					await settle();
					expect(stands()).to.include({
						status: 'paid',
						receivedAssetAmount: 250n
					});
					if (status === 'lost') {
						made.node.loseReceived(made.channel, htlcId);
						await settle();
					}
				}
				const ended = { paymentHash, status, receivedAssetAmount: units };
				made.clock.now += 3_600n;
				expect(stands()).to.deep.equal(ended);
				made.clock.now += 86_400n + 1n;
				await made.service.resume();
				expect(made.service.invoices()).to.deep.equal([]);
				expect(stands()).to.deep.equal({ ...ended, dropped: true });
			}
			expect(ready().service.invoice(Buffer.alloc(32, 0x5e))).to.equal(
				undefined
			);
		});

		it('takes no second HTLC under the quote of an invoice that was paid', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const { htlcId } = made.pays(invoice, quote.quoteId, 250n);
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			expect(() => made.pays(invoice, quote.quoteId, 250n)).to.throw(
				'quote is spent'
			);
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
		});

		it('takes no HTLC under the quote of an invoice the engine has as cancelled', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			made.node.invoices.get(invoice.paymentHash.toString('hex'))!.cancelledAt =
				Number(made.clock.now);
			// The wallet looks at its invoices before it asks for a quote.
			await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 10n
			});
			expect(() => made.pays(invoice, quote.quoteId, 250n)).to.throw(
				'quote is spent'
			);
			expect(made.service.invoices()[0].receivedAssetAmount).to.equal(0n);
		});

		it('refuses fewer units than the invoice asks for, and Bitcoin at any amount', async () => {
			const made = ready(ROUNDING);
			const { quote, invoice } = await invoiced(made);
			expect(() => made.pays(invoice, quote.quoteId, 248n)).to.throw(
				'less of the asset'
			);
			expect(() =>
				made.node.receiveHtlc(made.channel, {
					paymentHash: invoice.paymentHash,
					wireAmountMsat: invoice.milliSatoshi
				})
			).to.throw('never with Bitcoin');
			expect(made.service.invoices()[0]).to.include({
				status: 'open',
				receivedAssetAmount: 0n
			});
		});
	});

	describe('an asset invoice the engine refuses', () => {
		type Refusal = {
			code?: string;
			message?: string;
			cause?: unknown;
			details?: Record<string, unknown>;
		};
		/**
		 * The wallet asks for an invoice under a quote of the peer, and the
		 * engine throws `error` in place of making it. Returns what the
		 * wallet rejected with, and the quote.
		 */
		const refusedWith = async (
			made: Made,
			error: unknown
		): Promise<{ said: Refusal; quoteId: Buffer }> => {
			const { quoteId } = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			const create = made.node.createInvoice;
			made.node.createInvoice = (): never => {
				throw error;
			};
			let said: Refusal = {};
			try {
				await made.service.createInvoice({ quoteId });
			} catch (thrown) {
				said = thrown as Refusal;
			} finally {
				made.node.createInvoice = create;
			}
			return { said, quoteId };
		};

		for (const [engine, option, code] of [
			[
				'ASSET_INVOICE_UNSUPPORTED',
				'assetInvoice',
				'ERR_BEIGNET_LN_UNSUPPORTED'
			],
			['ASSET_INVOICE_INVALID', 'extraRoutingHints', 'ERR_BEIGNET_LN_PAYMENT'],
			// A code this adapter does not know is still the engine's refusal.
			['ASSET_INVOICE_DECLINED', 'assetInvoice', 'ERR_BEIGNET_LN_PAYMENT']
		] as const)
			it(`is ${code} for the engine's ${engine}, with the engine's error and the option it names, and the quote makes the invoice after`, async () => {
				const made = ready();
				const error = auxiliaryInvoiceError(engine, option, 'Not made');
				const { said, quoteId } = await refusedWith(made, error);
				expect(said.code).to.equal(code);
				expect(said.cause).to.equal(error);
				expect(said.details).to.deep.equal({ option });
				expect(said.message).to.include(`Not made (${option})`);
				expect(made.node.invoices.size).to.equal(0);
				expect(made.service.invoices()).to.deep.equal([]);
				const invoice = await made.service.createInvoice({ quoteId });
				expect(invoice.assetAmount).to.equal(250n);
				expect(made.service.invoices()).to.have.length(1);
			});

		it('passes on as it is an error of the engine that is no AuxiliaryInvoiceError, whatever its code', async () => {
			const made = ready();
			const error = Object.assign(new Error('the engine is going away'), {
				code: 'ASSET_INVOICE_INVALID',
				option: 'extraRoutingHints'
			});
			const { said } = await refusedWith(made, error);
			expect(said).to.equal(error);
		});
	});
});
