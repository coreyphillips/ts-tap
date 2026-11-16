/** Taproot Asset address HRP per network, as defined in Go's address/params.go. */
export const TapHrp = {
	mainnet: 'tapbc',
	testnet3: 'taptb',
	testnet4: 'taptb',
	signet: 'taptb',
	regtest: 'taprt',
	simnet: 'tapsb'
} as const;

export type TapHrp = (typeof TapHrp)[keyof typeof TapHrp];

/** A network Taproot Assets runs on, by the name of its chain params in tapd. */
export type TapNetwork = keyof typeof TapHrp;

/** Whether `name` is one of the {@link TapNetwork} names. Case-sensitive. */
export const isTapNetwork = (name: unknown): name is TapNetwork =>
	typeof name === 'string' &&
	Object.prototype.hasOwnProperty.call(TapHrp, name);

const KNOWN_HRPS: ReadonlySet<string> = new Set(Object.values(TapHrp));

/** Whether `hrp` is the HRP of a supported network. Case-insensitive, like Go. */
export const isTapHrp = (hrp: string): boolean =>
	KNOWN_HRPS.has(hrp.toLowerCase());
