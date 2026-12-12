import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { createRequire } from 'module';
import path from 'path';
import { lightning } from 'ts-tap';
import type { IAuxiliaryForwardRequest } from '../src/lightning-engine';
import type { AssetForwardingTerms } from '../src/lightning-payments';
import { FUNDED_ASSET, KEY, withAssetEngine } from './lightning-fakes';
import {
	alias,
	closePrimaries,
	issuedQuote,
	OTHER,
	PAY_ID,
	paymentsSurface,
	profilePrimary,
	type ProfilePrimary
} from './lightning-profile-fixture';
import { openProfilePair, type ProfilePair } from './lightning-profile-pair';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve for the world's rounds.
initEccLib(ecc);

const FUNDED = FUNDED_ASSET.toString('hex');
const B = KEY.toString('hex');

interface EngineReads {
	readTerms(
		p: ProfilePrimary,
		answer: unknown,
		legs: { named?: Buffer; incomingAsset: boolean; outgoingAsset: boolean }
	): Record<string, unknown>;
	incomingOf(
		p: ProfilePrimary,
		leg: IAuxiliaryForwardRequest['incoming']
	): IAuxiliaryForwardRequest['incoming'];
	required(terms: AssetForwardingTerms, amount: bigint): bigint;
}

/**
 * The engine's own reader of a host's forward terms, its builder of a
 * forward's incoming leg and its fee check, from the engine resolved for
 * this run, with the node's channel reads stood in from a primary's fake
 * node; undefined on an engine without them.
 */
const engineReads = (): EngineReads | undefined => {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const { LightningNode } = load(path.join(lib, 'node/lightning-node.js'));
		const proto = LightningNode?.prototype;
		if (
			typeof proto?.readForwardTermsOf !== 'function' ||
			typeof proto?.forwardIncomingOf !== 'function' ||
			typeof LightningNode.requiredForwardingFeeMsat !== 'function'
		)
			return undefined;
		const standIn = (p: ProfilePrimary): unknown => {
			const of = (id: Buffer): (typeof p.node.channels)[number] | undefined =>
				p.node.channels.find((c) => c.info.channelId.equals(id));
			return {
				channelManager: {
					getChannel: (id: Buffer): unknown => {
						const found = of(id);
						return found && found.info.kind !== 'profile'
							? { getFullState: (): unknown => ({ auxiliaryState: {} }) }
							: undefined;
					},
					getPeerForChannel: (id: Buffer): string | undefined =>
						of(id)?.info.peerPubkey
				},
				profileOutChannel: (id: Buffer): boolean =>
					of(id)?.info.kind === 'profile',
				profilePaymentsOn: (): boolean => true
			};
		};
		return {
			readTerms: (p, answer, legs) =>
				proto.readForwardTermsOf.call(standIn(p), answer, legs),
			incomingOf: (p, leg) =>
				proto.forwardIncomingOf.call(standIn(p), {
					inChannelId: leg.channelId,
					inHtlcId: leg.htlcId,
					incomingAmountMsat: leg.wireAmountMsat,
					incomingCltvExpiry: leg.cltvExpiry,
					incoming: {
						kind: leg.kind,
						allocations: leg.allocations,
						hostRecord: leg.hostRecord,
						auxiliaryAmount: leg.auxiliaryAmount,
						customRecords: new Map()
					}
				}),
			required: (terms, amount) =>
				LightningNode.requiredForwardingFeeMsat(terms, amount)
		};
	} catch {
		return undefined;
	}
};

