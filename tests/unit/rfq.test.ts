import { expect } from 'chai';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { rfq, TapError } from '../../src';
import mathFixtures from '../fixtures/rfq/math-go.json';
import {
	decodeTlvStream,
	encodeTlvStreamSorted,
	EncodingErrorCode,
	u8,
	u64,
	U64_MAX
} from '../../src/encoding';

const now = 1_800_000_000n;
const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const otherPeer = Buffer.from(
	'0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const asset = { assetId: Buffer.alloc(32, 0xbb) };
const btc = { assetId: Buffer.alloc(32) };
const request = (sell = false): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, 0xaa),
	transferType: sell
		? rfq.TransferType.PayInvoice
		: rfq.TransferType.ReceivePayment,
	expiry: now + 600n,
	inAsset: sell ? btc : asset,
	outAsset: sell ? asset : btc,
	maxInAsset: 50_000n
});
const accept = (sell = false): rfq.QuoteAccept => ({
	version: 1,
	id: Buffer.alloc(32, 0xaa),
	expiry: now + 300n,
	signature: Buffer.alloc(64),
	inAssetRate: sell ? { ...rfq.BTC_RATE } : { coefficient: 42_000n, scale: 0 },
	outAssetRate: sell ? { coefficient: 42_000n, scale: 0 } : { ...rfq.BTC_RATE }
});
const throwsCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (error) {
		expect(error).to.be.instanceOf(TapError);
		expect((error as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};
const fixture = (name: string): Buffer =>
	readFileSync(join(__dirname, '../fixtures/rfq', name));
const mutateTlv = (payload: Buffer, type: bigint, value?: Buffer): Buffer => {
	const rows = decodeTlvStream(payload).filter((row) => row.type !== type);
	if (value !== undefined) rows.push({ type, value });
	return encodeTlvStreamSorted(rows);
};

describe('RFQ pinned wire compatibility', () => {
	const checksums = {
		request: 'ad6134280d719ef53f2dd5b05aff0dc17ddf43bc6f75f06477843f9f5b67471f',
		accept: 'bd7c42f17c30e0668a18a3977a69881b6a6957dcd797179560a393f34a86a5d1',
		reject: 'f6754a798bd7655e7cdcb5a6bbf4f27c96cea1f826d0c9762ead501d8f277c16'
	};
	for (const name of ['request', 'accept', 'reject'] as const) {
		it(`matches pinned Go ${name} bytes without modifying its fixture`, () => {
			const raw = fixture(`${name}.hex`);
			expect(createHash('sha256').update(raw).digest('hex')).to.equal(
				checksums[name]
			);
			const wire = Buffer.from(raw.toString(), 'hex');
			const encoded =
				name === 'request'
					? rfq.encodeRequest(rfq.decodeRequest(wire))
					: name === 'accept'
						? rfq.encodeAccept(rfq.decodeAccept(wire))
						: rfq.encodeReject(rfq.decodeReject(wire));
			expect(encoded.equals(wire)).to.equal(true);
		});
	}

	it('writes the two requests a wallet makes as the pinned upstream reads them', () => {
		// The last eight bytes of an ID are a channel alias in lnd's range.
		const id = Buffer.concat([
			Buffer.alloc(24, 0xab),
			Buffer.from('f424000000010002', 'hex')
		]);
		expect(rfq.isQuoteIdAlias(id)).to.equal(true);
		const group = Buffer.from(
			'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
			'hex'
		);
		const bitcoin = { assetId: Buffer.alloc(32) };
		const head = `000101${'0220'}${id.toString('hex')}`;
		// To be paid 500 units of a group, all of them or none: type 4 is 2
		// (receive), 6 the expiry, 11 the group key the units come in as, 13
		// the all-zero ID of bitcoin going out, 16 the most and 23 the least
		// units, 31 fill-or-kill.
		const buy = rfq.encodeRequest({
			version: 1,
			id,
			transferType: rfq.TransferType.ReceivePayment,
			expiry: 1_800_000_600n,
			inAsset: { groupKey: group },
			outAsset: bitcoin,
			maxInAsset: 500n,
			minInAsset: 500n,
			executionPolicy: rfq.ExecutionPolicy.FillOrKill
		});
		expect(buy.toString('hex')).to.equal(
			`${head}040102${'0608000000006b49d458'}0b21${group.toString('hex')}0d20${'00'.repeat(
				32
			)}100800000000000001f4170800000000000001f41f0101`
		);
		// To pay 25,000 sats out of units of that group, all or none: type
		// 4 is 1 (pay), 9 bitcoin coming in at the peer, 15 the group key
		// the units go out as, 16 the most and 25 the least millisatoshis.
		const sell = rfq.encodeRequest({
			version: 1,
			id,
			transferType: rfq.TransferType.PayInvoice,
			expiry: 1_800_000_060n,
			inAsset: bitcoin,
			outAsset: { groupKey: group },
			maxInAsset: 25_000_000n,
			minOutAsset: 25_000_000n,
			executionPolicy: rfq.ExecutionPolicy.FillOrKill
		});
		expect(sell.toString('hex')).to.equal(
			`${head}040101${'0608000000006b49d23c'}0920${'00'.repeat(
				32
			)}0f21${group.toString('hex')}100800000000017d7840190800000000017d78401f0101`
		);
		for (const wire of [buy, sell])
			rfq.validateQuoteRequest(rfq.decodeRequest(wire), 1_800_000_000n);
	});

	it('preserves optional fields, group keys and unknown odd TLVs', () => {
		const req = request();
		req.inAsset = { groupKey: peer };
		req.minInAsset = 12n;
		req.inAssetRateHint = {
			coefficient: 123456789012345678901234567890n,
			scale: 18
		};
		req.assetRateLimit = { coefficient: 4200000n, scale: 2 };
		req.executionPolicy = rfq.ExecutionPolicy.FillOrKill;
		req.oracleMetadata = Buffer.from('{"customer":"test"}');
		req.unknownOddTypes = [{ type: 33n, value: Buffer.from('future') }];
		const wire = rfq.encodeRequest(req);
		expect(rfq.encodeRequest(rfq.decodeRequest(wire)).equals(wire)).to.equal(
			true
		);
		expect(rfq.decodeRequest(wire).inAsset).to.deep.equal({ groupKey: peer });
	});

	it('preserves unknown reject codes and non-UTF8 error bytes', () => {
		const wire = rfq.encodeReject({
			version: 1,
			id: request().id,
			code: 255,
			message: Buffer.from([0xff, 0xfe])
		});
		expect(rfq.encodeReject(rfq.decodeReject(wire)).equals(wire)).to.equal(
			true
		);
	});

	it('uses the upstream message type numbers and SCID byte order', () => {
		expect([
			rfq.RFQ_REQUEST_TYPE,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.RFQ_REJECT_TYPE
		]).to.deep.equal([52884, 52885, 52886]);
		const id = Buffer.alloc(32);
		id.writeBigUInt64BE(0x0102030405060708n, 24);
		expect(rfq.quoteIdToScid(id)).to.equal(0x0102030405060708n);
	});
});

describe('RFQ malformed messages', () => {
	for (const [name, wire, decode, required] of [
		[
			'request',
			rfq.encodeRequest(request()),
			rfq.decodeRequest,
			[0n, 2n, 4n, 6n, 16n]
		],
		[
			'accept',
			rfq.encodeAccept(accept()),
			rfq.decodeAccept,
			[0n, 2n, 4n, 6n, 8n, 10n]
		],
		[
			'reject',
			rfq.encodeReject({
				version: 1,
				id: request().id,
				code: 1,
				message: Buffer.alloc(0)
			}),
			rfq.decodeReject,
			[0n, 2n, 5n]
		]
	] as const) {
		it(`rejects every truncated ${name} frame`, () => {
			for (let i = 0; i < wire.length; i++)
				expect(() => decode(wire.subarray(0, i))).to.throw(TapError);
		});
		it(`rejects missing required ${name} records`, () => {
			for (const type of required)
				throwsCode(
					() => decode(mutateTlv(wire, type)),
					rfq.RfqErrorCode.InvalidMessage
				);
		});
		it(`rejects unknown even ${name} records`, () => {
			throwsCode(
				() => decode(mutateTlv(wire, 100n, Buffer.alloc(0))),
				EncodingErrorCode.TlvUnknownEvenType
			);
		});
		it(`rejects unsupported ${name} version`, () => {
			throwsCode(
				() => decode(mutateTlv(wire, 0n, u8(2))),
				rfq.RfqErrorCode.UnsupportedVersion
			);
		});
	}

	it('rejects duplicate records and wrong fixed field lengths', () => {
		const wire = rfq.encodeRequest(request());
		throwsCode(
			() =>
				rfq.decodeRequest(
					Buffer.concat([wire, Buffer.from('1b001b00', 'hex')])
				),
			EncodingErrorCode.TlvDuplicateType
		);
		throwsCode(
			() => rfq.decodeRequest(mutateTlv(wire, 2n, Buffer.alloc(31))),
			EncodingErrorCode.InvalidLength
		);
		throwsCode(
			() => rfq.decodeRequest(mutateTlv(wire, 16n, Buffer.alloc(7))),
			EncodingErrorCode.InvalidLength
		);
		throwsCode(
			() =>
				rfq.decodeAccept(
					mutateTlv(rfq.encodeAccept(accept()), 6n, Buffer.alloc(63))
				),
			EncodingErrorCode.InvalidLength
		);
	});

	it('rejects ambiguous asset specifiers and invalid keys', () => {
		const wire = rfq.encodeRequest(request());
		throwsCode(
			() => rfq.decodeRequest(mutateTlv(wire, 11n, peer)),
			rfq.RfqErrorCode.InvalidMessage
		);
		throwsCode(
			() => rfq.decodeRequest(mutateTlv(wire, 9n)),
			rfq.RfqErrorCode.InvalidMessage
		);
		expect(() =>
			rfq.encodeRequest({
				...request(),
				inAsset: { groupKey: Buffer.alloc(33) }
			})
		).to.throw(TapError);
	});

	it('bounds oracle metadata and the complete transport payload', () => {
		const req = {
			...request(),
			oracleMetadata: Buffer.alloc(rfq.MAX_ORACLE_METADATA)
		};
		expect(
			rfq.decodeRequest(rfq.encodeRequest(req)).oracleMetadata!.length
		).to.equal(rfq.MAX_ORACLE_METADATA);
		throwsCode(
			() =>
				rfq.encodeRequest({
					...req,
					oracleMetadata: Buffer.alloc(rfq.MAX_ORACLE_METADATA + 1)
				}),
			rfq.RfqErrorCode.InvalidMessage
		);
		throwsCode(
			() => rfq.decodeRequest(Buffer.alloc(rfq.MAX_RFQ_PAYLOAD + 1)),
			rfq.RfqErrorCode.InvalidMessage
		);
		throwsCode(
			() =>
				rfq.encodeRequest({
					...request(),
					unknownOddTypes: [
						{ type: 33n, value: Buffer.alloc(rfq.MAX_RFQ_PAYLOAD) }
					]
				}),
			rfq.RfqErrorCode.InvalidMessage
		);
	});

	it('rejects known or even records supplied as extensions', () => {
		for (const type of [9n, 100n])
			throwsCode(
				() =>
					rfq.encodeRequest({
						...request(),
						unknownOddTypes: [{ type, value: Buffer.alloc(0) }]
					}),
				rfq.RfqErrorCode.InvalidMessage
			);
	});
});

describe('RFQ fixed-point arithmetic', () => {
	for (const row of mathFixtures) {
		it(`matches Go conversions for ${row.amount} at ${row.rate_coefficient}/${row.rate_scale}`, () => {
			const rate = {
				coefficient: BigInt(row.rate_coefficient),
				scale: row.rate_scale
			};
			expect(rfq.milliSatoshiToUnits(BigInt(row.amount), rate)).to.deep.equal({
				coefficient: BigInt(row.units_coefficient),
				scale: row.units_scale
			});
			const convert = (): bigint =>
				rfq.unitsToMilliSatoshi(
					{ coefficient: BigInt(row.amount), scale: 0 },
					rate
				);
			if (row.overflow) throwsCode(convert, rfq.RfqErrorCode.Overflow);
			else expect(convert()).to.equal(BigInt(row.msat));
		});
	}
	it('keeps integer precision beyond Number.MAX_SAFE_INTEGER', () => {
		const value = { coefficient: 9007199254740993123456789n, scale: 18 };
		expect(rfq.decodeFixedPoint(rfq.encodeFixedPoint(value))).to.deep.equal(
			value
		);
		expect(
			rfq.compareFixedPoint(
				{ coefficient: 42000n, scale: 0 },
				{ coefficient: 4200000n, scale: 2 }
			)
		).to.equal(0);
		expect(
			rfq.scaleFixedPoint({ coefficient: 12345n, scale: 2 }, 0)
		).to.deep.equal({ coefficient: 123n, scale: 0 });
	});

	it('preserves the upstream BTC placeholder bytes independently of conversion units', () => {
		expect(rfq.encodeFixedPoint(rfq.BTC_RATE).toString('hex')).to.equal(
			'09174876e800'
		);
		expect(rfq.MILLI_SATOSHIS_PER_BTC).to.equal(100000000000n);
	});

	it('rejects zero, negative, fractional-scale and overflowing rates or amounts', () => {
		const highScale = { coefficient: 1n, scale: 19 };
		expect(rfq.decodeFixedPoint(rfq.encodeFixedPoint(highScale))).to.deep.equal(
			highScale
		);
		throwsCode(
			() => rfq.milliSatoshiToUnits(1n, highScale),
			rfq.RfqErrorCode.InvalidRate
		);
		throwsCode(
			() => rfq.unitsToMilliSatoshi(highScale, { coefficient: 1n, scale: 0 }),
			rfq.RfqErrorCode.InvalidRate
		);
		for (const value of [
			{ coefficient: -1n, scale: 0 },
			{ coefficient: 1n, scale: -1 },
			{ coefficient: 1n, scale: 0.5 },
			{ coefficient: 1n, scale: 256 }
		])
			throwsCode(
				() => rfq.encodeFixedPoint(value),
				rfq.RfqErrorCode.InvalidRate
			);
		throwsCode(
			() => rfq.decodeFixedPoint(Buffer.alloc(0)),
			rfq.RfqErrorCode.InvalidMessage
		);
		throwsCode(
			() =>
				rfq.unitsToMilliSatoshi(
					{ coefficient: 1n, scale: 0 },
					{ coefficient: 0n, scale: 0 }
				),
			rfq.RfqErrorCode.InvalidRate
		);
		throwsCode(
			() =>
				rfq.unitsToMilliSatoshi(
					{ coefficient: U64_MAX, scale: 0 },
					{ coefficient: 1n, scale: 0 }
				),
			rfq.RfqErrorCode.Overflow
		);
		throwsCode(
			() => rfq.milliSatoshiToUnits(-1n, { coefficient: 1n, scale: 0 }),
			rfq.RfqErrorCode.Overflow
		);
	});
});

describe('RFQ peer-bound sessions', () => {
	it('generates IDs within the pinned alias range and bounds a broken random source', () => {
		const makeId = (height: number): Buffer => {
			const id = Buffer.alloc(32);
			id.writeBigUInt64BE(BigInt(height) << 40n, 24);
			return id;
		};
		const first = makeId(rfq.RFQ_ALIAS_START_HEIGHT);
		const last = makeId(rfq.RFQ_ALIAS_END_HEIGHT - 1);
		expect(rfq.isQuoteIdAlias(first)).to.equal(true);
		expect(rfq.isQuoteIdAlias(last)).to.equal(true);
		expect(rfq.isQuoteIdAlias(makeId(rfq.RFQ_ALIAS_START_HEIGHT - 1))).to.equal(
			false
		);
		expect(rfq.isQuoteIdAlias(makeId(rfq.RFQ_ALIAS_END_HEIGHT))).to.equal(
			false
		);
		let calls = 0;
		const generated = rfq.generateQuoteId((length) => {
			expect(length).to.equal(32);
			return ++calls === 2 ? first : Buffer.alloc(32);
		});
		expect(calls).to.equal(2);
		expect(generated.equals(first)).to.equal(true);
		first.fill(0);
		expect(rfq.isQuoteIdAlias(generated)).to.equal(true);
		throwsCode(
			() => rfq.generateQuoteId(() => Buffer.alloc(32), 2),
			rfq.RfqErrorCode.InvalidMessage
		);
		throwsCode(
			() => rfq.generateQuoteId(() => Buffer.alloc(31)),
			EncodingErrorCode.InvalidLength
		);
	});
	for (const sell of [false, true]) {
		it(`accepts a valid ${sell ? 'sell' : 'buy'} quote once`, () => {
			const session = new rfq.QuoteSession(peer, request(sell), now);
			const result = session.receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept(accept(sell)),
				now
			);
			expect(result.kind).to.equal('accepted');
			if (result.kind !== 'accepted') throw new Error('expected accepted');
			expect(result.assetRate).to.deep.equal({ coefficient: 42000n, scale: 0 });
			expect(result.maxAmount).to.equal(50000n);
			expect(session.isComplete).to.equal(true);
			throwsCode(
				() =>
					session.receive(
						peer,
						rfq.RFQ_ACCEPT_TYPE,
						rfq.encodeAccept(accept(sell)),
						now
					),
				rfq.RfqErrorCode.SessionComplete
			);
		});
	}

	it('rejects spoofed peers and IDs without consuming the session', () => {
		const session = new rfq.QuoteSession(peer, request(), now);
		throwsCode(
			() =>
				session.receive(
					otherPeer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept(accept()),
					now
				),
			rfq.RfqErrorCode.PeerMismatch
		);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({ ...accept(), id: Buffer.alloc(32) }),
					now
				),
			rfq.RfqErrorCode.SessionMismatch
		);
		expect(session.isComplete).to.equal(false);
		expect(
			session.receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept(accept()),
				now
			).kind
		).to.equal('accepted');
	});

	it('binds rejection to the same peer and request', () => {
		const session = new rfq.QuoteSession(peer, request(), now);
		const payload = rfq.encodeReject({
			version: 1,
			id: request().id,
			code: 1,
			message: Buffer.from('oracle unavailable')
		});
		throwsCode(
			() => session.receive(otherPeer, rfq.RFQ_REJECT_TYPE, payload, now),
			rfq.RfqErrorCode.PeerMismatch
		);
		expect(
			session.receive(peer, rfq.RFQ_REJECT_TYPE, payload, now).kind
		).to.equal('rejected');
		expect(session.isComplete).to.equal(true);
	});

	it('snapshots mutable input and returns a defensive request payload', () => {
		const req = request();
		const session = new rfq.QuoteSession(peer, req, now);
		req.id.fill(0);
		req.maxInAsset = 1n;
		session.payload.fill(0);
		expect(
			session.receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept(accept()),
				now
			).kind
		).to.equal('accepted');
	});

	it('rejects expired quotes and late responses, and uses a quote no longer than was asked for', () => {
		throwsCode(
			() => new rfq.QuoteSession(peer, { ...request(), expiry: now }, now),
			rfq.RfqErrorCode.Expired
		);
		const session = new rfq.QuoteSession(peer, request(), now);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({ ...accept(), expiry: now }),
					now
				),
			rfq.RfqErrorCode.Expired
		);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept(accept()),
					now + 600n
				),
			rfq.RfqErrorCode.Expired
		);
		// A peer may answer with the expiry of its own price, later than was
		// asked for, as the pinned upstream does. That is no refusal: the
		// quote is used until the expiry asked for and no longer.
		const later = new rfq.QuoteSession(peer, request(), now).receive(
			peer,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept({ ...accept(), expiry: now + 3600n }),
			now
		);
		expect(later.kind).to.equal('accepted');
		if (later.kind !== 'accepted') return;
		expect(later.accept.expiry).to.equal(request().expiry);
		expect(later.peerExpiry).to.equal(now + 3600n);
		// What is kept of it is taken again as it is.
		expect(
			new rfq.QuoteSession(peer, later.request, now).receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept(later.accept),
				now
			).kind
		).to.equal('accepted');
		// An answer within the lifetime asked for keeps its own expiry.
		const sooner = new rfq.QuoteSession(peer, request(), now).receive(
			peer,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept(accept()),
			now
		);
		if (sooner.kind !== 'accepted') return expect.fail('not accepted');
		expect(sooner.accept.expiry).to.equal(accept().expiry);
		expect(sooner.peerExpiry).to.equal(accept().expiry);
	});

	it('enforces minimum, maximum and fill-or-kill quantities', () => {
		const req = { ...request(), minInAsset: 10000n };
		for (const fill of [9999n, 50001n]) {
			const session = new rfq.QuoteSession(peer, req, now);
			throwsCode(
				() =>
					session.receive(
						peer,
						rfq.RFQ_ACCEPT_TYPE,
						rfq.encodeAccept({ ...accept(), maxInAsset: fill }),
						now
					),
				rfq.RfqErrorCode.Constraint
			);
		}
		const session = new rfq.QuoteSession(
			peer,
			{ ...req, executionPolicy: rfq.ExecutionPolicy.FillOrKill },
			now
		);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({ ...accept(), maxInAsset: 20000n }),
					now
				),
			rfq.RfqErrorCode.Constraint
		);
		expect(
			session.receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept({ ...accept(), maxInAsset: 0n }),
				now
			).kind
		).to.equal('accepted');
	});

	it('enforces opposite rate bounds for buy and sell', () => {
		for (const sell of [false, true]) {
			const req = {
				...request(sell),
				assetRateLimit: { coefficient: sell ? 41999n : 42001n, scale: 0 }
			};
			const session = new rfq.QuoteSession(peer, req, now);
			throwsCode(
				() =>
					session.receive(
						peer,
						rfq.RFQ_ACCEPT_TYPE,
						rfq.encodeAccept(accept(sell)),
						now
					),
				rfq.RfqErrorCode.Constraint
			);
		}
	});

	it('rejects zero rates, fabricated BTC rates and untransportable constrained fills', () => {
		const session = new rfq.QuoteSession(peer, request(), now);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({
						...accept(),
						inAssetRate: { coefficient: 0n, scale: 0 }
					}),
					now
				),
			rfq.RfqErrorCode.InvalidRate
		);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({
						...accept(),
						outAssetRate: { coefficient: 1n, scale: 0 }
					}),
					now
				),
			rfq.RfqErrorCode.Constraint
		);
		const req = { ...request(true), minOutAsset: 1n };
		throwsCode(
			() =>
				new rfq.QuoteSession(peer, req, now).receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept(accept(true)),
					now
				),
			rfq.RfqErrorCode.Constraint
		);
	});

	it('rejects unsupported directions and contradictory constraints before sending', () => {
		for (const req of [
			{ ...request(), transferType: rfq.TransferType.Unspecified },
			{ ...request(), inAsset: btc },
			{ ...request(), outAsset: asset },
			{ ...request(), minInAsset: 50001n },
			{ ...request(), maxInAsset: 0n },
			{ ...request(), minOutAsset: 1n },
			{ ...request(), executionPolicy: 2 }
		])
			throwsCode(
				() => new rfq.QuoteSession(peer, req, now),
				rfq.RfqErrorCode.Constraint
			);
	});

	it('decodes historical expiry without treating it as a live quote', () => {
		const wire = mutateTlv(rfq.encodeRequest(request()), 6n, u64(1n));
		expect(rfq.decodeRequest(wire).expiry).to.equal(1n);
		throwsCode(
			() => new rfq.QuoteSession(peer, rfq.decodeRequest(wire), now),
			rfq.RfqErrorCode.Expired
		);
	});
});

describe('RFQ guards on the caller side', () => {
	it('refuses an attempt limit that is not a count, and a request whose asset is ambiguous', () => {
		for (const attempts of [0, 1.5, 10_000_001])
			throwsCode(
				() => rfq.generateQuoteId(() => Buffer.alloc(32), attempts),
				rfq.RfqErrorCode.InvalidMessage
			);
		for (const inAsset of [
			{},
			{ assetId: Buffer.alloc(32, 0xbb), groupKey: peer }
		])
			throwsCode(
				() =>
					rfq.encodeRequest({
						...request(),
						inAsset: inAsset as unknown as rfq.AssetSpecifier
					}),
				rfq.RfqErrorCode.InvalidMessage
			);
	});
	it('refuses an answer that is neither an accept nor a reject, and keeps the session open', () => {
		const session = new rfq.QuoteSession(peer, request(), now);
		throwsCode(
			() =>
				session.receive(
					peer,
					rfq.RFQ_REQUEST_TYPE,
					rfq.encodeAccept(accept()),
					now
				),
			rfq.RfqErrorCode.InvalidMessage
		);
		expect(session.isComplete).to.equal(false);
		expect(
			session.receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept(accept()),
				now
			).kind
		).to.equal('accepted');
	});
});
