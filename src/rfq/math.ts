import { TapError } from '../errors';
import { U64_MAX } from '../encoding/bytes';
import { RfqErrorCode } from './errors';

/** Nonnegative coefficient / 10^scale. Rates are asset units per BTC. */
export interface FixedPoint {
	coefficient: bigint;
	scale: number;
}

export const MILLI_SATOSHIS_PER_BTC = 100_000_000_000n;
/** The pinned Go arithmetic casts decimal powers through int64. */
export const MAX_RFQ_ARITHMETIC_SCALE = 18;
export const BTC_RATE: Readonly<FixedPoint> = Object.freeze({
	// rfqmsg.MilliSatPerBtc's wire placeholder, not the conversion factor.
	coefficient: MILLI_SATOSHIS_PER_BTC,
	scale: 9
});

export const validateFixedPoint = (value: FixedPoint): void => {
	if (
		typeof value.coefficient !== 'bigint' ||
		value.coefficient < 0n ||
		!Number.isInteger(value.scale) ||
		value.scale < 0 ||
		value.scale > 255
	) {
		throw new TapError(RfqErrorCode.InvalidRate, 'invalid fixed-point value');
	}
};

export const requirePositiveRate = (value: FixedPoint): void => {
	validateFixedPoint(value);
	if (value.scale > MAX_RFQ_ARITHMETIC_SCALE) {
		throw new TapError(
			RfqErrorCode.InvalidRate,
			'rate scale exceeds pinned arithmetic range'
		);
	}
	if (value.coefficient === 0n) {
		throw new TapError(RfqErrorCode.InvalidRate, 'rate must be positive');
	}
};

export const scaleFixedPoint = (
	value: FixedPoint,
	scale: number
): FixedPoint => {
	validateFixedPoint(value);
	validateFixedPoint({ coefficient: 0n, scale });
	const difference = scale - value.scale;
	return {
		coefficient:
			difference >= 0
				? value.coefficient * 10n ** BigInt(difference)
				: value.coefficient / 10n ** BigInt(-difference),
		scale
	};
};

export const compareFixedPoint = (a: FixedPoint, b: FixedPoint): number => {
	const scale = Math.max(a.scale, b.scale);
	const left = scaleFixedPoint(a, scale).coefficient;
	const right = scaleFixedPoint(b, scale).coefficient;
	return left < right ? -1 : left > right ? 1 : 0;
};

/** Matches rfqmath.MilliSatoshiToUnits, including its output scale. */
export const milliSatoshiToUnits = (
	milliSatoshi: bigint,
	unitsPerBtc: FixedPoint
): FixedPoint => {
	checkAmount(milliSatoshi);
	requirePositiveRate(unitsPerBtc);
	return {
		coefficient:
			(milliSatoshi * unitsPerBtc.coefficient) / MILLI_SATOSHIS_PER_BTC,
		scale: unitsPerBtc.scale
	};
};

/** Matches rfqmath.UnitsToMilliSatoshi's intermediate truncation and uint64 bound. */
export const unitsToMilliSatoshi = (
	units: FixedPoint,
	unitsPerBtc: FixedPoint
): bigint => {
	validateFixedPoint(units);
	if (units.scale > MAX_RFQ_ARITHMETIC_SCALE) {
		throw new TapError(
			RfqErrorCode.InvalidRate,
			'unit scale exceeds pinned arithmetic range'
		);
	}
	requirePositiveRate(unitsPerBtc);
	const scale = Math.max(11, unitsPerBtc.scale);
	const factor = 10n ** BigInt(scale);
	const scaledUnits = scaleFixedPoint(units, scale).coefficient;
	const scaledRate = scaleFixedPoint(unitsPerBtc, scale).coefficient;
	const btc = (scaledUnits * factor) / scaledRate;
	const result = (btc * MILLI_SATOSHIS_PER_BTC) / factor;
	checkAmount(result);
	return result;
};

export const checkAmount = (amount: bigint): void => {
	if (typeof amount !== 'bigint' || amount < 0n || amount > U64_MAX) {
		throw new TapError(RfqErrorCode.Overflow, 'amount must fit uint64');
	}
};
