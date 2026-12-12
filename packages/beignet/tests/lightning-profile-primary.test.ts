import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import {
	primaryNodePrice,
	type PrimaryPricePolicy
} from '../src/lightning-payments';
import {
	fakeBackend,
	fakeNode,
	fakeWallet,
	FUNDED_ASSET,
	KEY,
	withAssetEngine
} from './lightning-fakes';
import {
	breakLedgers,
	closePrimaries,
	OTHER,
	paymentsSurface,
	profilePrimary,
	spliceHost,
	type ProfilePrimary
} from './lightning-profile-fixture';

const MID: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
const policy = (
	more: Partial<PrimaryPricePolicy['assets'][0]> = {}
): PrimaryPricePolicy => ({
	assets: [
		{
			asset: { assetId: FUNDED_ASSET },
			rate: (): rfq.FixedPoint => MID,
			spreadPpm: 0,
			maxUnitsOut: 1_000n,
			maxUnitsIn: 1_000n,
			...more
		}
	],
	now: (): bigint => 1_000n
});
/** A request of `seed`: to be paid `amount` units, or for `sell` to pay `amount` msat. */
const asking = (
	seed: number,
	sell: boolean,
	amount: bigint
): rfq.QuoteRequest => {
	const bitcoin = { assetId: Buffer.alloc(32) };
	const asset = { assetId: FUNDED_ASSET };
	return {
		version: 1,
		id: Buffer.alloc(32, seed),
		transferType: sell
			? rfq.TransferType.PayInvoice
			: rfq.TransferType.ReceivePayment,
		expiry: 1_600n,
		inAsset: sell ? bitcoin : asset,
		outAsset: sell ? asset : bitcoin,
		maxInAsset: amount,
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
};
const answer = (run: () => unknown): string => {
	try {
		const priced = run() as lightning.AssetQuotePrice;
		return `${priced.assetRate.coefficient}/${priced.assetRate.scale} until ${priced.expiry}`;
	} catch (error) {
		return `${(error as { code?: string }).code}: ${(error as Error).message}`;
	}
};
/** A primary whose channels with B and A are overlay channels holding what the profile's hold. */
const overlayTwin = (): ProfilePrimary => {
	const t = profilePrimary();
	t.node.channels = [];
	t.addOverlay(0x77, KEY, 200n).info.remoteAssetBalance = 100n;
	t.addOverlay(0x78, OTHER, 100n).info.remoteAssetBalance = 200n;
	return t;
};

describe('a primary prices its quotes over channels of the private splice profile', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => closePrimaries());

	it("Q1: prices both requests over a profile channel by its ledger's free and peer units and its carrier, as over the overlay", () => {
		const p = profilePrimary();
		const t = overlayTwin();
		const price = primaryNodePrice(p.payments, policy());
		const twin = primaryNodePrice(t.payments, policy());
		for (const [seed, peer, sell, amount] of [
			[1, KEY, false, 20n],
			[2, KEY, false, 25n],
			[3, OTHER, true, 20_000n],
			[4, OTHER, true, 200_000n]
		] as const) {
			const here = answer(() => price(peer, asking(seed, sell, amount)));
			expect(here, `${seed}`).to.equal(
				answer(() => twin(peer, asking(seed, sell, amount)))
			);
			expect(here).to.match(/^\d+\/0 until 1600$/);
		}
		expect(answer(() => price(KEY, asking(5, false, 201n)))).to.equal(
			'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: no asset channel with the peer holds that many units on this side'
		);
		expect(answer(() => price(OTHER, asking(6, true, 201_000n)))).to.equal(
			"ERR_BEIGNET_LN_INSUFFICIENT_INBOUND: ERR_BEIGNET_LN_INSUFFICIENT_INBOUND: the peer's asset channels hold fewer units on its side than the payment takes"
		);
	});

	it("Q2: counts an overlay and a profile channel of one peer together, and reads no view of another peer's channel", () => {
		const p = profilePrimary();
		p.addOverlay(0x24, KEY, 100n);
		p.addOverlay(0x25, OTHER, 0n).info.remoteAssetBalance = 100n;
		const price = primaryNodePrice(p.payments, policy());
		p.node.infoReads = [];
		// 250 units: more than either channel holds, so none holds them alone.
		expect(answer(() => price(KEY, asking(1, false, 250n)))).to.match(
			/INSUFFICIENT_OUTBOUND/
		);
		expect(answer(() => price(KEY, asking(2, false, 150n)))).to.match(
			/until 1600$/
		);
		expect(p.node.infoReads).to.not.include(
			p.fromA.info.channelId.toString('hex')
		);
		// 250 more: the peer's live quote and this one pass the 300 both hold.
		expect(answer(() => price(KEY, asking(3, false, 160n)))).to.equal(
			"ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: the peer's live quotes and this one pass what its channels hold on this side"
		);
		// A's side holds 200 over the profile and 100 over the overlay.
		expect(answer(() => price(OTHER, asking(4, true, 250_000n)))).to.match(
			/until 1600$/
		);
		expect(answer(() => price(OTHER, asking(5, true, 301_000n)))).to.match(
			/INSUFFICIENT_INBOUND/
		);
	});

	it('Q3: refuses over the profile as over the overlay, and counts an unreadable channel as none', () => {
		const p = profilePrimary();
		expect(
			answer(() =>
				primaryNodePrice(p.payments, policy({ maxUnitsOut: 100n }))(
					KEY,
					asking(1, false, 40n)
				)
			)
		).to.equal(
			'ERR_BEIGNET_LN_PRICE_BOUND: ERR_BEIGNET_LN_PRICE_BOUND: live quotes would commit this node to pay out more of the asset than maxUnitsOut'
		);
		const broken = profilePrimary();
		breakLedgers(broken.backend);
		expect(
			answer(() =>
				primaryNodePrice(broken.payments, policy())(KEY, asking(2, false, 20n))
			)
		).to.equal(
			'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: no asset channel with the peer holds that many units on this side'
		);
	});

	it('Q3 (N3): prices the overlay alone for a caller of the older shape, with no paymentChannels', () => {
		const t = overlayTwin();
		const older = {
			listChannels: t.payments.listChannels.bind(t.payments),
			matches: t.payments.matches.bind(t.payments),
			quotes: t.payments.quotes
		};
		expect(
			answer(() =>
				primaryNodePrice(older, policy())(KEY, asking(3, false, 20n))
			)
		).to.equal(
			answer(() =>
				primaryNodePrice(overlayTwin().payments, policy())(
					KEY,
					asking(3, false, 20n)
				)
			)
		);
		const profileOnly = profilePrimary();
		expect(
			answer(() =>
				primaryNodePrice(
					{
						listChannels: profileOnly.payments.listChannels.bind(
							profileOnly.payments
						),
						matches: profileOnly.payments.matches.bind(profileOnly.payments),
						quotes: profileOnly.payments.quotes
					},
					policy()
				)(KEY, asking(4, false, 20n))
			)
		).to.match(/INSUFFICIENT_OUTBOUND/);
	});
});

