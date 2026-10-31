import type { AssetTransition, OwnedAssetRecord } from './interface';
import { assetId, decodeAsset, isBurn, isUnSpendable } from '../asset';

function prunableRecord(record: OwnedAssetRecord): boolean {
	try {
		if (!/^(?:[0-9a-fA-F]{2})+$/.test(record.asset)) return false;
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
}

export const transitionAssetKey = (record: OwnedAssetRecord): string =>
	`${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;
/** Validate and stage the entire update before a storage backend writes any record. */
export function prepareAssetTransition(
	transition: AssetTransition,
	current: readonly OwnedAssetRecord[]
): OwnedAssetRecord[] | undefined {
	if (
		!transition.reservationId ||
		new Set(transition.inputs.map(transitionAssetKey)).size !==
			transition.inputs.length ||
		new Set(transition.outputs.map((o) => transitionAssetKey(o.record)))
			.size !== transition.outputs.length ||
		transition.outputs.some((o) => !Buffer.isBuffer(o.file) || !o.file.length)
	)
		return undefined;
	const existing = new Map(
		current.map((record) => [transitionAssetKey(record), record])
	);
	const inputKeys = new Set(transition.inputs.map(transitionAssetKey));
	const inputAnchors = new Set(
		transition.inputs.map((record) => record.anchorOutPoint)
	);
	const omitted = current.filter(
		(record) =>
			!record.spent &&
			inputAnchors.has(record.anchorOutPoint) &&
			!inputKeys.has(transitionAssetKey(record))
	);
	if (omitted.some((record) => !prunableRecord(record))) return undefined;
	if (
		transition.outputs.some((o) => inputKeys.has(transitionAssetKey(o.record)))
	)
		return undefined;
	const previous = transition.inputs.map((expected) =>
		existing.get(transitionAssetKey(expected))
	);
	if (
		previous.some(
			(record, index) =>
				!record ||
				record.asset !== transition.inputs[index].asset ||
				record.amount !== transition.inputs[index].amount ||
				record.watchOnly ||
				(!record.spent && record.reservedBy !== transition.reservationId)
		)
	)
		return undefined;
	const outputsExist = transition.outputs.every(
		(o) => existing.get(transitionAssetKey(o.record))?.asset === o.record.asset
	);
	if (
		previous.some((record) => record!.spent) &&
		(!previous.every((record) => record!.spent) || !outputsExist)
	)
		return undefined;
	const updates: OwnedAssetRecord[] = previous.map((record) => ({
		...record!,
		spent: true,
		reservedBy: undefined
	}));
	for (const record of omitted)
		updates.push({ ...record, spent: true, reservedBy: undefined });
	for (const { record } of transition.outputs) {
		const prior = existing.get(transitionAssetKey(record));
		if (prior && prior.asset !== record.asset) return undefined;
		updates.push({
			...prior,
			...record,
			scriptKeyDescriptor:
				record.scriptKeyDescriptor ?? prior?.scriptKeyDescriptor,
			anchorKeyDescriptor:
				record.anchorKeyDescriptor ?? prior?.anchorKeyDescriptor,
			scriptKeyTweak: record.scriptKeyTweak ?? prior?.scriptKeyTweak,
			...(prior?.watchOnly === false ? { watchOnly: false } : {}),
			...(prior?.spent ? { spent: true } : {}),
			...(prior?.reservedBy && !prior.spent
				? { reservedBy: prior.reservedBy }
				: {})
		});
	}
	return updates;
}
