/**
 * The Bitcoin an asset HTLC carries on the wire: upstream's 354 satoshis,
 * or just above the channel's dust limit when that is more. A payment that
 * settles moves it from the payer's side of the channel to the payee's for
 * good. Here on its own, so the conversion terms reach it without an import
 * cycle through the payments, which re-export it (TF2).
 */
export const carrierMsat = (dustLimitSatoshis: bigint): bigint => {
	const aboveDust = (dustLimitSatoshis + 1n) * 1000n;
	return aboveDust > 354_000n ? aboveDust : 354_000n;
};
