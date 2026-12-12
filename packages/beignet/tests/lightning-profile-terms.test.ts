import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { mock } from 'node:test';
import { rfq } from 'ts-tap';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import { PeerAssetDiscovery } from '../src/lightning-discovery';
import type { IAssetNode } from '../src/lightning-engine';
import {
	forwardingTermsBelow,
	livePrimaryPolicy,
	primaryNodePrice,
	type AssetForwardingTerms,
	type PrimaryPricePolicy
} from '../src/lightning-payments';
import {
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeOrdinaryChannel,
	fakeWallet,
	FUNDED_ASSET,
	innards,
	KEY,
	quotingPeer,
	startedService,
	withAssetEngine,
	type FakeNode,
	type Started
} from './lightning-fakes';
import {
	closePrimaries,
	OTHER,
	paymentsSurface,
	profileChannelWith,
	profilePrimary,
	relayDiscovery,
	spliceHost
} from './lightning-profile-fixture';

const REQUEST = 54991;
const RESPONSE = 54993;
const W = KEY.toString('hex');
const P = OTHER.toString('hex');
const T2 =
	"ERR_BEIGNET_LN_TIMEOUT: ERR_BEIGNET_LN_TIMEOUT: the peer's forwarding terms page timed out";
const T3 =
	'ERR_BEIGNET_LN_INVALID: ERR_BEIGNET_LN_INVALID: invalid peer forwarding terms page';
const T4 =
	'ERR_BEIGNET_LN_INVALID: ERR_BEIGNET_LN_INVALID: forwardingTerms must give whole fees from 0 to 4,294,967,295 and a CLTV delta from 1 to 65,535';
const LND = {
	feeBaseMsat: 1000,
	feeProportionalMillionths: 1,
	cltvExpiryDelta: 80
};
const TERMS: AssetForwardingTerms = {
	feeBaseMsat: 2000,
	feeProportionalMillionths: 100,
	cltvExpiryDelta: 50
};
const asset = { assetId: FUNDED_ASSET };

const refused = async (pending: Promise<unknown>): Promise<string> => {
	try {
		await pending;
	} catch (error) {
		return `${(error as { code?: string }).code}: ${(error as Error).message}`;
	}
	return 'answered';
};
/** The reply of the terms page to `request`: its header, then `terms` as the wire sizes them. */
const reply = (
	header: Buffer,
	terms?: AssetForwardingTerms,
	kind = 2,
	extra = 0
): Buffer => {
	const page = Buffer.alloc(terms ? 27 + extra : 17);
	header.copy(page, 0, 0, 17);
	page[0] = kind;
	if (terms) {
		page.writeUInt32BE(terms.feeBaseMsat, 17);
		page.writeUInt32BE(terms.feeProportionalMillionths, 21);
		page.writeUInt16BE(terms.cltvExpiryDelta, 25);
	}
	return page;
};
const policyOf = (terms?: AssetForwardingTerms): PrimaryPricePolicy =>
	livePrimaryPolicy({
		assets: [
			{
				asset: { assetId: Buffer.alloc(32, 0x1a) },
				rate: (): rfq.FixedPoint => ({ coefficient: 100_000_000n, scale: 0 }),
				spreadPpm: 0,
				maxUnitsOut: 10n,
				maxUnitsIn: 10n
			}
		],
		...(terms ? { forwardingTerms: terms } : {})
	});

