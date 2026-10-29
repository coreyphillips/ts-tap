import { deriveBurnKey } from '../asset/burn';
import type { VPacket } from '../tappsbt/interface';
import { TapsendErrorCode } from './errors';
import { prepareOutputAssets } from './send';
import { TapError } from '../errors';

/**
 * What tapd's FundBurn does once coins are selected: the packet's one
 * interactive simple output pays to the burn key of the first input's prev
 * ID, then the output asset is prepared. Change, if any, goes to a split
 * root output the caller adds first.
 */
export const prepareBurnPacket = (vPkt: VPacket): void => {
	const first = vPkt.inputs[0];
	if (!first) throw new TapError(TapsendErrorCode.NoInputs);
	const burnOut = vPkt.outputs.find((o) => o.interactive && o.type === 0);
	if (!burnOut)
		throw new TapError(TapsendErrorCode.NoOutputs, 'no burn output');
	burnOut.scriptKey = { pubKey: deriveBurnKey(first.prevId) };
	prepareOutputAssets(vPkt);
};