describe("a primary's forwards over the private splice profile on the engine", function () {
	this.timeout(120_000);
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => closePrimaries());

	it("E3: every answer of a forward over the profile passes the engine's reader of forward terms, from incoming legs its own builder makes; the overlay's records over the profile are refused; and the page's terms ask the fee the node checks", function () {
		const engine = engineReads();
		if (!paymentsSurface() || !engine) return this.skip();
		const ok = (
			p: ProfilePrimary,
			request: IAuxiliaryForwardRequest,
			out: Buffer
		): Record<string, unknown> => {
			const answer = p.payments.prepareForward(request)!;
			const legs = {
				...(request.outgoing ? { named: request.outgoing.channelId } : {}),
				incomingAsset: request.incoming.auxiliaryChannel,
				outgoingAsset: !request.outgoing || request.outgoing.auxiliaryChannel
			};
			const read = engine.readTerms(p, answer, legs);
			expect(read.refused, JSON.stringify(Object.keys(answer))).to.equal(
				undefined
			);
			expect(read.outChannelId).to.deep.equal(out);
			return read;
		};
		// FW1: bitcoin in, units out by a quote.
		const one = profilePrimary();
		const read = ok(one, one.btcIn(), one.toB.info.channelId);
		expect(
			(read.outgoingHtlc as { allocations: unknown }).allocations
		).to.deep.equal([{ assetId: FUNDED, units: 150n }]);
		// FW4: units in over the profile, bitcoin out, its leg built by the engine.
		const four = profilePrimary();
		const hand = four.profileIn();
		const built = engine.incomingOf(four, hand.incoming);
		expect(built).to.deep.equal(hand.incoming);
		expect(
			ok(four, { ...hand, incoming: built }, hand.outgoing!.channelId)
				.incomingValueMsat
		).to.equal(50_000n);
		// FW6: units in over one wallet's channel and out over another's.
		const six = profilePrimary();
		six.payments.quotes.put(issuedQuote(0x5d, { units: 40n }), 'local');
		const { outgoing: _named, ...both } = six.profileIn(
			50n,
			{},
			{
				shortChannelId: alias(Buffer.alloc(32, 0x5d)),
				amountToForwardMsat: 40_000n
			}
		);
		ok(
			six,
			{ ...both, incoming: engine.incomingOf(six, both.incoming) },
			six.toB.info.channelId
		);
		// FW7: overlay in, profile out; and profile in, overlay out.
		const seven = profilePrimary();
		const into = seven.addOverlay(0x21, OTHER, 0n);
		seven.payments.quotes.put(issuedQuote(0x60, { units: 40n }), 'local');
		ok(
			seven,
			{
				...both,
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
				shortChannelId: alias(Buffer.alloc(32, 0x60))
			},
			seven.toB.info.channelId
		);
		const back = profilePrimary();
		const out = back.addOverlay(0x22, KEY, 300n);
		back.payments.quotes.put(issuedQuote(0x60, { units: 40n }), 'local');
		ok(
			back,
			{
				...both,
				incoming: engine.incomingOf(back, both.incoming),
				shortChannelId: alias(Buffer.alloc(32, 0x60))
			},
			out.info.channelId
		);
		// The overlay's records over the profile are the engine's P1.
		expect(
			engine.readTerms(
				one,
				{
					outgoingChannel: { channelId: one.toB.info.channelId, peerPubkey: B },
					outgoingHtlc: {
						customRecords: lightning.htlcToCustomRecords({
							balances: [{ assetId: FUNDED_ASSET, amount: 150n }],
							rfqId: Buffer.alloc(32, 0x51)
						}),
						wireAmountMsat: 355_000n
					}
				},
				{ incomingAsset: false, outgoingAsset: true }
			).refused
		).to.equal(
			'outgoingHtlc does not carry allocations of 1 to 483 issuances, at most a 1,024-byte host record and a carrier above zero, and no custom records'
		);
		// The node forwards over the profile at its own forwarding config;
		// a payer adds the hint's fee, which at the page's terms is that.
		const terms = {
			feeBaseMsat: 2000,
			feeProportionalMillionths: 100,
			cltvExpiryDelta: 50
		};
		for (const amount of [150_000n, 10_000_000n]) {
			const payer =
				BigInt(terms.feeBaseMsat) +
				(amount * BigInt(terms.feeProportionalMillionths)) / 1_000_000n;
			const asked = engine.required(terms, amount);
			expect(asked).to.equal(payer);
			expect(payer - 1n < asked).to.equal(true);
		}
	});

	it("E4: the outgoing leg's HTLC goes as one version 2 round through both hosts' members, is delivered to the wallet host, valued by its record and settled, and both reservations end settled", async function () {
		if (!paymentsSurface()) return this.skip();
		const pair: ProfilePair = await openProfilePair({ engineCarrier: true });
		try {
			const [primary, wallet] = pair.hosts;
			// The primary is started: it takes new forwards.
			(
				primary.payments as unknown as { options: Record<string, unknown> }
			).options.forwarding = (): boolean => true;
			const amount = 40n;
			const quoteId = pair.quote(0, amount);
			const invoice = await wallet.payments.createInvoice({
				peer: primary.key,
				asset: { groupKey: pair.group },
				amount,
				quoteId
			});
			const inChannel = Buffer.alloc(32, 0x31);
			const request: IAuxiliaryForwardRequest = {
				paymentHash: invoice.paymentHash,
				incoming: {
					channelId: inChannel,
					peerPubkey: OTHER.toString('hex'),
					htlcId: 5n,
					wireAmountMsat: invoice.milliSatoshi + 2_000n,
					cltvExpiry: 300,
					customRecords: new Map(),
					auxiliaryChannel: false
				},
				shortChannelId: alias(quoteId),
				amountToForwardMsat: invoice.milliSatoshi,
				outgoingCltvExpiry: 240
			};
			const answer = primary.payments.prepareForward(request)!;
			expect(answer.outgoingChannel).to.deep.equal({
				channelId: pair.channelId,
				peerPubkey: wallet.key.toString('hex')
			});
			expect(answer.outgoingHtlc!.hostRecord).to.deep.equal(quoteId);
			const before = pair.views();
			const htlcId = pair.forward(
				0,
				answer.outgoingHtlc!,
				invoice.paymentHash,
				invoice.milliSatoshi
			);
			await pair.flush();
			const after = pair.views();
			const total = (rows: { units: bigint }[]): bigint =>
				rows.reduce((sum, row) => sum + row.units, 0n);
			expect(total(after[0].free)).to.equal(total(before[0].free) - amount);
			expect(total(after[1].free)).to.equal(total(before[1].free) + amount);
			expect(wallet.payments.receivedUnits(invoice.paymentHash)).to.equal(
				amount
			);
			primary.payments.onForwardLegResolved({
				paymentHash: invoice.paymentHash,
				incomingChannelId: inChannel,
				incomingHtlcId: 5n,
				leg: 'outgoing',
				channelId: pair.channelId,
				htlcId,
				outcome: 'fulfilled',
				onChain: false,
				auxiliaryAmount: amount,
				allocations: answer.outgoingHtlc!.allocations,
				customRecords: new Map()
			});
			const states = (
				host: (typeof pair.hosts)[number],
				peer: Buffer
			): string[] =>
				(host.payments.quotes.get(peer, quoteId)?.reservations ?? []).map(
					(reservation) =>
						`${reservation.circuit.split(':')[0].slice(0, 7)} ${reservation.state}`
				);
			expect(states(primary, wallet.key)).to.deep.equal(['forward settled']);
			expect(states(wallet, primary.key)).to.deep.equal([
				`${pair.channelId.toString('hex').slice(0, 7)} settled`
			]);
			expect(wallet.payments.unmatchedOutcomes()).to.deep.equal([]);
			expect(native.invoice.decode(invoice.bolt11).paymentHash).to.deep.equal(
				invoice.paymentHash
			);
		} finally {
			pair.close();
		}
	});
});