/** A wallet and a primary's discovery, relayed, the primary with the opt-in unless `profile` is false. */
const pagePair = (
	policy: PrimaryPricePolicy | undefined,
	profile = true
): {
	wallet: Started;
	provider: FakeNode;
	responder: PeerAssetDiscovery;
	sent: ReturnType<typeof relayDiscovery>;
	ask: (payload: Buffer) => void;
} => {
	const wallet = startedService([{ pubkey: P, remoteInit: {} }]);
	const provider = fakeNode([{ pubkey: W, remoteInit: {} }]);
	const responder = new PeerAssetDiscovery(
		provider as unknown as IAssetNode,
		policy,
		() => true,
		profile
	);
	const sent = relayDiscovery(
		{ node: wallet.node, key: W },
		{ node: provider, key: P }
	);
	return {
		wallet,
		provider,
		responder,
		sent,
		ask: (payload): void =>
			provider.emit('raw-custom-message', {
				peerPubkey: W,
				type: REQUEST,
				payload
			})
	};
};
/** The wallet's terms requests, answered by `answer` from the requests' headers. */
const scripted = (
	made: Started,
	answer: (header: Buffer) => Buffer | undefined
): Buffer[] => {
	const asked: Buffer[] = [];
	const other = made.node.sendRawCustomMessage as (
		peer: string,
		type: number,
		payload: Buffer
	) => void;
	made.node.sendRawCustomMessage = (
		peer: string,
		type: number,
		payload: Buffer
	): void => {
		if (type !== REQUEST) return other(peer, type, payload);
		if (payload[0] !== 2) return;
		asked.push(Buffer.from(payload));
		const page = answer(payload.subarray(0, 17));
		if (page)
			setImmediate(() =>
				made.node.emit('raw-custom-message', {
					peerPubkey: peer,
					type: RESPONSE,
					payload: page
				})
			);
	};
	return asked;
};
/** The one hop of an invoice's hint, its terms only. */
const hintOf = (bolt11: string): AssetForwardingTerms => {
	const hop = native.invoice.decode(bolt11).routingHints![0][0];
	return {
		feeBaseMsat: hop.feeBaseMsat,
		feeProportionalMillionths: hop.feeProportionalMillionths,
		cltvExpiryDelta: hop.cltvExpiryDelta
	};
};
/** A wallet with a channel of the profile with KEY whose peer side holds 60 units, and a quoting peer. */
const receiving = (): {
	made: Started;
	errors: unknown[];
	invoice: () => Promise<string>;
} => {
	const made = startedService();
	profileChannelWith(made, {
		assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
	});
	quotingPeer(made);
	const errors: unknown[] = [];
	(
		innards(made.service).payments as unknown as {
			options: Record<string, unknown>;
		}
	).options.onError = (error: unknown): number => errors.push(error);
	return {
		made,
		errors,
		invoice: async (): Promise<string> => {
			const quote = await made.service.quoteInvoice({ asset, amount: 30n });
			return (await made.service.createInvoice({ quoteId: quote.quoteId }))
				.bolt11;
		}
	};
};

