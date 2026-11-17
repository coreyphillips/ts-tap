import { expect } from 'chai';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import { tapchannel, tapchannelmsg, tapsend } from 'ts-tap';
import { AssetChannelProvider } from '../src/lightning-channel';

/**
 * Every kind of sweep the engine asks the provider about, replayed as the
 * engine asked it on regtest: the contexts under `fixtures/sweeps` were
 * written by `examples/lightning-regtest.ts` with
 * `LIGHTNING_REGTEST_RECORD`, in a run whose transactions the chain took
 * and whose proofs tapd verified. Each holds the parts of the channel state
 * the provider read, the signatures the engine gave, and the answer. The
 * keys in them are of throwaway regtest wallets.
 *
 * The kinds of an HTLC need the engine's own taproot HTLC script builders.
 * Against an engine without them (0.41.0) those are skipped, and run
 * against a build that has them: `BEIGNET_ENGINE_DIR` with
 * `scripts/engine-from-tarball.cjs` preloaded.
 */
const DIR = join(__dirname, 'fixtures', 'sweeps');

interface Signed {
	request: { publicKey: Buffer; sigHash: Buffer; singleTweak?: Buffer };
	signature: Buffer;
}
interface Recorded {
	side: string;
	commitmentNumber: bigint;
	transaction: bitcoin.Transaction;
	inputs: { kind: string; htlcId?: bigint; preimage?: Buffer }[];
	signed: Signed[];
	answer: { outputScripts: [number, Buffer][]; customData: Buffer };
}

/** A recorded value back as the engine had it. */
const revive = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(revive);
	if (!value || typeof value !== 'object') return value;
	const tagged = value as Record<string, unknown>;
	if (typeof tagged.$n === 'string') return BigInt(tagged.$n);
	if (typeof tagged.$b === 'string') return Buffer.from(tagged.$b, 'hex');
	if (typeof tagged.$tx === 'string')
		return bitcoin.Transaction.fromHex(tagged.$tx);
	if (Array.isArray(tagged.$m))
		return new Map(
			(tagged.$m as [unknown, unknown][]).map(([key, item]) => [
				revive(key),
				revive(item)
			])
		);
	if (Array.isArray(tagged.$s)) return new Set(tagged.$s.map(revive));
	if (Array.isArray(tagged.$sha)) {
		const secrets = new Map(tagged.$sha as [string, string | null][]);
		return {
			getSecret: (index: bigint | number): Buffer | undefined => {
				const secret = secrets.get(String(index));
				return secret ? Buffer.from(secret, 'hex') : undefined;
			}
		};
	}
	return Object.fromEntries(
		Object.entries(tagged).map(([key, item]) => [key, revive(item)])
	);
};

const read = (name: string): Recorded =>
	revive(
		JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'))
	) as Recorded;

/** Asks the provider as the engine did. `forged` hands it signatures that are not the key's. */
const ask = (
	recorded: Recorded,
	forged = false
): { outputScripts: ReadonlyMap<number, Buffer>; customData?: Buffer } =>
	new AssetChannelProvider('taprt').prepareSweep({
		...recorded,
		sign: (request: Signed['request']): Buffer => {
			const found = recorded.signed.find(
				(item) =>
					item.request.sigHash.equals(request.sigHash) &&
					item.request.publicKey.equals(request.publicKey)
			);
			if (!found)
				throw new Error('a signature was asked for that the engine never gave');
			if (!forged) return found.signature;
			const other = Buffer.from(found.signature);
			other[40] ^= 1;
			return other;
		}
	} as never);

/** The packets whose outputs the swept transaction itself carries. */
const anchored = (
	customData: Buffer
): ReturnType<
	typeof tapchannelmsg.decodeContractResolution
>['firstLevelSweepPackets'] => {
	const resolution = tapchannelmsg.decodeContractResolution(customData);
	return resolution.secondLevelSweepPackets?.length
		? resolution.secondLevelSweepPackets
		: resolution.firstLevelSweepPackets;
};

