export const ChannelMessageErrorCode = {
	InvalidRecord: 'ERR_CHANNEL_MESSAGE_RECORD',
	LimitExceeded: 'ERR_CHANNEL_MESSAGE_LIMIT',
	DuplicateIndex: 'ERR_CHANNEL_MESSAGE_DUPLICATE_INDEX',
	InvalidChunk: 'ERR_CHANNEL_MESSAGE_CHUNK',
	DigestMismatch: 'ERR_CHANNEL_MESSAGE_DIGEST',
	ChunkComplete: 'ERR_CHANNEL_MESSAGE_CHUNK_COMPLETE',
	InvalidAmount: 'ERR_CHANNEL_MESSAGE_AMOUNT',
	UnknownMessage: 'ERR_CHANNEL_MESSAGE_TYPE'
} as const;
