import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { ecc } from '../../src/crypto/keys';
import { parseRequestUri } from '../../src/encoding';
import { AssetType, type Genesis } from '../../src/asset/types';
import { ZERO_PREV_ID } from '../../src/asset/predicates';
import {
	AddressErrorCode,
	AddressVersion,
	addressPkScript,
	addressTaprootOutputKey,
	decodeAddress,
	encodeAddress,
	newAddress,
	type NewAddressParams
} from '../../src/address';
import { anchorOutputKey } from '../../src/proof/create';
import { addressAsset, addressTapCommitment } from '../../src/address/create';
import { ProofErrorCode } from '../../src/proof/errors';
import { decodeMetaReveal, encodeMetaReveal } from '../../src/proof/meta';

const pub = (b: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, b), true) as Uint8Array);

const expectCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const genesis: Genesis = {
	firstPrevOut: { hash: Buffer.alloc(32, 0x22), index: 0 },
	tag: 'addr-test',
	metaHash: Buffer.alloc(32),
	outputIndex: 0,
	type: AssetType.Normal
};

const params = (over: Partial<NewAddressParams> = {}): NewAddressParams => ({
	hrp: 'taprt',
	genesis,
	scriptKey: pub(1),
	internalKey: pub(2),
	amount: 100n,
	proofCourierAddr: 'universerpc://localhost:10029',
	...over
});

describe('address creation', () => {
	it('round-trips through encodeAddress and decodeAddress', () => {
		for (const version of [AddressVersion.V0, AddressVersion.V1]) {
			const a = newAddress(params({ version }));
			const d = decodeAddress(encodeAddress(a), 'taprt');
			expect(d).to.deep.equal(a);
			expect(encodeAddress(d)).to.equal(encodeAddress(a));
		}
	});

	it('zeroes the asset ID of a V2 group address', () => {
		const a = newAddress(
			params({
				version: AddressVersion.V2,
				groupKey: pub(3),
				amount: 0n,
				proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
			})
		);
		expect(a.assetId).to.deep.equal(Buffer.alloc(32));
		expect(decodeAddress(encodeAddress(a))).to.deep.equal(a);
	});

	it('rejects invalid parameters with stable codes', () => {
		const cases: [Partial<NewAddressParams>, string][] = [
			[{ amount: 0n }, AddressErrorCode.InvalidAmountNormal],
			[{ amount: -1n }, AddressErrorCode.InvalidAmount],
			[{ amount: 1n << 64n }, AddressErrorCode.InvalidAmount],
			[
				{ genesis: { ...genesis, type: AssetType.Collectible }, amount: 2n },
				AddressErrorCode.InvalidAmountCollectible
			],
			[
				{ genesis: { ...genesis, type: 7 } },
				AddressErrorCode.UnsupportedAssetType
			],
			[{ version: 3 }, AddressErrorCode.UnknownVersion],
			[{ hrp: 'bc' }, AddressErrorCode.UnsupportedHrp],
			[
				{ proofCourierAddr: 'universerpc://localhost' },
				AddressErrorCode.MissingProofCourierPort
			],
			[
				{ proofCourierAddr: 'https://localhost:443' },
				AddressErrorCode.UnknownProofCourierProtocol
			],
			[
				{ proofCourierAddr: 'not a url' },
				AddressErrorCode.InvalidProofCourierAddr
			],
			[
				{
					version: AddressVersion.V2,
					proofCourierAddr: 'universerpc://localhost:10029'
				},
				AddressErrorCode.InvalidProofCourierAddr
			],
			[{ scriptKey: Buffer.alloc(33, 1) }, 'ERR_CRYPTO_INVALID_KEY']
		];
		for (const [over, code] of cases) {
			try {
				newAddress(params(over));
			} catch (e) {
				expect(isTapError(e), String(e)).to.equal(true);
				expect(
					(e as TapError).code,
					JSON.stringify(over, (_, v) => (typeof v === 'bigint' ? `${v}` : v))
				).to.equal(code);
				continue;
			}
			expect.fail(`expected ${code}`);
		}
	});

	it('derives the anchor output a send to the address creates', () => {
		const a = newAddress(params());
		const key = addressTaprootOutputKey(a, genesis);
		const viaAnchor = anchorOutputKey({
			outputIndex: 0,
			internalKey: a.internalKey,
			commitment: addressTapCommitment(a, genesis)
		});
		expect(key).to.deep.equal(viaAnchor);
		expect(addressPkScript(a, genesis)).to.deep.equal(
			Buffer.concat([Buffer.from([0x51, 0x20]), key.subarray(1)])
		);
		// A different receiver key moves the output.
		const b = newAddress(params({ scriptKey: pub(4) }));
		expect(addressTaprootOutputKey(b, genesis)).to.not.deep.equal(key);
	});

	it('commits the even form of an odd-parity script key', () => {
		const x = pub(1).subarray(1);
		const even = Buffer.concat([Buffer.from([0x02]), x]);
		const odd = Buffer.concat([Buffer.from([0x03]), x]);
		for (const version of [AddressVersion.V0, AddressVersion.V1]) {
			const a = newAddress(params({ version, scriptKey: odd }));
			expect(a.scriptKey).to.deep.equal(odd);
			expect(addressAsset(a, genesis).scriptKey).to.deep.equal(even);
			expect(addressTaprootOutputKey(a, genesis)).to.deep.equal(
				addressTaprootOutputKey(
					newAddress(params({ version, scriptKey: even })),
					genesis
				)
			);
		}
	});

	it('gives each asset its own zero prev ID', () => {
		const a = newAddress(params());
		const prevId = addressAsset(a, genesis).prevWitnesses[0].prevId;
		prevId?.outPoint.hash.fill(0xff);
		prevId?.id.fill(0xff);
		const fresh = addressAsset(a, genesis).prevWitnesses[0].prevId;
		expect(fresh?.outPoint.hash).to.deep.equal(Buffer.alloc(32));
		expect(fresh?.id).to.deep.equal(Buffer.alloc(32));
		expect(ZERO_PREV_ID.outPoint.hash).to.deep.equal(Buffer.alloc(32));
	});

	it('has no fixed output for a V2 address or a foreign genesis', () => {
		const v2 = newAddress(
			params({
				version: AddressVersion.V2,
				proofCourierAddr: 'authmailbox+universerpc://h:1'
			})
		);
		expectCode(
			() => addressTaprootOutputKey(v2, genesis),
			AddressErrorCode.NoFixedOutput
		);
		const a = newAddress(params());
		expectCode(
			() => addressTaprootOutputKey(a, { ...genesis, tag: 'other' }),
			AddressErrorCode.GenesisMismatch
		);
	});
});