describe('the forwarding terms page of the discovery message', () => {
	let undo: () => void;
	const closing: (() => void)[] = [];
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => {
		for (const close of closing.splice(0)) close();
		closePrimaries();
	});
	const track = <T extends ReturnType<typeof pagePair>>(made: T): T => {
		closing.push(() => {
			made.wallet.host.close();
			made.responder.close();
		});
		return made;
	};

	it('TP1: asks with kind 2 and a fresh token in 17 bytes, and a primary with the opt-in answers its forwardingTerms in 27, the delta at least 40', async () => {
		const made = track(pagePair(policyOf(TERMS)));
		expect(await made.wallet.service.peerForwardingTerms(OTHER)).to.deep.equal(
			TERMS
		);
		expect(made.sent.ab).to.have.length(1);
		const request = made.sent.ab[0];
		expect(request.type).to.equal(REQUEST);
		expect(request.payload).to.have.length(17);
		expect(request.payload[0]).to.equal(2);
		expect(made.sent.ba).to.deep.equal([
			{
				type: RESPONSE,
				payload: Buffer.concat([
					request.payload,
					Buffer.from('000007d0' + '00000064' + '0032', 'hex')
				])
			}
		]);
		const low = track(pagePair(policyOf({ ...TERMS, cltvExpiryDelta: 30 })));
		expect(
			(await low.wallet.service.peerForwardingTerms(OTHER))!.cltvExpiryDelta
		).to.equal(40);
		expect(low.sent.ba[0].payload.subarray(25).toString('hex')).to.equal(
			'0028'
		);
	});

	it('TP1: a primary host made with the opt-in answers the terms it was started with, through its own service', async function () {
		if (!paymentsSurface()) return this.skip();
		const host = spliceHost({ forwards: true, fixedOutputFees: {} });
		const provider = fakeNode([{ pubkey: W, remoteInit: {} }]);
		host.attachment.bind(provider);
		const primary = host.start(fakeWallet(), {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('not reached in this test');
			},
			forwarding: true,
			primary: { assets: [], forwardingTerms: TERMS }
		});
		const wallet = startedService([{ pubkey: P, remoteInit: {} }]);
		closing.push(() => {
			wallet.host.close();
			primary.close();
			host.close();
		});
		relayDiscovery({ node: wallet.node, key: W }, { node: provider, key: P });
		expect(await wallet.service.peerForwardingTerms(OTHER)).to.deep.equal(
			TERMS
		);
	});

	it('TP2: answers no terms in 17 bytes from an ordinary wallet and from a primary that states none', async () => {
		for (const policy of [undefined, policyOf()]) {
			const made = track(pagePair(policy));
			expect(await made.wallet.service.peerForwardingTerms(OTHER)).to.equal(
				undefined
			);
			expect(made.sent.ba).to.deep.equal([
				{ type: RESPONSE, payload: made.sent.ab[0].payload }
			]);
		}
	});

	it('TP3 (N3): drops a terms request without the opt-in, and one of any length but 17 with it, and answers the asset list byte for byte either way', async () => {
		const header = Buffer.concat([Buffer.of(2), Buffer.alloc(16, 0x3c)]);
		const off = track(pagePair(policyOf(TERMS), false));
		off.ask(header);
		const on = track(pagePair(policyOf(TERMS)));
		for (const length of [16, 18, 49])
			on.ask(
				Buffer.concat([header, Buffer.alloc(32, 0x3d)]).subarray(0, length)
			);
		await new Promise((resolve) => setImmediate(resolve));
		expect(off.sent.ba).to.deep.equal([]);
		expect(on.sent.ba).to.deep.equal([]);
		const list = Buffer.concat([Buffer.of(1), Buffer.alloc(16, 0x3e)]);
		off.ask(list);
		on.ask(list);
		expect(off.sent.ba).to.deep.equal(on.sent.ba);
		expect(on.sent.ba).to.deep.equal([
			{ type: RESPONSE, payload: Buffer.concat([list, Buffer.alloc(32, 0x1a)]) }
		]);
	});

	it('TP4: reads 27 bytes and more, refuses 18 to 26 and a reply of another kind, clamps the delta to 40, ignores another token, and refuses as the asset list does', async () => {
		const made = startedService([{ pubkey: P, remoteInit: {} }]);
		closing.push(() => made.host.close());
		let answer: (header: Buffer) => Buffer | undefined = () => undefined;
		const asked = scripted(made, (header) => answer(header));
		const read = (): Promise<string> =>
			made.service.peerForwardingTerms(OTHER).then(
				(terms) => JSON.stringify(terms) ?? 'none',
				(error) =>
					`${(error as { code?: string }).code}: ${(error as Error).message}`
			);
		const cases: [(header: Buffer) => Buffer, string][] = [
			[(h): Buffer => reply(h, TERMS), JSON.stringify(TERMS)],
			[(h): Buffer => reply(h, TERMS, 2, 3), JSON.stringify(TERMS)],
			[(h): Buffer => reply(h), 'none'],
			[(h): Buffer => reply(h, TERMS).subarray(0, 18), T3],
			[(h): Buffer => reply(h, TERMS).subarray(0, 26), T3],
			[(h): Buffer => reply(h, undefined, 1), T3],
			[(h): Buffer => reply(h, TERMS, 1), T3],
			[
				(h): Buffer => reply(h, { ...TERMS, cltvExpiryDelta: 0 }),
				JSON.stringify({ ...TERMS, cltvExpiryDelta: 40 })
			],
			[
				(h): Buffer => reply(h, { ...TERMS, cltvExpiryDelta: 39 }),
				JSON.stringify({ ...TERMS, cltvExpiryDelta: 40 })
			]
		];
		for (const [page, want] of cases) {
			answer = page;
			expect(await read(), want).to.equal(want);
		}
		// Two reads at once send one request and share its answer.
		answer = (h): Buffer => reply(h, TERMS);
		const before = asked.length;
		expect(await Promise.all([read(), read()])).to.deep.equal([
			JSON.stringify(TERMS),
			JSON.stringify(TERMS)
		]);
		expect(asked.length - before).to.equal(1);
		// Another token is no answer: the read waits out its two seconds.
		answer = (h): Buffer =>
			reply(Buffer.concat([h.subarray(0, 1), Buffer.alloc(16, 0x99)]), TERMS);
		mock.timers.enable({ apis: ['setTimeout'] });
		try {
			const late = read();
			await new Promise((resolve) => setImmediate(resolve));
			mock.timers.tick(1_999);
			mock.timers.tick(1);
			expect(await late).to.equal(T2);
		} finally {
			mock.timers.reset();
		}
		expect(
			await refused(made.service.peerForwardingTerms('x' as never))
		).to.equal(
			'ERR_BEIGNET_LN_INVALID: ERR_BEIGNET_LN_INVALID: expected a compressed peer public key'
		);
		const sent = asked.length;
		made.node.peers = [];
		expect(await refused(made.service.peerForwardingTerms(OTHER))).to.equal(
			'ERR_BEIGNET_LN_PEER_OFFLINE: ERR_BEIGNET_LN_PEER_OFFLINE: the peer is not connected'
		);
		expect(asked.length).to.equal(sent);
		made.node.peers = [{ pubkey: P, remoteInit: {} }];
		// With eight asset list reads waiting, a terms read is still sent.
		const lists = Array.from({ length: 8 }, () =>
			refused(made.service.listPeerAssetIds(OTHER))
		);
		answer = (): undefined => undefined;
		const waiting = refused(made.service.peerForwardingTerms(OTHER));
		expect(asked.length).to.equal(sent + 1);
		made.service.close();
		expect(await waiting).to.match(/^ERR_BEIGNET_LN_NOT_READY: /);
		expect(await Promise.all(lists)).to.have.length(8);
		expect(await refused(made.service.peerForwardingTerms(OTHER))).to.match(
			/^ERR_BEIGNET_LN_NOT_READY: /
		);
	});

	it("TP4: an asset list read refuses a reply of the terms page's kind to its own token", async () => {
		const made = startedService([{ pubkey: P, remoteInit: {} }]);
		closing.push(() => made.host.close());
		made.node.sendRawCustomMessage = (
			peer: string,
			type: number,
			payload: Buffer
		): void => {
			if (type !== REQUEST || payload[0] !== 1) return;
			// The header alone, as a terms page that states none.
			const page = reply(payload.subarray(0, 17));
			setImmediate(() =>
				made.node.emit('raw-custom-message', {
					peerPubkey: peer,
					type: RESPONSE,
					payload: page
				})
			);
		};
		expect(await refused(made.service.listPeerAssetIds(OTHER))).to.equal(
			'ERR_BEIGNET_LN_INVALID: ERR_BEIGNET_LN_INVALID: invalid peer asset list page'
		);
	});

	it("TP5: names the page's terms in the hint of an invoice over a profile channel, the delta at least 40, and lnd's defaults for none, or the last terms read when a read is refused", async () => {
		const { made, errors, invoice } = receiving();
		closing.push(() => made.host.close());
		let answer: (header: Buffer) => Buffer | undefined = (h) =>
			reply(h, TERMS).subarray(0, 18);
		const asked = scripted(made, (header) => answer(header));
		// Refused, with nothing read before: lnd's defaults, the refusal said once.
		expect(hintOf(await invoice())).to.deep.equal(LND);
		expect(errors.map((e) => (e as Error).message)).to.deep.equal([
			T3.slice('ERR_BEIGNET_LN_INVALID: '.length)
		]);
		answer = (h): Buffer => reply(h);
		expect(hintOf(await invoice())).to.deep.equal(LND);
		answer = (h): Buffer => reply(h, { ...TERMS, cltvExpiryDelta: 30 });
		expect(hintOf(await invoice())).to.deep.equal({
			...TERMS,
			cltvExpiryDelta: 40
		});
		answer = (h): Buffer => reply(h, TERMS).subarray(0, 18);
		expect(hintOf(await invoice())).to.deep.equal({
			...TERMS,
			cltvExpiryDelta: 40
		});
		expect(errors).to.have.length(2);
		expect(asked).to.have.length(4);
	});

	it('TP6: names each field the larger of the overlay channel’s terms and the page’s with channels of both kinds, and reads no page for an overlay-only invoice (N3)', async () => {
		const overlayTerms = {
			feeBaseMsat: 500,
			feeProportionalMillionths: 300,
			cltvExpiryDelta: 100
		};
		const both = receiving();
		closing.push(() => both.made.host.close());
		const channel = fakeChannel(0x41, W, 'NORMAL', 0n);
		channel.state.remoteForwardingPolicy = overlayTerms;
		both.made.node.channels.push(channel);
		scripted(both.made, (h) => reply(h, TERMS));
		expect(hintOf(await both.invoice())).to.deep.equal({
			feeBaseMsat: 2000,
			feeProportionalMillionths: 300,
			cltvExpiryDelta: 100
		});
		const made = startedService();
		closing.push(() => made.host.close());
		const only = fakeChannel(0x41, W, 'NORMAL', 0n);
		only.state.remoteForwardingPolicy = overlayTerms;
		made.node.channels.push(only);
		quotingPeer(made);
		const asked = scripted(made, (h) => reply(h, TERMS));
		const quote = await made.service.quoteInvoice({ asset, amount: 30n });
		expect(
			hintOf(
				(await made.service.createInvoice({ quoteId: quote.quoteId })).bolt11
			)
		).to.deep.equal(overlayTerms);
		expect(asked).to.deep.equal([]);
	});

	it('TP7: refuses forwardingTerms that are not whole fees within a u32 and a delta from 1 within a u16, and copies them once at start', async () => {
		const payments = profilePrimary().payments;
		const price = (forwardingTerms: unknown): string => {
			try {
				primaryNodePrice(
					payments,
					livePrimaryPolicy({ assets: [], forwardingTerms } as never)
				);
				return 'taken';
			} catch (error) {
				return `${(error as { code?: string }).code}: ${(error as Error).message}`;
			}
		};
		for (const bad of [
			null,
			{ ...TERMS, feeBaseMsat: -1 },
			{ ...TERMS, feeBaseMsat: 4_294_967_296 },
			{ ...TERMS, feeBaseMsat: 1.5 },
			{ ...TERMS, feeBaseMsat: '1' },
			{ ...TERMS, feeProportionalMillionths: Number.NaN },
			{ ...TERMS, feeProportionalMillionths: 4_294_967_296 },
			{ ...TERMS, cltvExpiryDelta: 0 },
			{ ...TERMS, cltvExpiryDelta: 65_536 },
			{ feeBaseMsat: 1, feeProportionalMillionths: 1 }
		])
			expect(price(bad), JSON.stringify(bad)).to.equal(T4);
		for (const good of [
			undefined,
			{ feeBaseMsat: 0, feeProportionalMillionths: 0, cltvExpiryDelta: 1 },
			{
				feeBaseMsat: 4_294_967_295,
				feeProportionalMillionths: 4_294_967_295,
				cltvExpiryDelta: 65_535
			}
		])
			expect(price(good)).to.equal('taken');
		// Read once: a later change to the application's object reaches no page.
		const configured = { assets: [], forwardingTerms: { ...TERMS } };
		const live = livePrimaryPolicy(configured);
		configured.forwardingTerms.feeBaseMsat = 1;
		configured.forwardingTerms = { ...TERMS, cltvExpiryDelta: 99 };
		expect(live.forwardingTerms).to.deep.equal(TERMS);
		expect(Object.isFrozen(live.forwardingTerms)).to.equal(true);
		const made = track(pagePair(live));
		expect(await made.wallet.service.peerForwardingTerms(OTHER)).to.deep.equal(
			TERMS
		);
	});

	it("TP8: says at start that the terms a primary states are below the node's own policy, field by field, and never refuses", function () {
		const raw = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
		const node = (
			policies: (Record<string, unknown> | null)[]
		): Pick<
			IAssetNode,
			'listChannels' | 'getRawChannel' | 'getChannelPolicy'
		> => ({
			listChannels: () =>
				[...raw, Buffer.alloc(32, 3)].map((channelId) => ({
					channelId
				})) as never,
			getRawChannel: (id: Buffer) =>
				raw.some((c) => c.equals(id)) ? ({} as never) : null,
			getChannelPolicy: (id: Buffer) => (policies[id[0] - 1] ?? null) as never
		});
		const node2000 = {
			feeBaseMsat: 2000,
			feeProportionalMillionths: 100,
			cltvExpiryDelta: 50,
			source: 'default'
		};
		const below = (field: string, stated: number, own: number): string =>
			`the forwarding terms this primary states are below the node's: ${field} ${stated} under ${own}; its wallets' asset invoices over the profile would be refused`;
		expect(
			forwardingTermsBelow(node([node2000, null]), {
				...TERMS,
				feeBaseMsat: 1000
			})
		).to.deep.equal([below('feeBaseMsat', 1000, 2000)]);
		expect(forwardingTermsBelow(node([node2000]), undefined)).to.deep.equal([
			below('feeBaseMsat', 1000, 2000),
			below('feeProportionalMillionths', 1, 100)
		]);
		// A lease lowers the fees one channel shows: the highest counts,
		// listed first or last.
		for (const policies of [
			[{ ...node2000, feeBaseMsat: 500 }, node2000],
			[node2000, { ...node2000, feeBaseMsat: 500 }]
		])
			expect(
				forwardingTermsBelow(node(policies), { ...TERMS, feeBaseMsat: 1500 })
			).to.deep.equal([below('feeBaseMsat', 1500, 2000)]);
		for (const quiet of [
			forwardingTermsBelow(node([node2000]), TERMS),
			forwardingTermsBelow(node([node2000]), {
				feeBaseMsat: 3000,
				feeProportionalMillionths: 200,
				cltvExpiryDelta: 60
			}),
			forwardingTermsBelow(
				node([{ ...node2000, feeBaseMsat: 9000, source: 'override' }]),
				TERMS
			),
			forwardingTermsBelow(node([null, null]), undefined),
			forwardingTermsBelow(
				{ ...node([node2000]), getChannelPolicy: undefined },
				undefined
			)
		])
			expect(quiet).to.deep.equal([]);
		if (!paymentsSurface()) return this.skip();
		const errors: unknown[] = [];
		const host = spliceHost({
			forwards: true,
			fixedOutputFees: {},
			onError: (error): number => errors.push(error)
		});
		const bound = fakeNode();
		bound.channels.push(fakeOrdinaryChannel(0x21, W));
		(bound as unknown as Record<string, unknown>).getChannelPolicy =
			(): unknown => node2000;
		host.attachment.bind(bound);
		const service = host.start(fakeWallet(), {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('not reached in this test');
			},
			forwarding: true,
			primary: { assets: [], forwardingTerms: { ...TERMS, feeBaseMsat: 1000 } }
		});
		try {
			expect(errors.map((e) => (e as Error).message)).to.deep.equal([
				'ERR_BEIGNET_LN_INVALID: ' + below('feeBaseMsat', 1000, 2000)
			]);
		} finally {
			service.close();
			host.close();
		}
	});

	it('N3: a primary host made without the opt-in drops the terms page and checks no terms at start, whatever it states and its node charges', async () => {
		const errors: unknown[] = [];
		const host = createAssetLightningHost({
			store: lightningStore(fakeBackend()),
			hrp: 'taprt',
			fixedOutputFees: {},
			forwards: true,
			onError: (error): number => errors.push(error)
		});
		const provider = fakeNode([{ pubkey: W, remoteInit: {} }]);
		provider.channels.push(fakeOrdinaryChannel(0x21, W));
		(provider as unknown as Record<string, unknown>).getChannelPolicy =
			(): unknown => ({
				feeBaseMsat: 2000,
				feeProportionalMillionths: 100,
				cltvExpiryDelta: 50,
				source: 'default'
			});
		host.attachment.bind(provider);
		const service = host.start(fakeWallet(), {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('not reached in this test');
			},
			forwarding: true,
			primary: { assets: [], forwardingTerms: { ...TERMS, feeBaseMsat: 1000 } }
		});
		const sent: { type: number; payload: Buffer }[] = [];
		provider.sendRawCustomMessage = (
			_peer: string,
			type: number,
			payload: Buffer
		): void => {
			sent.push({ type, payload: Buffer.from(payload) });
		};
		const ask = (payload: Buffer): void =>
			provider.emit('raw-custom-message', {
				peerPubkey: W,
				type: REQUEST,
				payload
			});
		try {
			expect(errors).to.deep.equal([]);
			ask(Buffer.concat([Buffer.of(2), Buffer.alloc(16, 0x3c)]));
			await new Promise((resolve) => setImmediate(resolve));
			expect(sent).to.deep.equal([]);
			const list = Buffer.concat([Buffer.of(1), Buffer.alloc(16, 0x3e)]);
			ask(list);
			expect(sent).to.deep.equal([{ type: RESPONSE, payload: list }]);
		} finally {
			service.close();
			host.close();
		}
	});
});