describe('the sponsor policy of a primary of the private splice profile', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());

	it('SP1: tells the engine to settle nothing short of fee coins on a host made with forwards and the opt-in, started as a primary or not, and not on a wallet with the opt-in or a forwarder without it', function () {
		const settles = (host: {
			attachment: { auxiliaryChannels: object };
		}): unknown =>
			(
				host.attachment.auxiliaryChannels as {
					requireFeeCoinsToSettle?: unknown;
				}
			).requireFeeCoinsToSettle;
		const plain = createAssetLightningHost({
			store: lightningStore(fakeBackend()),
			hrp: 'taprt',
			fixedOutputFees: {},
			forwards: true
		});
		expect(
			'requireFeeCoinsToSettle' in plain.attachment.auxiliaryChannels
		).to.equal(false);
		if (!paymentsSurface()) return this.skip();
		expect(
			'requireFeeCoinsToSettle' in
				spliceHost({ forwards: true, fixedOutputFees: {} }, false).attachment
					.auxiliaryChannels
		).to.equal(false);
		expect(
			'requireFeeCoinsToSettle' in spliceHost().attachment.auxiliaryChannels
		).to.equal(false);
		const primary = spliceHost({ forwards: true, fixedOutputFees: {} });
		expect(settles(primary)).to.equal(true);
		primary.attachment.bind(fakeNode());
		const service = primary.start(fakeWallet(), {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('not reached in this test');
			}
		});
		try {
			expect(settles(primary)).to.equal(true);
		} finally {
			service.close();
		}
	});

	it("SP2: reads the engine's sponsor status unchanged, undefined before bind and on an engine without the read", () => {
		const host = createAssetLightningHost({
			store: lightningStore(fakeBackend()),
			hrp: 'taprt'
		});
		expect(host.sponsorStatus()).to.equal(undefined);
		const node = fakeNode();
		host.attachment.bind(node);
		expect(host.sponsorStatus()).to.equal(undefined);
		const status = {
			needed: 4,
			ready: 1,
			shortfall: 3,
			coinSatoshis: 1_200n,
			ratePerVbyte: 2
		};
		let asked = 0;
		(node as unknown as Record<string, unknown>).getFinalSponsorStatus =
			(): unknown => {
				asked++;
				return status;
			};
		expect(host.sponsorStatus()).to.equal(status);
		expect(asked).to.equal(1);
	});

	it('SP3: refuses forwards without fixedOutputFees in today’s text, with the opt-in as without it, and takes it with a fee coin pool', function () {
		const made = (make: () => unknown): string => {
			try {
				make();
				return 'taken';
			} catch (error) {
				return `${(error as { code?: string }).code}: ${(error as Error).message}`;
			}
		};
		const refused =
			'ERR_BEIGNET_LN_INVALID: ERR_BEIGNET_LN_INVALID: a host that forwards needs fixedOutputFees: the engine refuses a forward with an asset leg without a fee coin pool';
		expect(
			made(() =>
				createAssetLightningHost({
					store: lightningStore(fakeBackend()),
					hrp: 'taprt',
					forwards: true
				})
			)
		).to.equal(refused);
		// Read before the engine's surfaces, so on every engine. A primary of
		// the profile keeps the pool too: without one the engine advertises
		// no fixed HTLC outputs (451), so none of the profile's bits.
		expect(made(() => spliceHost({ forwards: true }, false))).to.equal(refused);
		expect(made(() => spliceHost({ forwards: true }))).to.equal(refused);
		if (!paymentsSurface()) return this.skip();
		const host = spliceHost({ forwards: true, fixedOutputFees: {} });
		expect(typeof host.attachment.auxiliaryChannels.prepareForward).to.equal(
			'function'
		);
		expect(host.attachment.fixedOutputFees).to.deep.equal({});
	});
});
