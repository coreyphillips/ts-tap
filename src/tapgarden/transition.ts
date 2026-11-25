import { assetId, decodeAsset, isBurn, isUnSpendable } from '../asset';
import type { AssetTransition, OwnedAssetRecord } from './interface';

/** The identity a store keys an owned record by. */
export const transitionAssetKey = (
	record: Pick<OwnedAssetRecord, 'assetId' | 'scriptKey' | 'anchorOutPoint'>
): string => `${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;

/** Whether the stored bytes are this record's asset, and one nothing can spend. */
const neverSpendable = (record: OwnedAssetRecord): boolean => {
	try {
		if (!/^(?:[0-9a-f]{2})+$/.test(record.asset)) return false;
		const value = decodeAsset(Buffer.from(record.asset, 'hex'));
		return (
			assetId(value).toString('hex') === record.assetId &&
			value.scriptKey.toString('hex') === record.scriptKey &&
			value.amount.toString() === record.amount &&
			(isBurn(value) || isUnSpendable(value))
		);
	} catch {
		return false;
	}
};

/** One record a transition writes, with what the store held before. */
export interface AssetTransitionWrite {
	before: OwnedAssetRecord | undefined;
	after: OwnedAssetRecord;
}

const released = (record: OwnedAssetRecord): OwnedAssetRecord => {
	const after = { ...record, spent: true };
	delete after.reservedBy;
	delete after.reservedAt;
	return after;
};

/**
 * Checks a transition against the records a store holds and returns every
 * record to write, or undefined when the store must refuse it. `current`
 * must hold the stored record of every input and output, and every record
 * at an input's anchor. A store calls this and writes the result with the
 * proof files in one atomic step, with no write of its own in between.
 *
 * A repeat of a transition already taken returns the same writes, which
 * change nothing. A transition whose inputs are only partly spent, or all
 * spent while an output is missing, is refused: the store was not written
 * by this transition.
 *
 * An input that is spent while still reserved by this transition's
 * `reservationId` counts as its own unspent input: something marked it
 * spent over the reservation, as a proof import did when it found the
 * anchor spent by this very transition, and this write is what records
 * that spend. An input spent and reserved by another reservation is
 * refused.
 */
export const prepareAssetTransition = (
	transition: AssetTransition,
	current: readonly OwnedAssetRecord[]
): AssetTransitionWrite[] | undefined => {
	const joint = transition.jointInputs ?? [];
	const allInputs = [...transition.inputs, ...joint];
	const inputKeys = new Set(allInputs.map(transitionAssetKey));
	const outputKeys = new Set(
		transition.outputs.map((output) => transitionAssetKey(output.record))
	);
	if (
		!transition.reservationId ||
		!allInputs.length ||
		inputKeys.size !== allInputs.length ||
		outputKeys.size !== transition.outputs.length ||
		transition.outputs.some(
			(output) =>
				!Buffer.isBuffer(output.file) ||
				!output.file.length ||
				inputKeys.has(transitionAssetKey(output.record))
		)
	)
		return undefined;
	const existing = new Map(
		current.map((record) => [transitionAssetKey(record), record])
	);
	const previous: OwnedAssetRecord[] = [];
	for (const expected of transition.inputs) {
		const record = existing.get(transitionAssetKey(expected));
		if (
			!record ||
			record.asset !== expected.asset ||
			record.amount !== expected.amount ||
			record.watchOnly ||
			(record.reservedBy !== undefined &&
				record.reservedBy !== transition.reservationId) ||
			(!record.spent && record.reservedBy !== transition.reservationId)
		)
			return undefined;
		previous.push(record);
	}
	// Spent by a transition already taken, which cleared the reservation.
	const taken = (record: OwnedAssetRecord): boolean =>
		!!record.spent && record.reservedBy === undefined;
	// Every asset in a spent anchor output moves or is dropped. A spendable
	// record the caller left out would be stranded in a spent output.
	const anchors = new Set(allInputs.map((record) => record.anchorOutPoint));
	const omitted = current.filter(
		(record) =>
			!record.spent &&
			anchors.has(record.anchorOutPoint) &&
			!inputKeys.has(transitionAssetKey(record)) &&
			!outputKeys.has(transitionAssetKey(record))
	);
	if (omitted.some((record) => !neverSpendable(record))) return undefined;
	const oldJoint = joint.map((expected) =>
		existing.get(transitionAssetKey(expected))
	);
	if (
		joint.some(
			(e, i) =>
				!e.watchOnly ||
				!oldJoint[i]?.watchOnly ||
				oldJoint[i]?.spent ||
				oldJoint[i]?.asset !== e.asset ||
				oldJoint[i]?.amount !== e.amount ||
				oldJoint[i]?.reservedBy
		)
	)
		return undefined;
	for (const { record } of transition.outputs) {
		const prior = existing.get(transitionAssetKey(record));
		if (prior && prior.asset !== record.asset) return undefined;
	}
	const spent = previous.filter(taken).length;
	if (
		spent &&
		(spent !== previous.length ||
			!transition.outputs.every((output) =>
				existing.has(transitionAssetKey(output.record))
			))
	)
		return undefined;
	const writes: AssetTransitionWrite[] = [...previous, ...omitted].map(
		(record) => ({ before: record, after: released(record) })
	);
	for (const record of oldJoint)
		if (record)
			writes.push({
				before: record,
				after: { ...record, spentExternally: true }
			});
	for (const { record } of transition.outputs) {
		const prior = existing.get(transitionAssetKey(record));
		const after: OwnedAssetRecord = {
			...prior,
			...record,
			scriptKeyDescriptor:
				record.scriptKeyDescriptor ?? prior?.scriptKeyDescriptor,
			anchorKeyDescriptor:
				record.anchorKeyDescriptor ?? prior?.anchorKeyDescriptor,
			scriptKeyTweak: record.scriptKeyTweak ?? prior?.scriptKeyTweak,
			// As putAsset: a replay never clears spent, and only reserveAssets
			// and releaseAssets change a reservation.
			...(prior?.watchOnly === false ? { watchOnly: false } : {}),
			...(prior?.spent ? { spent: true } : {})
		};
		if (after.spent) {
			delete after.reservedBy;
			delete after.reservedAt;
		} else {
			after.reservedBy = prior?.reservedBy;
			after.reservedAt = prior?.reservedAt;
		}
		// JSON drops undefined fields, so what is compared and indexed must too.
		writes.push({
			before: prior,
			after: JSON.parse(JSON.stringify(after)) as OwnedAssetRecord
		});
	}
	return writes;
};

export function suspendedAssetWrites(
	expected: readonly OwnedAssetRecord[],
	current: readonly OwnedAssetRecord[]
): AssetTransitionWrite[] | undefined {
	const known = new Map(current.map((r) => [transitionAssetKey(r), r]));
	const writes: AssetTransitionWrite[] = [];
	const seen = new Set<string>();
	for (const e of expected) {
		const key = transitionAssetKey(e),
			record = known.get(key);
		if (
			!record ||
			record.asset !== e.asset ||
			record.amount !== e.amount ||
			record.watchOnly !== e.watchOnly ||
			seen.has(key)
		)
			return undefined;
		seen.add(key);
		writes.push({
			before: record,
			after: { ...record, spentExternally: true }
		});
	}
	return writes.length ? writes : undefined;
}
