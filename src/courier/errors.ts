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
	InvalidFragment: 'ERR_MAILBOX_FRAGMENT',
	InvalidCiphertext: 'ERR_ECIES_CIPHERTEXT',
	Decryption: 'ERR_ECIES_DECRYPTION'
} as const;
