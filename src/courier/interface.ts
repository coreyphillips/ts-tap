import type { TapAddress } from '../address';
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
 * Names one issuance by hex: that of the asset `assetId`, or the one that
 * created the group `groupKey` (33 bytes). Exactly one of the two is set.
 */
export interface IssuanceRef {
	assetId?: string;
	groupKey?: string;
}

export interface Courier {
	deliverProof(
		locator: ProofLocator,
		file: Buffer,
		address?: TapAddress
	): Promise<void>;
	receiveProof(locator: ProofLocator): Promise<Buffer>;
	receiveGroupProof?(groupKey: string): Promise<Buffer>;
	/**
	 * Looks up an issuance proof by asset ID or group key alone, as a file of
	 * that one proof. For a lookup someone waits on: it does not wait for a
	 * proof to appear. The caller must verify the file before trusting it.
	 */
	receiveIssuanceProof?(ref: IssuanceRef): Promise<Buffer>;
	deliverProofs?(proofs: ReceivedProof[], address: TapAddress): Promise<void>;
	/** V2 addresses discover the anchor and derived script key in the mailbox. */
	receiveAddress?(address: TapAddress): Promise<ReceivedProof>;
	receiveAddressProofs?(
		address: TapAddress,
		excludeLocators?: readonly ProofLocator[]
	): Promise<ReceivedProof[]>;
	acknowledgeAddress?(
		address: TapAddress,
		proofs: ReceivedProof[]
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
	init: { method: string; headers: Record<string, string>; body?: string }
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
	connect(url: string, headers: Record<string, string>): Promise<MailboxStream>;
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

/** Receives conditions that do not fail the call. `console` satisfies it. */
export interface CourierLogger {
	warn(message: string, error?: unknown): void;
}

export interface RetryOptions {
	/** Defaults match tapd's proof courier backoff settings. */
	attempts?: number;
	initialDelayMs?: number;
	maxDelayMs?: number;
	sleep?: (milliseconds: number) => Promise<void>;
}