describe('request URI parsing (Go url.ParseRequestURI)', () => {
	const ok = [
		'universerpc://localhost:10029',
		'hashmail://mailbox.terminal.lightning.today:443',
		'authmailbox+universerpc://[::1]:10029',
		'universerpc://::1:10029',
		'hashmail://::1:443',
		'http://[fe80::1%25en0]:80',
		'http://[fe80::1%25%65n0]',
		'http://[::ffff:192.0.2.1]',
		'http://[2001:db8:0:0:0:0:2:1]',
		'http://[1:2:3:4:5:6:192.0.2.1]',
		'http://[::]',
		'https://user:pw@universe.example.com/path%20x?q=1',
		'/absolute/path',
		'mailto:someone',
		'*'
	];
	const bad = [
		'',
		'relative/path',
		'://no-scheme',
		'1http://x',
		'http://host:port',
		'http://ho st:1',
		'http://host#frag:1',
		'http://[::1:10029',
		'http://[not-ipv6]',
		'http://[192.0.2.1]',
		'http://[1:2:3:4:5:6:7:8:9]',
		'http://[1::2::3]',
		'http://[12345::1]',
		'http://[1:2:3:4:5:6:7]',
		'http://[::1.2.3]',
		'http://[::01.2.3.4]',
		'http://[fe80::1%25]',
		'http://[fe80::1%25en%0a]',
		'http://[fe80::1%25en/0]',
		'http://[fe80::1%en0]',
		'http://::1/',
		'http://localhost:80:80/',
		'http://host/%zz',
		'http://us er@host',
		'http://host\n'
	];
	it('accepts what Go accepts', () => {
		for (const s of ok) expect(parseRequestUri(s), s).to.not.equal(undefined);
	});
	it('rejects what Go rejects', () => {
		for (const s of bad) expect(parseRequestUri(s), s).to.equal(undefined);
	});
	it('reads the port as Go url.Port does', () => {
		expect(parseRequestUri('universerpc://[::1]:10029')?.port).to.equal(
			'10029'
		);
		expect(parseRequestUri('universerpc://[::1]')?.port).to.equal('');
		expect(parseRequestUri('UniverseRPC://h:1')?.scheme).to.equal(
			'universerpc'
		);
	});

	it('decodeAddress rejects a malformed courier URL', () => {
		const a = newAddress(params());
		const s = encodeAddress({
			...a,
			proofCourierAddr: 'universerpc://host:port'
		});
		expectCode(
			() => decodeAddress(s),
			AddressErrorCode.InvalidProofCourierAddr
		);
	});

	it('decodeMetaReveal rejects a malformed canonical universe URL', () => {
		const m = {
			type: 0,
			data: Buffer.from('x'),
			universeCommitments: false,
			unknownOddTypes: []
		};
		const good = encodeMetaReveal({
			...m,
			canonicalUniverses: ['https://u.example:8443']
		});
		expect(decodeMetaReveal(good).canonicalUniverses).to.deep.equal([
			'https://u.example:8443'
		]);
		const b = encodeMetaReveal({
			...m,
			canonicalUniverses: ['https://u.example:port']
		});
		expectCode(
			() => decodeMetaReveal(b),
			ProofErrorCode.InvalidCanonicalUniverseUrl
		);
	});
});
