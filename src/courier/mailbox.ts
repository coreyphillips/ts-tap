import { parseCompressedPubKey, ecc, toXOnly } from '../crypto';
import { ByteWriter, sha256 } from '../encoding';
import { isTapError, TapError } from '../errors';
import {
	abortable,
	abortError,
	throwIfAborted,
	type AbortSignalLike
} from '../flow';
import { encodeBlockHeader, encodeTx, txid, type Proof } from '../proof';
import { CourierErrorCode } from './errors';
import { rpcBytes, type CourierHttp, jsonObject } from './http';
import type {
	MailboxSigner,
	MailboxStream,
	MailboxTransport
} from './interface';
import { proofCommitment } from './fragment';

const hexBytes = (b: Buffer): string => b.toString('hex');
const uint64 = (v: unknown): bigint => {
	if (typeof v !== 'string' || !/^(0|[1-9][0-9]*)$/.test(v))
		throw new TapError(
			CourierErrorCode.InvalidResponse,
			'expected decimal uint64'
		);
	const n = BigInt(v);
	if (n > 0xffffffffffffffffn)
		throw new TapError(CourierErrorCode.InvalidResponse, 'uint64 overflow');
	return n;
};
export interface MailboxMessage {
	id: bigint;
	payload: Buffer;
	arrivalTimestamp: bigint;
}
export interface MailboxReceiveOptions {
	/** Overall deadline for connection, handshake and first batch. Default 30 seconds. */
	timeoutMs?: number;
	startMessageIdExclusive?: bigint;
	startBlockHeightInclusive?: number;
	startTimestampExclusive?: bigint;
	/** Aborting rejects with ERR_ABORTED and closes the stream. */
	signal?: AbortSignalLike;
}

export const removeMessageChallenge = (
	receiver: Buffer,
	ids: readonly bigint[]
): Buffer => {
	const w = new ByteWriter().writeBytes(parseCompressedPubKey(receiver));
	ids.forEach((id) => w.writeU64(id));
	return sha256(w.toBuffer());
};

export const mailboxTxProof = (p: Proof): Record<string, unknown> => ({
	raw_tx_data: hexBytes(encodeTx(p.anchorTx)),
	raw_block_header_data: hexBytes(encodeBlockHeader(p.blockHeader)),
	block_height: p.blockHeight,
	merkle_proof: {
		sibling_hashes: p.txMerkleProof.nodes.map(hexBytes),
		bits: p.txMerkleProof.bits
	},
	claimed_outpoint: {
		txid: hexBytes(txid(p.anchorTx)),
		output_index: p.inclusionProof.outputIndex
	},
	internal_key: hexBytes(p.inclusionProof.internalKey),
	merkle_root: hexBytes(proofCommitment(p).merkleRoot)
});

export class AuthMailbox {
	constructor(
		private readonly http: CourierHttp,
		private readonly transport: MailboxTransport,
		private readonly signer: MailboxSigner
	) {
		if (!http.authMailbox) throw new TapError(CourierErrorCode.MailboxRequired);
	}

	async info(signal?: AbortSignalLike): Promise<Record<string, unknown>> {
		return this.http.request(
			'/v1/taproot-assets/mailbox/info',
			undefined,
			signal
		);
	}

	async send(
		receiver: Buffer,
		payload: Buffer,
		proof: Proof,
		signal?: AbortSignalLike
	): Promise<bigint> {
		parseCompressedPubKey(receiver);
		const response = await this.http.request(
			'/v1/taproot-assets/mailbox/send',
			{
				receiver_id: hexBytes(receiver),
				encrypted_payload: hexBytes(payload),
				tx_proof: mailboxTxProof(proof)
			},
			signal
		);
		return uint64(response.message_id ?? response.messageId);
	}

	private async signature(
		receiver: Buffer,
		challenge: Buffer
	): Promise<Buffer> {
		if (challenge.length !== 32)
			throw new TapError(
				CourierErrorCode.MailboxAuthentication,
				'invalid challenge'
			);
		// tapd uses LND SignMessage/VerifyMessage, which SHA256 the supplied
		// challenge before applying BIP340 (receive and removal both do this).
		const digest = sha256(challenge);
		const sig = await this.signer.signChallenge(receiver, digest);
		if (sig.length !== 64 || !ecc.verifySchnorr(digest, toXOnly(receiver), sig))
			throw new TapError(
				CourierErrorCode.MailboxAuthentication,
				'invalid mailbox signature'
			);
		return sig;
	}

	async remove(
		receiver: Buffer,
		ids: readonly bigint[],
		signal?: AbortSignalLike
	): Promise<bigint> {
		throwIfAborted(signal);
		const signature = await abortable(
			this.signature(receiver, removeMessageChallenge(receiver, ids)),
			signal
		);
		const response = await this.http.request(
			'/v1/taproot-assets/mailbox/remove',
			{
				receiver_id: hexBytes(receiver),
				message_ids: ids.map(String),
				signature: hexBytes(signature)
			},
			signal
		);
		return uint64(response.num_removed ?? response.numRemoved ?? '0');
	}

