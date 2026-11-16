import { expect } from 'chai';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TapError, lightning, rfq, tapchannelmsg } from '../../src';

type Decoder = (bytes: Buffer) => unknown;

/**
 * The decoders upstream's fuzz targets pick by `selector % length`, in the
 * order of `rfqmsg/fuzz_test.go` and `tapchannelmsg/fuzz_test.go` at the
 * pin, each beside the decoder of this library for the same record.
 */
const RFQ: Decoder[] = [
	rfq.decodeRequest,
	rfq.decodeAccept,
	rfq.decodeReject,
	lightning.decodeHtlc,
	lightning.decodeAssetBalance,
	lightning.decodeAssetBalances
];
const CHANNEL: Decoder[] = [
	tapchannelmsg.decodeOpenChannel,
	tapchannelmsg.decodeAuxLeaves,
	tapchannelmsg.decodeCommitment,
	tapchannelmsg.decodeCommitSig,
	tapchannelmsg.decodeHtlcAuxLeaf,
	tapchannelmsg.decodeAssetSig,
	tapchannelmsg.decodeAssetSigListRecord,
	tapchannelmsg.decodeHtlcPartialSigsRecord,
	tapchannelmsg.decodeHtlcAuxLeafMapRecord,
	tapchannelmsg.decodeAssetOutput,
	tapchannelmsg.decodeHtlcAssetOutputRecord,
	tapchannelmsg.decodeAssetOutputListRecord,
	tapchannelmsg.decodeTapLeafRecord,
	tapchannelmsg.decodeAuxShutdownMsg,
	tapchannelmsg.decodeTapscriptSigDesc,
	tapchannelmsg.decodeContractResolution,
	tapchannelmsg.decodeProofChunk
];

/** The bytes of a Go string literal, as `go test` writes one into a seed file. */
const goBytes = (literal: string): Buffer => {
	const out: Buffer[] = [];
	for (let at = 0; at < literal.length; at++) {
		const char = literal[at];
		if (char !== '\\') {
			out.push(Buffer.from(char, 'utf8'));
			continue;
		}
		const next = literal[++at];
		if (next === 'x') {
			out.push(Buffer.from(literal.slice(at + 1, at + 3), 'hex'));
			at += 2;
		} else if (next === '\\' || next === '"') out.push(Buffer.from(next));
		else if (next === 'n') out.push(Buffer.from([0x0a]));
		else if (next === 'r') out.push(Buffer.from([0x0d]));
		else if (next === 't') out.push(Buffer.from([0x09]));
		else
			throw new Error(
				`a seed uses the escape \\${next}, which is not read here`
			);
	}
	return Buffer.concat(out);
};

/** One seed of a Go fuzz corpus: the decoder's selector and the input. */
const seed = (
	path: string,
	checksum: string
): { selector: number; data: Buffer } => {
	const raw = readFileSync(join(__dirname, '../fixtures', path));
	expect(createHash('sha256').update(raw).digest('hex')).to.equal(checksum);
	const [version, selector, data] = raw.toString('utf8').trim().split('\n');
	expect(version).to.equal('go test fuzz v1');
	const char = /^byte\('(.*)'\)$/.exec(selector);
	const bytes = /^\[\]byte\("(.*)"\)$/.exec(data);
	if (!char || !bytes) throw new Error(`${path} is no seed of two values`);
	const value = goBytes(char[1]);
	return {
		// A rune below 256 is that byte in Go, however UTF-8 writes it.
		selector: value.length === 1 ? value[0] : char[1].codePointAt(0)!,
		data: goBytes(bytes[1])
	};
};

/** Decoded, or refused with an error of this library: nothing else. */
const outcome = (decode: Decoder, data: Buffer): 'decoded' | 'refused' => {
	try {
		decode(Buffer.from(data));
	} catch (error) {
		expect(error, String(error)).to.be.instanceOf(TapError);
		return 'refused';
	}
	return 'decoded';
};

describe("upstream's fuzz seeds for the Lightning wire decoders", () => {
	// A record that declares far more bytes than the message holds.
	const SHARED = Buffer.from('30ff3030303030303030', 'hex');

	it('refuses the seed every upstream fuzz target starts from, in every decoder', () => {
		for (const decode of [...RFQ, ...CHANNEL])
			expect(outcome(decode, SHARED), decode.name).to.equal('refused');
	});

	it('refuses a shutdown message whose script key map declares more entries than it holds', () => {
		// The second seed `tapchannelmsg/fuzz_test.go` adds, for decoder 13.
		expect(
			outcome(
				CHANNEL[13],
				Buffer.from([0xfe, 0x00, 0x01, 0x00, 0x05, 0x03, 0xfd, 0xff, 0xff])
			)
		).to.equal('refused');
	});

	it('refuses the inputs upstream kept from its RFQ fuzzing, with the decoder each was found in', () => {
		const metadata = seed(
			'rfq/fuzz/b184fad5c0752fd2',
			'b184fad5c0752fd239895693925a674601feb3bb216a7ea490d6708bd2cd6bea'
		);
		// Oracle metadata that declares a length no message can have.
		expect(metadata.selector % RFQ.length).to.equal(0);
		expect(metadata.data.toString('hex')).to.equal('1bff3030303030303030');
		expect(outcome(RFQ[0], metadata.data)).to.equal('refused');
		const reject = seed(
			'rfq/fuzz/b25be53f25502671',
			'b25be53f25502671d01fec031fb3fdcbfe9b7d7a2da20c1dad1158dddcc55acf'
		);
		// A reject whose error has no code.
		expect(reject.selector % RFQ.length).to.equal(2);
		expect(reject.data.toString('hex')).to.equal('050030');
		expect(outcome(RFQ[2], reject.data)).to.equal('refused');
		// And no other decoder of the set is harmed by either.
		for (const decode of RFQ)
			for (const kept of [metadata, reject]) outcome(decode, kept.data);
	});

	it('refuses the input upstream kept from its channel message fuzzing', () => {
		const kept = seed(
			'tapchannelmsg/fuzz/fb1f5937df190621',
			'fb1f5937df190621e8f06c92184d26bd7fc14f9b45accbfce5e32c19e497eb98'
		);
		// A signature descriptor that declares a length no message can have.
		expect(kept.selector % CHANNEL.length).to.equal(14);
		expect(kept.data.toString('hex')).to.equal('00ff3030303030303030');
		expect(outcome(CHANNEL[14], kept.data)).to.equal('refused');
		for (const decode of CHANNEL) outcome(decode, kept.data);
	});
});
