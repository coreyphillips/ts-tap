import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import type {
	IAuxiliaryForwardLegResolution,
	IAuxiliaryForwardRequest
} from '../src/lightning-engine';
import type { PrimaryPricePolicy } from '../src/lightning-payments';
import {
	FUNDED_ASSET,
	GROUP,
	KEY,
	tick,
	withAssetEngine
} from './lightning-fakes';
import {
	alias,
	breakLedgers,
	closePrimaries,
	FORWARD_HASH,
	GROUP_X,
	GROUP_Y,
	IN,
	issuedQuote,
	ordinaryIn,
	OTHER,
	OUT_ID,
	PAY_ID,
	profilePrimary,
	stageAdd,
	type ProfilePrimary
} from './lightning-profile-fixture';

const FUNDED = FUNDED_ASSET.toString('hex');
const X = GROUP_X.toString('hex');
const Y = GROUP_Y.toString('hex');
const B = KEY.toString('hex');
const T10 =
	'the asset ledger of this channel cannot be read, so nothing is sent or taken over it';
const H2_T1 =
	'the units the incoming HTLC carries are not those its allocations name';
const NO_UNITS = 'the incoming HTLC carries no units under a quote';
/** The base's refusal of a leg of the profile, kept for a kind this node does not know. */
const T6 =
	'this node forwards no payment over a channel of the private splice profile yet';
const SHORT =
	"no asset channel with the quote's peer holds its units on this side";
const { RECEIVED } = native.channel.HtlcDirection;

const refusal = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		return `${(error as { code?: string }).code}: ${(error as Error).message}`;
	}
	return 'answered';
};
const payment = (text: string): string =>
	`ERR_BEIGNET_LN_PAYMENT: ERR_BEIGNET_LN_PAYMENT: ${text}`;
/** A profile HTLC as the answer gives it: no records, the carrier, allocations and the quote's id. */
const profileHtlc = (
	allocations: { assetId: string; units: bigint }[],
	quote: Buffer
): Record<string, unknown> => ({
	customRecords: new Map(),
	wireAmountMsat: 355_000n,
	allocations,
	hostRecord: quote
});
const ended = (
	leg: 'incoming' | 'outgoing',
	outcome: IAuxiliaryForwardLegResolution['outcome'],
	more: Partial<IAuxiliaryForwardLegResolution> = {}
): IAuxiliaryForwardLegResolution => ({
	paymentHash: FORWARD_HASH,
	incomingChannelId: IN,
	incomingHtlcId: 5n,
	leg,
	outcome,
	onChain: false,
	customRecords: new Map(),
	...more
});
/** A quote of B to be paid `units` of `asset`, kept as the primary's. */
const toBePaid = (
	p: ProfilePrimary,
	seed: number,
	units: bigint,
	more: Parameters<typeof issuedQuote>[1] = {}
): Buffer => {
	p.payments.quotes.put(issuedQuote(seed, { units, ...more }), 'local');
	return Buffer.alloc(32, seed);
};
/** The policy of a started primary with a mid for FUNDED_ASSET. */
const midPolicy = (mid: rfq.FixedPoint): PrimaryPricePolicy => ({
	assets: [
		{
			asset: { assetId: FUNDED_ASSET },
			rate: (): rfq.FixedPoint => mid,
			spreadPpm: 0,
			maxUnitsOut: 1_000_000n,
			maxUnitsIn: 1_000_000n
		}
	]
});
const states = (
	p: ProfilePrimary,
	id: Buffer,
	peer?: Buffer
): [string, string, string, string][] =>
	p
		.reservations(id, peer)
		.map((r) => [r.circuit, r.assetAmount, r.milliSatoshi, r.state]);

