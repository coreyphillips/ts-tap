export const TapchannelmsgErrorCode = {
	/** A channel record or message is malformed, or a required field is missing. */
	InvalidRecord: 'ERR_TAPCHANNELMSG_RECORD',
	/** A record, list, map or proof is larger than the channel protocol allows. */
	LimitExceeded: 'ERR_TAPCHANNELMSG_LIMIT',
	/** A map names the same HTLC index or asset ID twice. */
	DuplicateIndex: 'ERR_TAPCHANNELMSG_DUPLICATE_INDEX',
	/** A proof chunk is empty, too large, or does not fit the proof it belongs to. */
	InvalidChunk: 'ERR_TAPCHANNELMSG_CHUNK',
	/** The assembled proof does not hash to the digest its chunks named. */
	DigestMismatch: 'ERR_TAPCHANNELMSG_DIGEST',
	/** A chunk arrived after the last chunk of its proof. */
	ChunkComplete: 'ERR_TAPCHANNELMSG_CHUNK_COMPLETE',
	/** An amount is not a uint64, or a sum of amounts overflows one. */
	InvalidAmount: 'ERR_TAPCHANNELMSG_AMOUNT',
	/** The message type is not one of the four asset funding messages. */
	UnknownMessage: 'ERR_TAPCHANNELMSG_TYPE'
} as const;

export type TapchannelmsgErrorCode =
	(typeof TapchannelmsgErrorCode)[keyof typeof TapchannelmsgErrorCode];
