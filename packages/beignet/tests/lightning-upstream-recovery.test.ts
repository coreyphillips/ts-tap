import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { proof, tapchannelmsg } from 'ts-tap';
import type { IChannelState } from '../src/lightning-engine';
import {
	importCommitment,
	prepareUpstreamCommitmentImport,
	type UpstreamCommitmentImportOptions
} from '../src/lightning-upstream-recovery';
import {
	FUNDED,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	fakeChannel,
	withAssetEngine
} from './lightning-fakes';

const PEER = `02${'11'.repeat(32)}`;
const STATE = 'ERR_BEIGNET_LN_UPSTREAM_IMPORT_STATE';
const HISTORY = 'ERR_BEIGNET_LN_UPSTREAM_IMPORT_HISTORY';

const refusal = async (run: () => Promise<unknown>): Promise<string> => {
	try {
		await run();
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
	return 'no refusal';
};

describe('a commitment made ready for an upstream node to take up', () => {
	let undo: () => void;
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => undo());

	type Kept = Map<bigint, { customData: Buffer }>;
	/** An asset channel as an engine with asset channels holds it, with what it kept. */
	const channel = (
		local: Kept = new Map(),
		remote: Kept = new Map()
	): IChannelState => {
		const made = fakeChannel(4, PEER).state as unknown as IChannelState;
		return {
			...made,
			remoteBasepoints: made.localBasepoints,
			auxiliaryState: {
				...made.auxiliaryState,
				localCommitments: local,
				remoteCommitments: remote
			}
		} as unknown as IChannelState;
	};
	/** A transaction that spends this output of the funding transaction. */
	const spending = (
		state: IChannelState,
		index: number,
		inputs = 1
	): Transaction => {
		const transaction = new Transaction();
		transaction.version = 2;
		for (let input = 0; input < inputs; input++)
			transaction.addInput(Buffer.from(state.fundingTxid!), index + input);
		transaction.addOutput(
			Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, 9)]),
			1000
		);
		return transaction;
	};
	const asked = (
		state: IChannelState,
		transaction: Transaction
	): UpstreamCommitmentImportOptions => ({
		state,
		transaction,
		fundingProofs: [],
		block: proof.placeholderBlock(proof.decodeTx(transaction.toBuffer())),
		verifier: {} as proof.VerifierContext,
		chainParamsHrp: 'taprt'
	});
	/** What the channel keeps of a commitment whose asset output this transaction anchors. */
	const kept = (transaction: Transaction): { customData: Buffer } => {
		const anchorTx = proof.decodeTx(transaction.toBuffer());
		return {
			customData: tapchannelmsg.encodeCommitment({
				localAssets: [
					{
						assetId: FUNDED_ASSET,
						amount: FUNDED_AMOUNT,
						proof: { ...FUNDED, anchorTx, prevOut: anchorTx.txIn[0].prevOut }
					}
				],
				remoteAssets: [],
				outgoingHtlcAssets: new Map(),
				incomingHtlcAssets: new Map(),
				auxLeaves: {
					outgoingHtlcLeaves: new Map(),
					incomingHtlcLeaves: new Map()
				}
			})
		};
	};

	it('refuses a transaction that does not spend the funding output of the channel', async () => {
		const state = channel();
		const index = state.fundingOutputIndex!;
		expect(
			await refusal(() =>
				importCommitment(state, asked(state, spending(state, index + 1)))
			)
		).to.equal(STATE);
		// A commitment has that one input and no other.
		expect(
			await refusal(() =>
				importCommitment(state, asked(state, spending(state, index, 2)))
			)
		).to.equal(STATE);
		// A channel that is no asset channel has no commitment to hand on.
		const plain = { ...state, auxiliaryState: undefined } as IChannelState;
		expect(
			await refusal(() =>
				importCommitment(plain, asked(plain, spending(plain, index)))
			)
		).to.equal(STATE);
	});

	it('refuses a commitment the channel did not keep, and one it kept twice', async () => {
		const empty = channel();
		const transaction = spending(empty, empty.fundingOutputIndex!);
		expect(
			await refusal(() => importCommitment(empty, asked(empty, transaction)))
		).to.equal(STATE);
		// Kept for another transaction: not this one's.
		const other = channel(
			new Map([[1n, kept(spending(empty, empty.fundingOutputIndex! + 5))]])
		);
		expect(
			await refusal(() => importCommitment(other, asked(other, transaction)))
		).to.equal(STATE);
		// On both sides: which of the two is meant cannot be told.
		const twice = channel(
			new Map([[1n, kept(transaction)]]),
			new Map([[1n, kept(transaction)]])
		);
		expect(
			await refusal(() => importCommitment(twice, asked(twice, transaction)))
		).to.equal(STATE);
	});

	it('refuses a commitment it holds when the history of every funding asset is not given', async () => {
		const sample = channel();
		const transaction = spending(sample, sample.fundingOutputIndex!);
		const state = channel(new Map([[1n, kept(transaction)]]));
		expect(
			await refusal(() => importCommitment(state, asked(state, transaction)))
		).to.equal(HISTORY);
	});

	it('works on a copy of the channel, and changes nothing the caller holds', async () => {
		const state = channel();
		const before = { ...state };
		const aux = { ...state.auxiliaryState };
		expect(
			await refusal(() =>
				prepareUpstreamCommitmentImport(
					asked(state, spending(state, state.fundingOutputIndex! + 1))
				)
			)
		).to.equal(STATE);
		expect(state).to.deep.equal(before);
		expect(state.auxiliaryState).to.deep.equal(aux);
	});
});
