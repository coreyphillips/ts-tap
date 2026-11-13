export const CourierErrorCode = {
	UnsupportedCourier: 'ERR_COURIER_UNSUPPORTED',
	InvalidAddress: 'ERR_COURIER_ADDRESS',
	/** Neither `endpoint` nor `resolveEndpoint` gave a REST endpoint for the URI. */
	EndpointRequired: 'ERR_COURIER_ENDPOINT',
	Http: 'ERR_COURIER_HTTP',
	InvalidResponse: 'ERR_COURIER_RESPONSE',
	LocatorMismatch: 'ERR_COURIER_LOCATOR_MISMATCH',
	ProvenanceCycle: 'ERR_COURIER_PROVENANCE_CYCLE',
	ProofNotFound: 'ERR_COURIER_PROOF_NOT_FOUND',
	MailboxRequired: 'ERR_COURIER_MAILBOX_REQUIRED',
	MailboxAuthentication: 'ERR_MAILBOX_AUTHENTICATION',
	MailboxProtocol: 'ERR_MAILBOX_PROTOCOL',
	MailboxTimeout: 'ERR_MAILBOX_TIMEOUT',
	/** Thrown by a `MailboxStream` from `send` or `receive` once the peer or the network closed it. */
	MailboxClosed: 'ERR_MAILBOX_CLOSED',
	/**
	 * The receive stream closed before authentication finished, without a
	 * server error. Stock tapd does this: its REST WebSocket proxy does not
	 * register mailbox receipt as bidirectional, so it ends the request after
	 * the init message and the signed challenge never reaches the server.
	 * A connection dropped mid-handshake looks the same once, but against
	 * stock tapd every retry fails this way ([#46](https://github.com/coreyphillips/ts-tap/issues/46)).
	 */
	MailboxNotBidirectional: 'ERR_MAILBOX_NOT_BIDIRECTIONAL',
	InvalidFragment: 'ERR_MAILBOX_FRAGMENT',
	InvalidCiphertext: 'ERR_ECIES_CIPHERTEXT',
	Decryption: 'ERR_ECIES_DECRYPTION'
} as const;
