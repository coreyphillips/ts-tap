import { expect } from 'chai';
import { lightning, rfq } from '../../src';
const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const assetId = Buffer.alloc(32, 2),
	id = Buffer.alloc(32, 3),
	hash = Buffer.alloc(32, 4);
const accepted = (rate = 100_000_000_000n): rfq.AcceptedQuote => {
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: { assetId },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 100n
	};
	return new rfq.QuoteSession(peer, request, 100n).receive(
		peer,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id,
			expiry: 200n,
			signature: Buffer.alloc(64),
			inAssetRate: { coefficient: rate, scale: 0 },
			outAssetRate: rfq.BTC_RATE
		}),
		100n
	) as rfq.AcceptedQuote;
};
describe('native asset invoice settlement policy', () => {
	const setup = (rate = 100_000_000_000n, minimumParts?: number) => {
		const store = new lightning.MemoryLightningStore(),
			quotes = new lightning.QuoteBook(store, { now: () => 100n }),
			invoices = new lightning.AssetInvoiceBook(store);
		const quote = accepted(rate);
		quotes.put(quote, 'peer');
		const value = rfq.unitsToMilliSatoshi(
			{ coefficient: 10n, scale: 0 },
			quote.assetRate
		);
		invoices.put({
			paymentHash: hash,
			asset: { assetId },
			amount: 10n,
			milliSatoshi: value,
			expiresAt: 200n,
			minimumParts,
			quotes: [{ peer, id, rate: quote.assetRate }]
		});
		const context: lightning.IncomingAssetValue = {
			peer,
			paymentHash: hash,
			circuit: 'channel:RECEIVED:0',
			customRecords: lightning.htlcToCustomRecords({
				balances: [{ assetId, amount: 10n }],
				rfqId: id
			}),
			declaredMilliSatoshi: value,
			wireMilliSatoshi: 354_000n,
			finalHop: true,
			now: 100n,
			group: () => undefined
		};
		return { quotes, invoices, context };
	};
	it('requires assets for an asset invoice and refuses assets for an ordinary invoice', () => {
		const { quotes, invoices, context } = setup();
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, customRecords: new Map() },
				quotes,
				invoices
			)
		).to.throw('requires an asset');
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, paymentHash: Buffer.alloc(32, 9) },
				quotes,
				invoices
			)
		).to.throw('Bitcoin invoice');
		expect(
			lightning.valueIncomingAssetPayment(
				{
					...context,
					customRecords: new Map(),
					paymentHash: Buffer.alloc(32, 9)
				},
				quotes,
				invoices
			)
		).to.equal(354_000n);
	});
	it('prices the asset value independently from the Bitcoin carrier and persists a circuit', () => {
		const { quotes, invoices, context } = setup();
		expect(
			lightning.valueIncomingAssetPayment(context, quotes, invoices)
		).to.equal(10n);
		expect(quotes.get(peer, id)!.reservations[0].amount).to.equal('10');
		expect(
			lightning.valueIncomingAssetPayment(
				{ ...context, now: 201n },
				quotes,
				invoices
			)
		).to.equal(10n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, circuit: 'channel:RECEIVED:1', now: 201n },
				quotes,
				invoices
			)
		).to.throw('expired');
	});
	it('tops up only the invoice set shortfall and ignores arbitrary declared shard amounts', () => {
		const { quotes, invoices, context } = setup(3n);
		expect(
			lightning.valueIncomingAssetPayment(
				{ ...context, declaredMilliSatoshi: context.declaredMilliSatoshi + 1n },
				quotes,
				invoices
			)
		).to.equal(context.declaredMilliSatoshi);
		expect(
			lightning.valueIncomingAssetPayment(
				{
					...context,
					declaredMilliSatoshi: context.declaredMilliSatoshi + 33_333_333_335n
				},
				quotes,
				invoices
			)
		).to.equal(context.declaredMilliSatoshi);
	});
	it('preserves compulsory part counts and never tops up the first shard into a complete invoice', () => {
		const { quotes, invoices, context } = setup(100_000_000_000n, 2);
		expect(invoices.get(hash)!.minimumParts).to.equal(2);
		expect(() =>
			lightning.valueIncomingAssetPayment(context, quotes, invoices)
		).to.throw('requires more accepted parts');
		expect(quotes.get(peer, id)!.reservations).to.have.length(0);
		const first = lightning.valueIncomingAssetPayment(
			{
				...context,
				customRecords: lightning.htlcToCustomRecords({
					rfqId: id,
					balances: [{ assetId, amount: 9n }]
				})
			},
			quotes,
			invoices
		);
		expect(first).to.equal(9n);
		const second = lightning.valueIncomingAssetPayment(
			{
				...context,
				circuit: 'channel:RECEIVED:1',
				acceptedHtlcs: [{ circuit: context.circuit, milliSatoshi: first }],
				customRecords: lightning.htlcToCustomRecords({
					rfqId: id,
					balances: [{ assetId, amount: 1n }]
				})
			},
			quotes,
			invoices
		);
		expect(first + second).to.equal(10n);
		expect(() => setup(100_000_000_000n, 1)).to.throw('part count');
	});
	it('accumulates actual credits and applies the bounded tolerance once near the full target', () => {
		const { quotes, invoices, context } = setup(3n);
		const acceptedHtlcs: { circuit: string; milliSatoshi: bigint }[] = [];
		for (let index = 0; index < 3; index++) {
			const circuit = `channel:RECEIVED:${index}`;
			const credit = lightning.valueIncomingAssetPayment(
				{
					...context,
					circuit,
					acceptedHtlcs,
					customRecords: lightning.htlcToCustomRecords({
						rfqId: id,
						balances: [{ assetId, amount: 3n }]
					})
				},
				quotes,
				invoices
			);
			expect(credit).to.equal(index < 2 ? 100_000_000_000n : 133_333_333_333n);
			acceptedHtlcs.push({ circuit, milliSatoshi: credit });
		}
		expect(
			acceptedHtlcs.reduce((sum, shard) => sum + shard.milliSatoshi, 0n)
		).to.equal(context.declaredMilliSatoshi);
		const extra = lightning.valueIncomingAssetPayment(
			{
				...context,
				circuit: 'channel:RECEIVED:3',
				acceptedHtlcs,
				customRecords: lightning.htlcToCustomRecords({
					rfqId: id,
					balances: [{ assetId, amount: 3n }]
				})
			},
			quotes,
			invoices
		);
		expect(extra).to.equal(100_000_000_000n);
	});
	it('never counts canceled reservations, duplicate circuits, or a replayed current shard as prior credit', () => {
		const { quotes, invoices, context } = setup(3n);
		quotes.reserve(peer, id, {
			circuit: 'canceled',
			paymentHash: hash.toString('hex'),
			assetAmount: '9',
			milliSatoshi: '300000000000'
		});
		quotes.resolve(peer, id, 'canceled', 'failed');
		const small = {
			...context,
			customRecords: lightning.htlcToCustomRecords({
				rfqId: id,
				balances: [{ assetId, amount: 1n }]
			})
		};
		expect(
			lightning.valueIncomingAssetPayment(small, quotes, invoices)
		).to.equal(33_333_333_333n);
		expect(
			lightning.valueIncomingAssetPayment(
				{
					...small,
					acceptedHtlcs: [
						{ circuit: small.circuit, milliSatoshi: 300_000_000_000n }
					]
				},
				quotes,
				invoices
			)
		).to.equal(33_333_333_333n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{
					...small,
					acceptedHtlcs: [
						{ circuit: 'other', milliSatoshi: 100_000_000_000n },
						{ circuit: 'other', milliSatoshi: 100_000_000_000n }
					]
				},
				quotes,
				invoices
			)
		).to.throw('duplicate accepted');
	});
	it('preserves overpayment and rejects zero-credit and overflowing shard sets', () => {
		const { quotes, invoices, context } = setup(3n);
		const larger = {
			...context,
			customRecords: lightning.htlcToCustomRecords({
				rfqId: id,
				balances: [{ assetId, amount: 11n }]
			})
		};
		expect(
			lightning.valueIncomingAssetPayment(larger, quotes, invoices)
		).to.equal(366_666_666_666n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{
					...larger,
					acceptedHtlcs: [{ circuit: 'old', milliSatoshi: 0xffffffffffffffffn }]
				},
				quotes,
				invoices
			)
		).to.throw();
		const dust = setup(200_000_000_000n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{
					...dust.context,
					customRecords: lightning.htlcToCustomRecords({
						rfqId: id,
						balances: [{ assetId, amount: 1n }]
					})
				},
				dust.quotes,
				dust.invoices
			)
		).to.throw('no creditable');
	});
	it('requires a locally issued exchange quote before forwarding asset value', () => {
		const { quotes, invoices, context } = setup();
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, finalHop: false },
				quotes,
				invoices
			)
		).to.throw('locally issued');
	});
	it('negotiates pinned auxiliary features and rejects missing dependencies', () => {
		expect(
			lightning.negotiateAssetFeatures(lightning.nativeAssetFeatures())
		).to.deep.equal({
			stxo: true,
			spender: true,
			negotiatedChannelConfig: true
		});
		expect(
			lightning.negotiateAssetFeatures(
				new Map([[65545n, Buffer.from([0, 1, 0xaa])]])
			)
		).to.deep.equal({
			stxo: true,
			spender: true,
			negotiatedChannelConfig: true
		});
		expect(() => lightning.negotiateAssetFeatures(new Map())).to.throw(
			'features'
		);
		expect(() =>
			lightning.negotiateAssetFeatures(
				new Map([[65545n, Buffer.from([0, 1, 0x61])]])
			)
		).to.throw('required');
		expect(() =>
			lightning.negotiateAssetFeatures(
				new Map([[65545n, Buffer.from([0, 1, 0x60])]])
			)
		).to.throw('requires STXO');
	});
});
