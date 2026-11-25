import { assetId, AssetType, type OutPoint } from '../asset';
import { parseXOnlyPubKey } from '../crypto/keys';
import { type ByteWriter, expectLength, sha256, U64_MAX } from '../encoding';
import { TapError } from '../errors';
import * as proof from '../proof';
import { jointFundingScript } from '../tapchannel/joint-funding';
import type {
	DualFundingRequest,
	DualFundingVerification
} from './dual-funding';
import { FundingErrorCode } from './funding-types';
import { verifyFundingGroups } from './funding-verify';

export interface SpliceBalance {
	assetId: Buffer;
	initiator: bigint;
	acceptor: bigint;
	encumbered: bigint;
	initiatorDelta: bigint;
	acceptorDelta: bigint;
}

export interface DualFundingSplice {
	oldOutpoint: OutPoint;
	oldFundingRoot: Buffer;
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	histories: readonly proof.File[];
	/** The union of old and new issuances. Amounts are from the old commitment. */
	balances: readonly SpliceBalance[];
}

function fail(message: string): never {
	throw new TapError(FundingErrorCode.InvalidProof, message);
}
const units = (n: bigint): boolean =>
	typeof n === 'bigint' && n >= 0n && n <= U64_MAX;
const delta = (n: bigint): boolean =>
	typeof n === 'bigint' && n >= -U64_MAX && n <= U64_MAX;
export const sameAnchor = (a: OutPoint, b: OutPoint): boolean =>
	a.index === b.index && a.hash.equals(b.hash);

export function snapshotSplice(
	s: DualFundingSplice,
	bounded: (raw: Buffer) => Buffer
): DualFundingSplice {
	if (
		!Number.isInteger(s.oldOutpoint.index) ||
		s.oldOutpoint.index < 0 ||
		s.oldOutpoint.index > 0xffffffff ||
		!s.histories.length ||
		s.histories.length > 3 ||
		!s.balances.length ||
		s.balances.length > 6
	)
		fail('invalid splice input inventory');
	const balances = s.balances
		.map((b) => {
			if (
				![b.initiator, b.acceptor, b.encumbered].every(units) ||
				b.initiator + b.acceptor + b.encumbered > U64_MAX ||
				!delta(b.initiatorDelta) ||
				!delta(b.acceptorDelta)
			)
				fail('invalid old balances or splice deltas');
			return {
				...b,
				assetId: Buffer.from(expectLength(b.assetId, 32, 'splice issuance'))
			};
		})
		.sort((a, b) => Buffer.compare(a.assetId, b.assetId));
	if (
		balances.some((b, i) => i > 0 && b.assetId.equals(balances[i - 1].assetId))
	)
		fail('duplicate issuance in splice balances');
	const histories = s.histories
		.map((f) => proof.decodeFile(bounded(proof.encodeFile(f))))
		.sort((a, b) =>
			Buffer.compare(
				assetId(proof.fileLastProof(a).asset),
				assetId(proof.fileLastProof(b).asset)
			)
		);
	return {
		oldOutpoint: {
			hash: Buffer.from(
				expectLength(s.oldOutpoint.hash, 32, 'old funding txid')
			),
			index: s.oldOutpoint.index
		},
		oldFundingRoot: Buffer.from(
			expectLength(s.oldFundingRoot, 32, 'old funding root')
		),
		initiatorKey: parseXOnlyPubKey(s.initiatorKey),
		acceptorKey: parseXOnlyPubKey(s.acceptorKey),
		histories,
		balances
	};
}

export function checkSpliceBalances(
	r: DualFundingRequest,
	s: DualFundingSplice
): void {
	jointFundingScript(s.initiatorKey, s.acceptorKey);
	const oldKeys = [s.initiatorKey, s.acceptorKey];
	if (oldKeys.some((k) => k.equals(r.initiatorKey) || k.equals(r.acceptorKey)))
		fail('splice requires fresh candidate signing keys');
	const newIds = new Set(r.balances.map((b) => b.assetId.toString('hex')));
	for (const old of s.balances) {
		const candidate = r.balances.find((b) => b.assetId.equals(old.assetId));
		const initiator = old.initiator + old.initiatorDelta;
		const acceptor = old.acceptor + old.acceptorDelta;
		const newTotal = initiator + acceptor + old.encumbered;
		const oldTotal = old.initiator + old.acceptor + old.encumbered;
		const retained = newTotal > 0n;
		if (
			!units(initiator) ||
			!units(acceptor) ||
			!units(newTotal) ||
			(!oldTotal && !newTotal) ||
			Boolean(candidate) !== retained ||
			(candidate &&
				(candidate.initiator !== initiator || candidate.acceptor !== acceptor))
		)
			fail('candidate allocation differs from old balances and signed deltas');
		if (candidate) newIds.delete(candidate.assetId.toString('hex'));
	}
	if (newIds.size || (s.balances.length > 1 && !r.groupKey))
		fail('unaccounted splice issuance');
}

/** Verify every retained joint history. The packet input check subsequently rebuilds the entire anchor. */
export async function verifySpliceParent(
	r: DualFundingRequest,
	s: DualFundingSplice,
	verification: DualFundingVerification
): Promise<void> {
	const joint = jointFundingScript(s.initiatorKey, s.acceptorKey);
	const scoped = await verifyFundingGroups(
		verification,
		[],
		r.groupKey ? [r.groupKey] : []
	);
	const old = new Map(
		s.balances
			.filter((b) => b.initiator + b.acceptor + b.encumbered > 0n)
			.map((b) => [
				b.assetId.toString('hex'),
				b.initiator + b.acceptor + b.encumbered
			])
	);
	for (const file of s.histories) {
		const tip = await proof.verifyFile(file, scoped.context);
		const a = tip.asset;
		const id = assetId(a).toString('hex');
		if (
			!sameAnchor(tip.outPoint, s.oldOutpoint) ||
			tip.tapscriptSibling ||
			!tip.scriptRoot.tapscriptRoot().equals(s.oldFundingRoot) ||
			!a.scriptKey.equals(joint.scriptKey) ||
			a.genesis.type !== AssetType.Normal ||
			a.lockTime !== 0n ||
			a.relativeLockTime !== 0n ||
			(r.groupKey
				? !a.groupKey?.groupPubKey.equals(r.groupKey)
				: !!a.groupKey) ||
			a.amount !== old.get(id)
		)
			fail(
				'old funding history differs from the agreed outpoint, keys, root or balances'
			);
		old.delete(id);
	}
	if (old.size) fail('missing old funding history');
}

/** Splice-only transcript fields, before the frozen virtual packets. */
export function writeSplice(w: ByteWriter, s: DualFundingSplice): void {
	w.writeBytes(s.oldOutpoint.hash)
		.writeU32(s.oldOutpoint.index)
		.writeBytes(s.oldFundingRoot)
		.writeBytes(s.initiatorKey)
		.writeBytes(s.acceptorKey)
		.writeU8(s.histories.length);
	for (const file of s.histories) w.writeBytes(sha256(proof.encodeFile(file)));
	w.writeU8(s.balances.length);
	for (const b of s.balances) {
		w.writeBytes(b.assetId)
			.writeU64(b.initiator)
			.writeU64(b.acceptor)
			.writeU64(b.encumbered);
		for (const n of [b.initiatorDelta, b.acceptorDelta])
			w.writeU8(Number(n < 0n)).writeU64(n < 0n ? -n : n);
	}
}
