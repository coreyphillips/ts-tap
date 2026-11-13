import type { TapAddress } from '../address';
import type { AbortSignalLike } from '../flow';
import type { KeyDescriptor } from '../keychain';

/** Hex asset/script keys and the conventional display txid:index outpoint. */
export interface ProofLocator {
	assetId: string;
	scriptKey: string;
	anchorOutPoint: string;
	groupKey?: string;
}

export interface ReceivedProof {
	locator: ProofLocator;
	file: Buffer;
	/** Persist until the receiver has durably imported all fragment outputs. */
	mailboxMessageId?: string;
}

/**
 * Every method takes an optional AbortSignal last. Aborting rejects with
 * ERR_ABORTED, including during a retry backoff, and is passed on to the
 * injected fetch and mailbox transport.
 */
export interface Courier {
	deliverProof(
		locator: ProofLocator,
		file: Buffer,
		address?: TapAddress,
		signal?: AbortSignalLike
	): Promise<void>;
	receiveProof(
		locator: ProofLocator,
		signal?: AbortSignalLike
	): Promise<Buffer>;
	receiveGroupProof?(
		groupKey: string,
		signal?: AbortSignalLike
	): Promise<Buffer>;
	deliverProofs?(
		proofs: ReceivedProof[],
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<void>;
	/** V2 addresses discover the anchor and derived script key in the mailbox. */
	receiveAddress?(
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<ReceivedProof>;
	receiveAddressProofs?(
		address: TapAddress,
		excludeLocators?: readonly ProofLocator[],
		signal?: AbortSignalLike
	): Promise<ReceivedProof[]>;
	acknowledgeAddress?(
		address: TapAddress,
		proofs: ReceivedProof[],
		signal?: AbortSignalLike
	): Promise<void>;
}

export interface FetchResponse {
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
}

/** Subset of fetch usable in Node, React Native and browsers. */
export type CourierFetch = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body?: string;
		signal?: AbortSignalLike;
	}
) => Promise<FetchResponse>;

/**
 * A JSON WebSocket over tapd's grpc-gateway WebSocket proxy. Once the peer or
 * the network closes it, `send` and `receive` must reject with
 * `CourierErrorCode.MailboxClosed`. That is how the mailbox tells a server
 * without bidirectional streaming apart from other failures.
 */
export interface MailboxStream {
	send(message: unknown): Promise<void>;
	receive(): Promise<unknown>;
	close(): Promise<void>;
}

export interface MailboxTransport {
	/** Aborting `signal` should stop a connection still in progress. */
	connect(
		url: string,
		headers: Record<string, string>,
		signal?: AbortSignalLike
	): Promise<MailboxStream>;
}

/** Raw BIP 340 signing with the receiver key, without a Taproot tweak.
 * The digest already includes LND SignMessage's SHA256 of the challenge. */
export interface MailboxSigner {
	signChallenge(receiver: Buffer, digest: Buffer): Promise<Buffer>;
}

/** The host owns all secret key operations, including ephemeral key creation. */
export interface EcdhProvider {
	/** sharedSecret is SHA256 of the compressed ECDH point, as tapd requires. */
	ephemeralEcdh(
		receiver: Buffer
	): Promise<{ publicKey: Buffer; sharedSecret: Buffer }>;
	/** The receiver may be resolved by its public key or an explicit descriptor. */
	ecdh(receiver: Buffer | KeyDescriptor, ephemeral: Buffer): Promise<Buffer>;
	randomBytes(length: number): Promise<Buffer>;
}

/** Standard IETF ChaCha20-Poly1305, 12-byte nonce, ciphertext with its 16-byte tag. */
export interface ChaCha20Poly1305 {
	encrypt(
		key: Buffer,
		nonce: Buffer,
		plaintext: Buffer,
		aad: Buffer
	): Buffer | Promise<Buffer>;
	decrypt(
		key: Buffer,
		nonce: Buffer,
		ciphertext: Buffer,
		aad: Buffer
	): Buffer | Promise<Buffer>;
}

/**
 * Receives conditions that do not fail the call: a retried request, a
 * rejected mailbox message, a refused group universe insert. `console` and
 * the flows' Logger satisfy it.
 */
export interface CourierLogger {
	warn(message: string, error?: unknown): void;
}

export interface RetryOptions {
	/** Defaults match tapd's proof courier backoff settings. */
	attempts?: number;
	initialDelayMs?: number;
	maxDelayMs?: number;
	/** Aborting rejects the backoff promptly even if this ignores `signal`. */
	sleep?: (milliseconds: number, signal?: AbortSignalLike) => Promise<void>;
}