	/** Polls existing messages, then closes the stream after its first authenticated batch. */
	async receive(
		receiver: Buffer,
		options: MailboxReceiveOptions = {}
	): Promise<MailboxMessage[]> {
		parseCompressedPubKey(receiver);
		const { signal } = options;
		throwIfAborted(signal);
		const url =
			this.http.endpoint.replace(/^http/, 'ws') +
			'/v1/taproot-assets/mailbox/receive?method=POST';
		const timeout = options.timeoutMs ?? 30_000;
		if (!Number.isFinite(timeout) || timeout <= 0)
			throw new TapError(CourierErrorCode.MailboxTimeout, 'invalid timeout');
		const deadline = Date.now() + timeout;
		const bounded = <T>(operation: Promise<T>): Promise<T> =>
			new Promise((resolve, reject) => {
				const onAbort = (): void => {
					clearTimeout(timer);
					reject(abortError());
				};
				const done = (): void => {
					clearTimeout(timer);
					signal?.removeEventListener('abort', onAbort);
				};
				const timer = setTimeout(
					() => {
						signal?.removeEventListener('abort', onAbort);
						reject(
							new TapError(
								CourierErrorCode.MailboxTimeout,
								'mailbox receive timed out'
							)
						);
					},
					Math.max(0, deadline - Date.now())
				);
				if (signal?.aborted) onAbort();
				else signal?.addEventListener('abort', onAbort, { once: true });
				operation.then(
					(value) => {
						done();
						resolve(value);
					},
					(error) => {
						done();
						reject(signal?.aborted ? abortError() : error);
					}
				);
			});
		const close = async (stream: MailboxStream): Promise<void> => {
			try {
				await bounded(Promise.resolve().then(() => stream.close()));
			} catch {
				// Cleanup must not mask the receive result or outlive its deadline.
			}
		};
		let finished = false;
		let connected: MailboxStream | undefined;
		let authenticated = false;
		let challenged = false;
		try {
			const stream = await bounded(
				this.transport.connect(url, this.http.headers, signal).then((value) => {
					// The transport may finish connecting after our deadline. Kept
					// here rather than after bounded(), so an abort landing in
					// between still closes the stream.
					if (finished) void close(value);
					else connected = value;
					return value;
				})
			);
			await bounded(
				stream.send({
					init: {
						receiver_id: hexBytes(receiver),
						start_message_id_exclusive: String(
							options.startMessageIdExclusive ?? 0n
						),
						start_block_height_inclusive:
							options.startBlockHeightInclusive ?? 1,
						start_timestamp_exclusive: String(
							options.startTimestampExclusive ?? 0n
						)
					}
				})
			);
			for (;;) {
				const raw = await bounded(stream.receive());
				const envelope = jsonObject(
					typeof raw === 'string' ? JSON.parse(raw) : raw
				);
				if (envelope.error)
					throw new TapError(
						CourierErrorCode.MailboxProtocol,
						'mailbox stream error'
					);
				const msg = jsonObject(envelope.result ?? envelope);
				if (msg.challenge) {
					if (challenged || authenticated)
						throw new TapError(
							CourierErrorCode.MailboxProtocol,
							'repeated challenge'
						);
					challenged = true;
					const challenge = jsonObject(msg.challenge);
					const signature = await bounded(
						this.signature(
							receiver,
							rpcBytes(challenge.challenge_hash ?? challenge.challengeHash)
						)
					);
					await bounded(
						stream.send({ auth_sig: { signature: hexBytes(signature) } })
					);
				} else if (msg.auth_success === true || msg.authSuccess === true) {
					if (!challenged || authenticated)
						throw new TapError(
							CourierErrorCode.MailboxProtocol,
							'unexpected authentication'
						);
					authenticated = true;
				} else if (msg.messages) {
					if (!authenticated)
						throw new TapError(
							CourierErrorCode.MailboxAuthentication,
							'messages arrived before authentication'
						);
					const list = jsonObject(msg.messages).messages ?? [];
					if (!Array.isArray(list))
						throw new TapError(
							CourierErrorCode.MailboxProtocol,
							'invalid message list'
						);
					return list.map((value) => {
						const item = jsonObject(value);
						return {
							id: uint64(item.message_id ?? item.messageId),
							payload: rpcBytes(
								item.encrypted_payload ?? item.encryptedPayload
							),
							arrivalTimestamp: BigInt(
								String(item.arrival_timestamp ?? item.arrivalTimestamp ?? '0')
							)
						};
					});
				} else if (msg.eos !== undefined) {
					if (!authenticated)
						throw new TapError(
							CourierErrorCode.MailboxAuthentication,
							'stream ended before authentication'
						);
					return [];
				} else
					throw new TapError(
						CourierErrorCode.MailboxProtocol,
						'unknown stream message'
					);
			}
		} catch (error) {
			// A server that rejects the handshake sends an error first. A bare
			// close here is the proxy ending a stream it treats as one-way.
			if (
				connected &&
				!authenticated &&
				isTapError(error, CourierErrorCode.MailboxClosed)
			)
				throw new TapError(
					CourierErrorCode.MailboxNotBidirectional,
					challenged
						? 'mailbox stream closed after the challenge, before authentication; the server does not support bidirectional mailbox streams'
						: 'mailbox stream closed before the challenge; the server does not support bidirectional mailbox streams'
				);
			throw error;
		} finally {
			finished = true;
			if (connected) await close(connected);
		}
	}
}