describe('a primary forwards over channels of the private splice profile', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => closePrimaries());

	it('FW1: answers bitcoin in and units out by a quote over the profile with exactly the channel and the HTLC, the quote id as its record, reserved at the face under the incoming HTLC', () => {
		const p = profilePrimary();
		const answer = p.payments.prepareForward(p.btcIn())!;
		expect(answer).to.deep.equal({
			outgoingChannel: { channelId: p.toB.info.channelId, peerPubkey: B },
			outgoingHtlc: profileHtlc([{ assetId: FUNDED, units: 150n }], OUT_ID)
		});
		expect(Object.keys(answer.outgoingHtlc!)).to.deep.equal([
			'customRecords',
			'wireAmountMsat',
			'allocations',
			'hostRecord'
		]);
		expect(
			(answer.outgoingHtlc!.customRecords as Map<bigint, Buffer>).size
		).to.equal(0);
		expect(p.reservations(OUT_ID)).to.deep.equal([
			{
				circuit: `forward:${IN.toString('hex')}:5`,
				paymentHash: FORWARD_HASH.toString('hex'),
				assetAmount: '150',
				milliSatoshi: '150000',
				amount: '150',
				state: 'reserved'
			}
		]);
		expect(p.errors).to.deep.equal([]);
	});

	it("FW2: allocates from the free units in issuance order, takes an unadmitted send reservation's units first, skips a channel short of free units or of bitcoin for one carrier, refuses when none holds them, and reads no view of another peer's channel", () => {
		const p = profilePrimary();
		const group = (
			seed: number,
			x: bigint,
			y: bigint,
			msat?: bigint
		): ReturnType<ProfilePrimary['addProfile']> =>
			p.addProfile(
				seed,
				KEY,
				[
					{ assetId: GROUP_X, local: x, peer: 5n },
					{ assetId: GROUP_Y, local: y, peer: 5n }
				],
				{
					group: GROUP,
					...(msat === undefined ? {} : { localBalanceMsat: msat })
				}
			);
		const big = group(0x7a, 60n, 90n);
		const quote = toBePaid(p, 0x53, 100n, { asset: { groupKey: GROUP } });
		const hold = (units: bigint, seed: number): void => {
			const held = toBePaid(p, seed, units, { asset: { groupKey: GROUP } });
			p.payments.quotes.reserve(KEY, held, {
				circuit: `${big.info.channelId.toString('hex')}:OFFERED:0`,
				paymentHash: '66'.repeat(32),
				assetAmount: String(units),
				milliSatoshi: String(units * 1000n)
			});
		};
		hold(8n, 0x5a);
		p.node.infoReads = [];
		const first = p.payments.prepareForward(
			p.btcIn({ amountToForwardMsat: 100_000n }, quote)
		)!;
		expect(first.outgoingChannel).to.deep.equal({
			channelId: big.info.channelId,
			peerPubkey: B
		});
		expect(first.outgoingHtlc).to.deep.equal(
			profileHtlc(
				[
					{ assetId: X, units: 52n },
					{ assetId: Y, units: 48n }
				],
				quote
			)
		);
		// A forward for B reads only B's channels.
		expect(p.node.infoReads).to.not.include(
			p.fromA.info.channelId.toString('hex')
		);
		// The big channel now holds 150 units of which 68 are held: it is
		// short, and a smaller one that holds them takes the next forward.
		hold(60n, 0x5b);
		const small = group(0x7b, 50n, 60n);
		// A fuller one whose side holds less bitcoin than one carrier is skipped.
		group(0x7c, 100n, 100n, 354_999n);
		const next = toBePaid(p, 0x54, 100n, { asset: { groupKey: GROUP } });
		const second = p.payments.prepareForward(
			p.btcIn(
				{
					amountToForwardMsat: 100_000n,
					incoming: { ...p.btcIn().incoming, htlcId: 6n }
				},
				next
			)
		)!;
		expect(second.outgoingChannel!.channelId).to.deep.equal(
			small.info.channelId
		);
		expect(second.outgoingHtlc!.allocations).to.deep.equal([
			{ assetId: X, units: 50n },
			{ assetId: Y, units: 50n }
		]);
		const most = toBePaid(p, 0x55, 500n, { asset: { groupKey: GROUP } });
		expect(
			refusal(() =>
				p.payments.prepareForward(
					p.btcIn(
						{
							amountToForwardMsat: 500_000n,
							incoming: { ...p.btcIn().incoming, htlcId: 7n }
						},
						most
					)
				)
			)
		).to.equal(
			`ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ${SHORT}`
		);
		expect(p.reservations(most)).to.deep.equal([]);
	});

	it('FW3: forwards a part over the profile with its units and its carrier in the part rule, and bounds the parts by the carrier of the peer’s profile channels', () => {
		const p = profilePrimary();
		// 100,000 units per BTC: a unit is 1,000,000 msat. The quote is for 10.
		const rate: rfq.FixedPoint = { coefficient: 100_000n, scale: 0 };
		const quote = toBePaid(p, 0x56, 10n, { rate });
		const part = (htlcId: bigint, msat: bigint): IAuxiliaryForwardRequest =>
			p.btcIn(
				{
					amountToForwardMsat: msat,
					incoming: { ...p.btcIn().incoming, htlcId }
				},
				quote
			);
		// At a mid equal to the rate, a part of 5 units pays its own carrier
		// of 355,000 msat only from 5,355,000 msat.
		p.switch.policy = midPolicy(rate);
		expect(
			refusal(() => p.payments.prepareForward(part(1n, 5_354_999n)))
		).to.equal(
			"ERR_BEIGNET_LN_PRICE_BOUND: ERR_BEIGNET_LN_PRICE_BOUND: the part pays less than its own carrier at the quote's price: 5354999 msat for 5 units worth 5000000 msat at the mid now and a carrier of 355000 msat"
		);
		const taken = p.payments.prepareForward(part(2n, 5_355_000n))!;
		expect(taken.outgoingHtlc).to.deep.equal(
			profileHtlc([{ assetId: FUNDED, units: 5n }], quote)
		);
		expect(states(p, quote)).to.deep.equal([
			[`forward:${IN.toString('hex')}:2`, '5', '5000000', 'reserved']
		]);
		stageAdd(p.toB, taken.outgoingHtlc!);
		// At a lower mid the quote's price pays for more parts' carriers,
		// counted with the profile channel's carrier: a second part is taken.
		const q = profilePrimary();
		const again = toBePaid(q, 0x56, 10n, { rate });
		q.switch.policy = midPolicy({ coefficient: 200_000n, scale: 0 });
		for (const htlcId of [3n, 4n]) {
			const answer = q.payments.prepareForward(
				q.btcIn(
					{
						amountToForwardMsat: 3_000_000n,
						incoming: { ...q.btcIn().incoming, htlcId }
					},
					again
				)
			)!;
			expect(answer.outgoingHtlc!.allocations).to.deep.equal([
				{ assetId: FUNDED, units: 3n }
			]);
			stageAdd(q.toB, answer.outgoingHtlc!);
		}
		expect(states(q, again).map((row) => row[3])).to.deep.equal([
			'reserved',
			'reserved'
		]);
	});

	it('FW4: answers units in over the profile and bitcoin out with the face, reserved on the HTLC’s own circuit, and a part at what its units are worth', () => {
		const p = profilePrimary();
		const answer = p.payments.prepareForward(p.profileIn())!;
		expect(answer).to.deep.equal({ incomingValueMsat: 50_000n });
		expect(states(p, PAY_ID)).to.deep.equal([
			[
				`${p.fromA.info.channelId.toString('hex')}:RECEIVED:7`,
				'50',
				'50000',
				'reserved'
			]
		]);
		const q = profilePrimary();
		expect(
			q.payments.prepareForward(
				q.profileIn(20n, {}, { amountToForwardMsat: 19_000n })
			)
		).to.deep.equal({ incomingValueMsat: 20_000n });
		expect(states(q, PAY_ID)).to.deep.equal([
			[
				`${q.fromA.info.channelId.toString('hex')}:RECEIVED:7`,
				'20',
				'19000',
				'reserved'
			]
		]);
	});

	it('FW5: refuses an incoming profile leg with the text of each check in order, before anything is reserved, and reads no quote for its form or its sum', () => {
		const p = profilePrimary();
		const book = p.payments.quotes as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		const names = [
			'findByScid',
			'list',
			'get',
			'reserveAll',
			'releaseUnadmitted'
		];
		const reads: string[] = [];
		for (const name of names)
			book[name] = (): never => {
				reads.push(name);
				throw new Error('quote store read');
			};
		const form = [
			{ allocations: [] },
			{ allocations: [{ assetId: FUNDED, units: 0n }], auxiliaryAmount: 0n },
			{ allocations: [{ assetId: 'zz'.repeat(32), units: 50n }] },
			{ allocations: [{ assetId: FUNDED.slice(2), units: 50n }] },
			{ hostRecord: Buffer.alloc(31, 0x52) },
			{ hostRecord: Buffer.alloc(33, 0x52) },
			{ hostRecord: undefined }
		];
		for (const more of form)
			expect(
				refusal(() => p.payments.prepareForward(p.profileIn(50n, more))),
				JSON.stringify(Object.keys(more))
			).to.equal(payment(NO_UNITS));
		expect(
			refusal(() =>
				p.payments.prepareForward(p.profileIn(50n, { auxiliaryAmount: 49n }))
			)
		).to.equal(payment(H2_T1));
		expect(
			refusal(() =>
				p.payments.prepareForward(
					p.profileIn(50n, { auxiliaryAmount: undefined })
				)
			)
		).to.equal(payment(H2_T1));
		expect(reads).to.deep.equal([]);
		for (const name of names) delete book[name];
		p.payments.quotes.put(
			issuedQuote(0x57, { units: 50n, from: OTHER }),
			'local'
		);
		p.payments.quotes.put(
			issuedQuote(0x58, { sell: true, msat: 50_000n, from: OTHER }),
			'peer'
		);
		const grouped = p.addProfile(
			0x7d,
			OTHER,
			[
				{ assetId: GROUP_X, local: 10n, peer: 60n },
				{ assetId: GROUP_Y, local: 10n, peer: 60n }
			],
			{ group: GROUP }
		);
		const checks: [Parameters<ProfilePrimary['profileIn']>[1], string][] = [
			[
				{ hostRecord: Buffer.alloc(32, 0x59) },
				payment('the incoming HTLC names no quote this node gave its peer')
			],
			[
				{ hostRecord: Buffer.alloc(32, 0x58) },
				payment('the incoming HTLC names no quote this node gave its peer')
			],
			[
				{ hostRecord: Buffer.alloc(32, 0x57) },
				payment(
					'the quote of the incoming HTLC is not one to pay with the asset'
				)
			],
			[
				{ channelId: Buffer.alloc(32, 0x42) },
				payment('the incoming HTLC came in on no asset channel')
			],
			[
				{ allocations: [{ assetId: X, units: 50n }] },
				payment('the HTLC names an asset its channel was not funded with')
			],
			// A channel of the profile names issuances only: the group's key
			// without its first byte, as the overlay reads a group, is none.
			[
				{
					channelId: grouped.info.channelId,
					allocations: [
						{ assetId: GROUP.subarray(1).toString('hex'), units: 50n }
					]
				},
				payment('the HTLC names an asset its channel was not funded with')
			],
			[
				{
					channelId: grouped.info.channelId,
					allocations: [{ assetId: X, units: 50n }]
				},
				payment("the HTLC carries an asset other than its quote's")
			]
		];
		for (const [more, text] of checks)
			expect(
				refusal(() => p.payments.prepareForward(p.profileIn(50n, more))),
				text
			).to.equal(text);
		expect(p.reservations(PAY_ID)).to.deep.equal([]);
		// Its units under a quote of the channel's group are taken, by the view's group.
		p.payments.quotes.put(
			issuedQuote(0x5c, {
				sell: true,
				msat: 50_000n,
				from: OTHER,
				asset: { groupKey: GROUP }
			}),
			'local'
		);
		expect(
			p.payments.prepareForward(
				p.profileIn(50n, {
					channelId: grouped.info.channelId,
					hostRecord: Buffer.alloc(32, 0x5c),
					allocations: [
						{ assetId: X, units: 30n },
						{ assetId: Y, units: 20n }
					]
				})
			)
		).to.deep.equal({ incomingValueMsat: 50_000n });
		// A ledger that cannot be read refuses with T10, nothing reserved.
		const q = profilePrimary();
		breakLedgers(q.backend);
		expect(refusal(() => q.payments.prepareForward(q.profileIn()))).to.equal(
			payment(T10)
		);
		expect(q.reservations(PAY_ID)).to.deep.equal([]);
	});

	it('FW6: forwards units in over one wallet’s profile channel and out over another’s, each by its own quote, and never out over the incoming channel', () => {
		const p = profilePrimary();
		const quote = toBePaid(p, 0x5d, 40n);
		const { outgoing: _named, ...request } = p.profileIn(
			50n,
			{},
			{
				shortChannelId: alias(quote),
				amountToForwardMsat: 40_000n
			}
		);
		const answer = p.payments.prepareForward(request)!;
		expect(answer).to.deep.equal({
			outgoingChannel: { channelId: p.toB.info.channelId, peerPubkey: B },
			incomingValueMsat: 50_000n,
			outgoingHtlc: profileHtlc([{ assetId: FUNDED, units: 40n }], quote)
		});
		expect(states(p, PAY_ID).map((row) => row[0])).to.deep.equal([
			`${p.fromA.info.channelId.toString('hex')}:RECEIVED:7`
		]);
		expect(states(p, quote).map((row) => row[0])).to.deep.equal([
			`forward:${p.fromA.info.channelId.toString('hex')}:7`
		]);
		// B pays in over its fuller channel to a quote of its own: the
		// incoming channel is left out, and the other one carries it.
		const q = profilePrimary();
		const other = q.addProfile(0x7e, KEY, [
			{ assetId: FUNDED_ASSET, local: 50n, peer: 50n }
		]);
		q.payments.quotes.put(
			issuedQuote(0x5e, { sell: true, msat: 50_000n }),
			'local'
		);
		const own = toBePaid(q, 0x5f, 40n);
		const { outgoing: _none, ...back } = q.profileIn(
			50n,
			{
				channelId: q.toB.info.channelId,
				peerPubkey: B,
				hostRecord: Buffer.alloc(32, 0x5e)
			},
			{ shortChannelId: alias(own), amountToForwardMsat: 40_000n }
		);
		expect(
			q.payments.prepareForward(back)!.outgoingChannel!.channelId
		).to.deep.equal(other.info.channelId);
	});

	it('FW7: answers both mixes with the overlay by their shapes, and refuses a profile channel the onion names', () => {
		const p = profilePrimary();
		const into = p.addOverlay(0x21, OTHER, 0n);
		into.info.remoteAssetBalance = 200n;
		const quote = toBePaid(p, 0x60, 40n);
		// Overlay in, profile out by the wallet's quote.
		const overlayIn: IAuxiliaryForwardRequest = {
			paymentHash: FORWARD_HASH,
			incoming: {
				channelId: into.info.channelId,
				peerPubkey: OTHER.toString('hex'),
				htlcId: 7n,
				wireAmountMsat: 354_000n,
				cltvExpiry: 600,
				auxiliaryAmount: 50n,
				customRecords: lightning.htlcToCustomRecords({
					balances: [{ assetId: FUNDED_ASSET, amount: 50n }],
					rfqId: PAY_ID
				}) as Map<bigint, Buffer>,
				auxiliaryChannel: true
			},
			shortChannelId: alias(quote),
			amountToForwardMsat: 40_000n,
			outgoingCltvExpiry: 500
		};
		const mixed = p.payments.prepareForward(overlayIn)!;
		expect(Object.keys(mixed)).to.deep.equal([
			'outgoingChannel',
			'incomingValueMsat',
			'outgoingHtlc'
		]);
		expect(mixed.outgoingChannel!.channelId).to.deep.equal(
			p.toB.info.channelId
		);
		expect(mixed.incomingValueMsat).to.equal(50_000n);
		expect(mixed.outgoingHtlc).to.deep.equal(
			profileHtlc([{ assetId: FUNDED, units: 40n }], quote)
		);
		// Profile in, overlay out by the payee's quote: B's overlay channel is the fuller.
		const q = profilePrimary();
		const out = q.addOverlay(0x22, KEY, 300n);
		const own = toBePaid(q, 0x60, 40n);
		const { outgoing: _named, ...request } = q.profileIn(
			50n,
			{},
			{
				shortChannelId: alias(own),
				amountToForwardMsat: 40_000n
			}
		);
		const back = q.payments.prepareForward(request)!;
		expect(Object.keys(back)).to.deep.equal([
			'outgoingChannel',
			'incomingValueMsat',
			'outgoingHtlc'
		]);
		expect(back.outgoingChannel!.channelId).to.deep.equal(out.info.channelId);
		expect(back.incomingValueMsat).to.equal(50_000n);
		expect(Object.keys(back.outgoingHtlc!)).to.deep.equal([
			'customRecords',
			'wireAmountMsat'
		]);
		expect(
			lightning.htlcFromCustomRecords(back.outgoingHtlc!.customRecords).rfqId
		).to.deep.equal(own);
		// A profile channel the onion names has no price.
		const r = profilePrimary();
		expect(
			refusal(() =>
				r.payments.prepareForward(
					r.profileIn(
						50n,
						{},
						{
							outgoing: {
								channelId: r.toB.info.channelId,
								peerPubkey: B,
								auxiliaryChannel: true,
								kind: 'profile'
							}
						}
					)
				)
			)
		).to.equal(
			payment(
				'this node has no price for a forward over an asset channel the onion names'
			)
		);
		expect(r.reservations(PAY_ID)).to.deep.equal([]);
	});

	it('FW8: answers a second ask of a forward with both legs over the profile from its reservations, past expiry and with no primary started', () => {
		const p = profilePrimary();
		const quote = toBePaid(p, 0x61, 40n);
		const { outgoing: _named, ...request } = p.profileIn(
			50n,
			{},
			{
				shortChannelId: alias(quote),
				amountToForwardMsat: 40_000n
			}
		);
		const first = p.payments.prepareForward(request)!;
		const held = [...states(p, PAY_ID), ...states(p, quote)];
		p.switch.forwarding = false;
		p.clock.now += 10_000n;
		expect(p.payments.prepareForward(request)).to.deep.equal(first);
		expect([...states(p, PAY_ID), ...states(p, quote)]).to.deep.equal(held);
		// A new forward is refused with no primary started.
		expect(
			refusal(() =>
				p.payments.prepareForward({
					...request,
					incoming: { ...request.incoming, htlcId: 8n }
				})
			)
		).to.equal(
			'ERR_BEIGNET_LN_NOT_READY: ERR_BEIGNET_LN_NOT_READY: this node takes no new forward: no primary is started'
		);
	});

	it('FW9: ends a profile leg on its reservation: fulfilled settles, failed frees, never offered releases, allocations whose sum differs are written down, and the incoming leg ends by its own outcome', async () => {
		const p = profilePrimary();
		p.payments.prepareForward(p.btcIn());
		const allocations = [{ assetId: FUNDED, units: 150n }];
		const out = { channelId: p.toB.info.channelId, htlcId: 0n };
		// A sum that differs from the HTLC's units, then from the reservation's.
		p.payments.onForwardLegResolved(
			ended('outgoing', 'fulfilled', {
				...out,
				auxiliaryAmount: 150n,
				allocations: [{ assetId: FUNDED, units: 149n }]
			})
		);
		p.payments.onForwardLegResolved({
			...ended('outgoing', 'fulfilled', {
				...out,
				auxiliaryAmount: 140n,
				allocations: [{ assetId: FUNDED, units: 140n }]
			}),
			paymentHash: FORWARD_HASH
		});
		expect(
			p.payments.unmatchedOutcomes().map((row) => row.reason)
		).to.deep.equal([
			"ERR_BEIGNET_LN_PAYMENT: the end conflicts with the forward's reservation"
		]);
		expect(states(p, OUT_ID)[0][3]).to.equal('reserved');
		p.payments.onForwardLegResolved(
			ended('outgoing', 'fulfilled', {
				...out,
				auxiliaryAmount: 150n,
				allocations
			})
		);
		expect(states(p, OUT_ID)[0][3]).to.equal('settled');
		const failed = profilePrimary();
		failed.payments.prepareForward(failed.btcIn());
		failed.payments.onForwardLegResolved(
			ended('outgoing', 'failed', {
				...out,
				auxiliaryAmount: 150n,
				allocations
			})
		);
		expect(states(failed, OUT_ID)[0][3]).to.equal('failed');
		const never = profilePrimary();
		never.payments.prepareForward(never.btcIn());
		never.payments.onForwardLegResolved(ended('outgoing', 'never-offered'));
		expect(never.reservations(OUT_ID)).to.deep.equal([]);
		await tick();
		// The incoming leg's reservation ends by the incoming HTLC's own outcome.
		const into = profilePrimary();
		into.payments.prepareForward(into.profileIn());
		const outcome = (over: Record<string, unknown>): void =>
			into.node.hooks!.onHtlcResolved!({
				htlcId: 7n,
				direction: RECEIVED,
				paymentHash: FORWARD_HASH,
				auxiliaryAmount: 50n,
				allocations: [{ assetId: FUNDED, units: 50n }],
				outcome: 'fulfilled',
				peerPubkey: OTHER.toString('hex'),
				channelId: into.fromA.info.channelId,
				...over
			} as never);
		outcome({
			auxiliaryAmount: 49n,
			allocations: [{ assetId: FUNDED, units: 49n }]
		});
		expect(states(into, PAY_ID)[0][3]).to.equal('reserved');
		expect(into.payments.unmatchedOutcomes()).to.have.length(1);
		outcome({});
		expect(states(into, PAY_ID)[0][3]).to.equal('settled');
		expect(into.payments.quotes.get(OTHER, PAY_ID)!.spent).to.equal(true);
		const back = profilePrimary();
		back.payments.prepareForward(back.profileIn());
		back.node.hooks!.onHtlcResolved!({
			htlcId: 7n,
			direction: RECEIVED,
			paymentHash: FORWARD_HASH,
			auxiliaryAmount: 50n,
			allocations: [{ assetId: FUNDED, units: 50n }],
			outcome: 'failed',
			peerPubkey: OTHER.toString('hex'),
			channelId: back.fromA.info.channelId
		} as never);
		expect(states(back, PAY_ID)[0][3]).to.equal('failed');
		await tick();
	});

	it('FW10: lets go of a forward from a profile channel once its quote expired and the channel lists no received HTLC of that id, and keeps it otherwise', () => {
		const reserved = (): { p: ProfilePrimary; quote: Buffer } => {
			const p = profilePrimary();
			const quote = toBePaid(p, 0x62, 40n);
			const { outgoing: _named, ...request } = p.profileIn(
				50n,
				{},
				{
					shortChannelId: alias(quote),
					amountToForwardMsat: 40_000n
				}
			);
			p.payments.prepareForward(request);
			p.clock.now += 10_000n;
			return { p, quote };
		};
		const listed = reserved();
		(listed.p.fromA.state.htlcs as Map<string, unknown>).set('received-7', {
			id: 7n,
			direction: RECEIVED,
			paymentHash: FORWARD_HASH,
			amountMsat: 355_000n,
			customRecords: new Map(),
			auxiliaryAmount: 50n,
			allocations: [{ assetId: FUNDED, units: 50n }]
		});
		const unreadable = reserved();
		breakLedgers(unreadable.p.backend);
		const closing = reserved();
		closing.p.fromA.info.state = 'SHUTDOWN';
		const busy = reserved();
		Object.assign(busy.p.fromA.info, { outbox: 1 });
		// A delivery not acked, or a round under way, may still carry this
		// side's resolution of the HTLC, as an outbox does.
		const undelivered = reserved();
		Object.assign(undelivered.p.fromA.info, { undelivered: 1 });
		const round = reserved();
		Object.assign(round.p.fromA.info, { roundInProgress: true });
		// The incoming leg's own reservation ended first: the profile arm of
		// sends and receives reads the same info, and lets its throw out.
		const throwing = reserved();
		throwing.p.node.hooks!.onHtlcResolved!({
			htlcId: 7n,
			direction: RECEIVED,
			paymentHash: FORWARD_HASH,
			auxiliaryAmount: 50n,
			allocations: [{ assetId: FUNDED, units: 50n }],
			outcome: 'failed',
			peerPubkey: OTHER.toString('hex'),
			channelId: throwing.p.fromA.info.channelId
		} as never);
		throwing.p.node.profileInfoThrows = true;
		for (const [name, { p, quote }] of Object.entries({
			listed,
			unreadable,
			closing,
			busy,
			undelivered,
			round,
			throwing
		})) {
			expect(() => p.payments.reconcileReservations(), name).to.not.throw();
			expect(states(p, quote)[0][3], name).to.equal('reserved');
		}
		const early = reserved();
		early.p.clock.now -= 10_000n;
		early.p.payments.reconcileReservations();
		expect(states(early.p, early.quote)[0][3]).to.equal('reserved');
		const over = reserved();
		over.p.payments.reconcileReservations();
		expect(over.p.reservations(over.quote)).to.deep.equal([]);
	});

	it('FW11: takes two forwards in a row over one profile channel, the second from what the first’s listed add left', () => {
		const p = profilePrimary();
		const first = p.payments.prepareForward(p.btcIn())!;
		stageAdd(p.toB, first.outgoingHtlc!);
		const request = (
			seed: number,
			units: bigint,
			htlcId: bigint
		): IAuxiliaryForwardRequest =>
			p.btcIn(
				{
					amountToForwardMsat: units * 1000n,
					incoming: { ...p.btcIn().incoming, htlcId }
				},
				toBePaid(p, seed, units)
			);
		expect(
			refusal(() => p.payments.prepareForward(request(0x63, 51n, 6n)))
		).to.equal(
			`ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ${SHORT}`
		);
		expect(
			p.payments.prepareForward(request(0x64, 50n, 7n))!.outgoingHtlc!
				.allocations
		).to.deep.equal([{ assetId: FUNDED, units: 50n }]);
	});

	it('FW12: answers a plain final inbound over a profile channel that holds the units before a fuller overlay channel, and an ordinary inbound over the fuller overlay channel as today', () => {
		const p = profilePrimary();
		const overlay = p.addOverlay(0x23, KEY, 300n);
		expect(
			p.payments.prepareForward(p.btcIn())!.outgoingChannel!.channelId
		).to.deep.equal(p.toB.info.channelId);
		const q = profilePrimary();
		const fuller = q.addOverlay(0x23, KEY, 300n);
		ordinaryIn(q.node);
		expect(
			q.payments.prepareForward(q.btcIn())!.outgoingChannel!.channelId
		).to.deep.equal(fuller.info.channelId);
		expect(overlay.info.channelId).to.deep.equal(fuller.info.channelId);
	});

	it("FW13: sends a quote's units over a channel only when the info the engine sends by names the quote's peer, whatever the listing says", () => {
		const p = profilePrimary();
		const quote = toBePaid(p, 0x65, 50n);
		// B's own channel is gone; the listing names B for A's channel, while
		// A's info, whose peer the engine sends the HTLC to, names A.
		p.node.channels = p.node.channels.filter((c) => c !== p.toB);
		const list = p.node.listChannels.bind(p.node);
		p.node.listChannels = (): ReturnType<typeof list> =>
			list().map((row) =>
				row.channelId.equals(p.fromA.info.channelId)
					? { ...row, peerPubkey: B }
					: row
			);
		expect(
			refusal(() =>
				p.payments.prepareForward(
					p.btcIn({ amountToForwardMsat: 50_000n }, quote)
				)
			)
		).to.equal(
			`ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: ${SHORT}`
		);
		expect(p.reservations(quote)).to.deep.equal([]);
	});

	it('FW14: refuses an incoming leg of a kind this node does not know with the text of the base, before any quote is read or anything reserved', () => {
		const p = profilePrimary();
		const book = p.payments.quotes as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		const names = ['findByScid', 'list', 'get', 'reserveAll'];
		const reads: string[] = [];
		for (const name of names)
			book[name] = (): never => {
				reads.push(name);
				throw new Error('quote store read');
			};
		// Neither the overlay's form (no kind) nor the profile's: a kind the
		// engine does not give is no leg this node can value.
		for (const request of [p.profileIn(), p.btcIn()])
			expect(
				refusal(() =>
					p.payments.prepareForward({
						...request,
						incoming: { ...request.incoming, kind: 'other' as never }
					})
				)
			).to.equal(payment(T6));
		expect(reads).to.deep.equal([]);
		for (const name of names) delete book[name];
		expect(p.reservations(PAY_ID)).to.deep.equal([]);
		expect(p.reservations(OUT_ID)).to.deep.equal([]);
	});
});