/** The script of output 0 as the asset commitment of the packets makes it. */
const committedScript = (
	packets: ReturnType<typeof anchored>,
	satoshis: number
): Buffer => {
	const commitments = tapsend.createOutputCommitments(packets, {
		noSTXOProofs: true
	});
	const outputs = packets.flatMap((packet) =>
		packet.outputs.filter((output) => output.anchorOutputIndex === 0)
	);
	const [first] = outputs;
	return tapsend.allocationFinalPkScript({
		type: tapsend.AllocationType.ToLocal,
		amount: outputs.reduce((sum, output) => sum + output.amount, 0n),
		outputIndex: 0,
		internalKey: first.anchorOutputInternalKey,
		assetVersion: first.assetVersion,
		genScriptKey: () => first.scriptKey,
		btcAmount: BigInt(satoshis),
		siblingPreimage: first.anchorOutputTapscriptSibling,
		outputCommitment: commitments.get(0)
	} as never);
};

/** Each kind, the recording that holds it, and whether it spends by the key alone. */
const KINDS: [kind: string, recording: string, keyPath: boolean][] = [
	['to_local_delayed', 'local-to_local_delayed', false],
	['to_remote', 'remote-to_remote', false],
	['to_local_revocation', 'remote-to_local_revocation', false],
	['htlc_second_level_timeout', 'local-htlc_second_level_timeout', false],
	['htlc_second_level_success', 'local-htlc_second_level_success', false],
	['second_level_delayed', 'local-second_level_delayed', false],
	['htlc_timeout', 'remote-htlc_timeout', false],
	['htlc_success', 'remote-htlc_success', false],
	['htlc_revocation', 'remote-htlc_revocation', true]
];

describe('the sweep of each kind, as the engine asked for it on regtest', () => {
	for (const [kind, recording, keyPath] of KINDS)
		it(`${kind}: names the script of output 0 that commits to the units, with witnesses the asset rules accept`, function (this: Mocha.Context): void {
			expect(existsSync(join(DIR, `${recording}.json`)), recording).to.equal(
				true
			);
			const recorded = read(recording);
			expect(recorded.inputs.map((input) => input.kind)).to.include(kind);
			let answer: ReturnType<typeof ask>;
			try {
				answer = ask(recorded);
			} catch (error) {
				// An engine without the script builders of an HTLC output.
				if ((error as { code?: string }).code === 'ERR_BEIGNET_LN_UNSUPPORTED')
					return this.skip();
				throw error;
			}
			// One script, for output 0, and the one the chain took in the run.
			expect([...answer.outputScripts.keys()]).to.deep.equal([0]);
			const script = answer.outputScripts.get(0)!;
			expect(script).to.have.length(34);
			expect(script.subarray(0, 2).toString('hex')).to.equal('5120');
			expect(script.toString('hex')).to.equal(
				recorded.answer.outputScripts[0][1].toString('hex')
			);
			expect(recorded.answer.outputScripts[0][0]).to.equal(0);
			// A pre-signed second-level transaction keeps the output it was
			// signed with.
			if (kind.startsWith('htlc_second_level_'))
				expect(script.toString('hex')).to.equal(
					Buffer.from(recorded.transaction.outs[0].script).toString('hex')
				);
			// The proof of the sweep: every packet's witnesses pass the asset
			// rules, and the script named is the commitment to their outputs.
			const resolution = tapchannelmsg.decodeContractResolution(
				answer.customData!
			);
			const packets = [
				...resolution.firstLevelSweepPackets,
				...(resolution.secondLevelSweepPackets ?? [])
			];
			expect(packets.length).to.be.greaterThan(0);
			for (const packet of packets) tapchannel.validatePacketWitnesses(packet);
			expect(
				committedScript(
					anchored(answer.customData!),
					Number(recorded.transaction.outs[0].value)
				).toString('hex')
			).to.equal(script.toString('hex'));
			// A penalty of an HTLC output spends by the revocation key, tweaked
			// for the HTLC: one signature, asked for with the tweak.
			expect(
				recorded.signed.some((item) => !!item.request.singleTweak)
			).to.equal(keyPath);
			// A signature that is not the key's is not answered with.
			if (recorded.signed.length) expect(() => ask(recorded, true)).to.throw();
		});

	// The tenth kind is asked only when a cheater's second-level transaction
	// confirmed before the penalty of the HTLC output. No run stages that
	// yet, so there is no recording to replay.
	it(
		'second_level_revocation: names the script of output 0 that commits to the units, with witnesses the asset rules accept'
	);
});
