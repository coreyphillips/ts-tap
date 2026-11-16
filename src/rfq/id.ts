import { TapError } from '../errors';
import { expectLength } from '../encoding/bytes';
import { quoteIdToScid } from './codec';
import { RfqErrorCode } from './errors';

/** lnd aliasmgr range used by the pinned rfqmsg.NewID constructor. */
export const RFQ_ALIAS_START_HEIGHT = 16_000_000;
export const RFQ_ALIAS_END_HEIGHT = 16_250_000;

export const isQuoteIdAlias = (id: Buffer): boolean => {
	const height = quoteIdToScid(id) >> 40n;
	return (
		height >= BigInt(RFQ_ALIAS_START_HEIGHT) &&
		height < BigInt(RFQ_ALIAS_END_HEIGHT)
	);
};

/**
 * Rejection-samples an ID with a usable SCID alias. Inject a cryptographically
 * secure random-byte source. A bounded attempt count fails closed if it is broken.
 */
export const generateQuoteId = (
	randomBytes: (length: number) => Uint8Array,
	maxAttempts = 4096
): Buffer => {
	if (
		!Number.isSafeInteger(maxAttempts) ||
		maxAttempts < 1 ||
		maxAttempts > 10_000_000
	) {
		throw new TapError(
			RfqErrorCode.InvalidMessage,
			'invalid RFQ ID attempt limit'
		);
	}
	for (let i = 0; i < maxAttempts; i++) {
		const id = Buffer.from(randomBytes(32));
		expectLength(id, 32, 'random RFQ ID');
		if (isQuoteIdAlias(id)) return id;
	}
	throw new TapError(
		RfqErrorCode.InvalidMessage,
		'random source did not produce an RFQ alias'
	);
};
