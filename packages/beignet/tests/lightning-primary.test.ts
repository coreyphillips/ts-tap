import { expect } from 'chai';
import { rfq } from 'ts-tap';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import { AssetPayments } from '../src/lightning-payments';
import {
	codeOf,
	fakeBackend,
	FUNDED_ASSET,
	KEY,
	withAssetEngine
} from './lightning-fakes';

/** One asset unit for one satoshi, in units per BTC. */
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };

/**
 * A quote this node issued because `from` asked, as the rfq server keeps
 * it: to be paid `units` (`ReceivePayment`) or, for `sell`, to pay `msat`
 * with the asset (`PayInvoice`), at `rate`.
 */
const issued = (
	seed: number,
	options: {
		sell?: boolean;
		units?: bigint;
		msat?: bigint;
		rate?: rfq.FixedPoint;
		expiry?: bigint;
		from?: Buffer;
		now?: bigint;
	} = {}
): rfq.AcceptedQuote => {
	const id = Buffer.alloc(32, seed);
	const now = options.now ?? 1_000n;
	const expiry = options.expiry ?? now + 600n;
	const from = options.from ?? KEY;
	const bitcoin = { assetId: Buffer.alloc(32) };
	const asset = { assetId: FUNDED_ASSET };
	const rate = options.rate ?? NOMINAL;
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: options.sell
			? rfq.TransferType.PayInvoice
			: rfq.TransferType.ReceivePayment,
		expiry,
		inAsset: options.sell ? bitcoin : asset,
		outAsset: options.sell ? asset : bitcoin,
		maxInAsset: options.sell
			? (options.msat ?? 25_000n)
			: (options.units ?? 25n),
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
	return new rfq.QuoteSession(from, request, now).receive(
		from,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id,
			expiry,
			signature: Buffer.alloc(64),
			inAssetRate: options.sell ? rfq.BTC_RATE : rate,
			outAssetRate: options.sell ? rate : rfq.BTC_RATE
		}),
		now
	) as rfq.AcceptedQuote;
};

describe('the quotes one peer may hold of a node', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());

	const payments = (limit?: number): AssetPayments =>
		new AssetPayments({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			chainParamsHrp: 'taprt',
			now: (): bigint => 1_000n,
			...(limit === undefined ? {} : { maxIssuedQuotesPerPeer: limit })
		});

	it('are as many as maxIssuedQuotesPerPeer says, and 8 without it', () => {
		const two = payments(2);
		two.quotes.put(issued(1), 'local');
		two.quotes.put(issued(2), 'local');
		expect(codeOf(() => two.quotes.put(issued(3), 'local'))).to.equal(
			'ERR_LIGHTNING_TOO_MANY_REQUESTS'
		);
		const eight = payments();
		for (let seed = 1; seed <= 8; seed++)
			eight.quotes.put(issued(seed), 'local');
		expect(codeOf(() => eight.quotes.put(issued(9), 'local'))).to.equal(
			'ERR_LIGHTNING_TOO_MANY_REQUESTS'
		);
		for (const bad of [0, 1.5, 65537])
			expect(
				codeOf(() => payments(bad)),
				String(bad)
			).to.equal('ERR_BEIGNET_LN_INVALID');
		expect(
			codeOf(() =>
				createAssetLightningHost({
					store: lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					maxIssuedQuotesPerPeer: 0
				})
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
	});
});
