import { createHash } from 'crypto';
import { createRequire } from 'module';
import path from 'path';
import { Transaction } from 'bitcoinjs-lib';
import { proof } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { hex } from '../src/lightning-dual-funding-data';
import { base, bp, point } from './lightning-dual-update-fixture';
import type { openingFixture } from './lightning-dual-splice-fixture';

type Holder = 'local' | 'remote';
/** A commitment view as the engine's builder returns it. */
export interface EngineCommitmentView {
	tx: Transaction;
	outputMap: {
		toLocal?: number;
		toRemote?: number;
		anchorLocal?: number;
		anchorRemote?: number;
		htlcs: number[];
		htlcOriginalIndices: number[];
	};
	keys: { revocationPubkey: Buffer; localDelayedPubkey: Buffer };
	htlcs: unknown[];
	toSelfDelay: number;
}
/**
 * The engine's asset splice commitment builder, which its own splice round
 * gives the host its views by, and the check its retain runs over the host's
 * receipt, branch by branch and holder by holder (`spliceRecoveryView`,
 * `storage/asset-splice-recovery.ts:118-225` on beignet 553f4987): its
 * balance output check is #211's. By deep requires: undefined on an engine
 * without asset splice recovery (the 0.45.1 pin).
 */
export interface SpliceRecoveryEngine {
	/** An asset opening's channel type (`ASSET_OPENING_TYPE_HEX`). */
	assetOpeningType: string;
	buildAssetSpliceCommitment(
		opening: EngineOpening,
		terms: Record<string, unknown>,
		holder: Holder,
		point: Buffer,
		height: bigint,
		balances: { localBalanceMsat: bigint; remoteBalanceMsat: bigint },
		htlcs: readonly unknown[],
		funding: unknown,
		openingRoot: Buffer,
		assets: { fundingRoot: Buffer }
	): EngineCommitmentView;
	spliceRecoveryView(
		opening: EngineOpening,
		terms: Record<string, unknown>,
		openingRoot: string,
		branch: unknown,
		holder: Holder,
		stateNumber: string
	): unknown;
}
export const spliceRecoveryEngine = (): SpliceRecoveryEngine | undefined => {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const { buildAssetSpliceCommitment } = load(
			path.join(lib, 'channel/final-opening-commitment.js')
		);
		const { spliceRecoveryView } = load(
			path.join(lib, 'storage/asset-splice-recovery.js')
		);
		const { ASSET_OPENING_TYPE_HEX } = load(
			path.join(lib, 'features/asset-opening.js')
		);
		if (
			typeof buildAssetSpliceCommitment !== 'function' ||
			typeof spliceRecoveryView !== 'function' ||
			typeof ASSET_OPENING_TYPE_HEX !== 'string'
		)
			return undefined;
		return {
			assetOpeningType: ASSET_OPENING_TYPE_HEX,
			buildAssetSpliceCommitment,
			spliceRecoveryView
		};
	} catch {
		return undefined;
	}
};

/** The engine's final opening candidate (`IFinalOpeningCandidate`). */
export interface EngineOpening {
	channelId: string;
	channelType: string;
	localFundingPubkey: string;
	remoteFundingPubkey: string;
	fundingTxHex: string;
	fundingOutputIndex: number;
	isInitiator: boolean;
	fundingFeeratePerKw: number;
	minimumDepth: number;
	localContributionSats: number;
	remoteContributionSats: number;
	inputs: { prevTxHex: string; isLocal: boolean; serialId: string }[];
	outputSerialIds: string[];
}
/** The engine's channel id of two revocation basepoints (`deriveV2ChannelId`). */
const channelIdOf = (a: Buffer, b: Buffer): string =>
	hex(
		createHash('sha256')
			.update(Buffer.concat(Buffer.compare(a, b) <= 0 ? [a, b] : [b, a]))
			.digest()
	);
/**
 * Device `me`'s (0 the opener) engine records of the fixture's opened
 * channel, in the update fixture's basepoints and points: its opening
 * candidate, its contributions by the opening's inputs less its change
 * (as the conversion's E5 reads them), and its terms.
 */
export function engineChannel(
	engine: SpliceRecoveryEngine,
	opened: Awaited<ReturnType<typeof openingFixture>>,
	me: number,
	ids: readonly [number, number]
): { opening: EngineOpening; terms: Record<string, unknown> } {
	const tx = Transaction.fromBuffer(proof.encodeTx(opened.result.transaction));
	const outputs = [...opened.request.outputs].sort((x, y) =>
		x.serialId < y.serialId ? -1 : 1
	);
	const capacity = tx.outs[0].value;
	const net = (owner: 'initiator' | 'acceptor'): number =>
		opened.request.inputs
			.filter((i) => i.owner === owner)
			.reduce((n, i) => n + Number(i.prevTx.txOut[i.outputIndex].value), 0) -
		outputs
			.filter(
				(o) =>
					o.role !== 'funding' &&
					(o.serialId % 2n === 0n) === (owner === 'initiator')
			)
			.reduce((n, o) => n + Number(o.value), 0);
	const initiator = Math.min(net('initiator'), capacity);
	const contributions = [initiator, capacity - initiator];
	const keys = [pub(ids[me]), pub(ids[1 - me])];
	const opening: EngineOpening = {
		channelId: channelIdOf(
			bp(me).revocationBasepoint,
			bp(1 - me).revocationBasepoint
		),
		channelType: engine.assetOpeningType,
		localFundingPubkey: hex(keys[0]),
		remoteFundingPubkey: hex(keys[1]),
		fundingTxHex: tx.toHex(),
		fundingOutputIndex: 0,
		isInitiator: me === 0,
		fundingFeeratePerKw: 253,
		minimumDepth: 3,
		localContributionSats: contributions[me],
		remoteContributionSats: contributions[1 - me],
		inputs: tx.ins.map((input) => {
			const source = opened.request.inputs.find(
				(i) =>
					proof.txid(i.prevTx).equals(input.hash) &&
					i.outputIndex === input.index
			)!;
			return {
				prevTxHex: hex(proof.encodeTx(source.prevTx)),
				isLocal: (source.owner === 'initiator') === (me === 0),
				serialId: String(source.serialId)
			};
		}),
		outputSerialIds: outputs.map((o) => String(o.serialId))
	};
	const terms = {
		localBasepoints: {
			fundingPubkey: hex(keys[0]),
			...base(me),
			firstPerCommitmentPoint: hex(point(me, 0))
		},
		remoteBasepoints: {
			fundingPubkey: hex(keys[1]),
			...base(1 - me),
			firstPerCommitmentPoint: hex(point(1 - me, 0))
		},
		localToSelfDelay: 12,
		remoteToSelfDelay: 12,
		localDustLimitSatoshis: 546,
		remoteDustLimitSatoshis: 546,
		commitmentFeeratePerKw: 253
	};
	return { opening, terms };
}
