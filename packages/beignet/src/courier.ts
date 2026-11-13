import { crypto as lightningCrypto } from 'beignet/lightning';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	TapError,
	abortError,
	courier,
	encoding,
	keychain,
	tapfreighter
} from 'ts-tap';
import { BeignetKeys, BeignetErrorCode } from './keys';

/** Supplies V2 cryptography without passing private keys into ts-tap. */
export const createBeignetMailbox = (
	keys: BeignetKeys,
	stores: tapfreighter.FreighterStores,
	options: {
		transport: courier.MailboxTransport;
		randomBytes(length: number): Buffer | Promise<Buffer>;
	}
): NonNullable<courier.UniverseCourierOptions['mailbox']> => {
	const resolve = async (pubKey: Buffer): Promise<keychain.KeyDescriptor> => {
		for (const record of await stores.receives.listReceives()) {
			for (const key of [record.scriptKey, record.anchorKey]) {
				if (key.pubKey === pubKey.toString('hex'))
					return { pubKey, locator: { family: key.family, index: key.index } };
			}
		}
		throw new TapError(
			BeignetErrorCode.Key,
			'mailbox receiver key is not registered'
		);
	};
	const randomBytes = async (length: number): Promise<Buffer> => {
		const value = Buffer.from(await options.randomBytes(length));
		if (value.length !== length)
			throw new TapError(
				BeignetErrorCode.Key,
				'random source returned an invalid length'
			);
		return value;
	};
	return {
		transport: options.transport,
		signer: {
			signChallenge: async (receiver, hash) =>
				keys.signChallenge(await resolve(receiver), hash)
		},
		ecdh: {
			randomBytes,
			ecdh: async (receiver, ephemeral) =>
				keys.ecdh(
					Buffer.isBuffer(receiver) ? await resolve(receiver) : receiver,
					ephemeral
				),
			ephemeralEcdh: async (
				receiver
			): Promise<{ publicKey: Buffer; sharedSecret: Buffer }> => {
				for (let i = 0; i < 128; i++) {
					const secret = await randomBytes(32);
					if (!ecc.isPrivate(secret)) continue;
					const shared = ecc.pointMultiply(receiver, secret, true);
					if (!shared)
						throw new TapError(BeignetErrorCode.Key, 'invalid ECDH receiver');
					return {
						publicKey: Buffer.from(ecc.pointFromScalar(secret, true)!),
						sharedSecret: encoding.sha256(Buffer.from(shared))
					};
				}
				throw new TapError(
					BeignetErrorCode.Key,
					'random source failed to produce a key'
				);
			}
		},
		aead: { encrypt: lightningCrypto.encrypt, decrypt: lightningCrypto.decrypt }
	};
};

/** Structural browser/React Native WebSocket interface. Supply a platform factory. */
export interface MailboxSocket {
	send(data: string): void;
	close(): void;
	addEventListener(
		type: 'open' | 'message' | 'error' | 'close',
		listener: (event: { data?: unknown }) => void
	): void;
}

export const webSocketMailboxTransport = (
	open: (url: string, headers: Record<string, string>) => MailboxSocket,
	connectTimeoutMs = 30000
): courier.MailboxTransport => ({
	async connect(url, headers, signal): Promise<courier.MailboxStream> {
		if (signal?.aborted) throw abortError();
		const socket = open(url, headers);
		const queue: unknown[] = [];
		const waiters: {
			resolve(value: unknown): void;
			reject(error: Error): void;
		}[] = [];
		let failure: Error | undefined;
		const fail = (error: Error): void => {
			if (!failure) failure = error;
			for (const waiter of waiters.splice(0)) waiter.reject(failure);
		};
		const closed = (): void =>
			fail(
				new TapError(
					courier.CourierErrorCode.MailboxClosed,
					'mailbox socket closed'
				)
			);
		socket.addEventListener('message', (event) => {
			try {
				const value: unknown = JSON.parse(String(event.data));
				const waiter = waiters.shift();
				if (waiter) waiter.resolve(value);
				else queue.push(value);
			} catch {
				fail(
					new TapError(
						courier.CourierErrorCode.MailboxProtocol,
						'invalid mailbox message'
					)
				);
				socket.close();
			}
		});
		socket.addEventListener('close', closed);
		socket.addEventListener('error', closed);
		await new Promise<void>((resolve, reject) => {
			const onAbort = (): void => {
				clearTimeout(timer);
				reject(abortError());
				socket.close();
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener('abort', onAbort);
				reject(
					new TapError(BeignetErrorCode.Timeout, 'mailbox connection timed out')
				);
				socket.close();
			}, connectTimeoutMs);
			signal?.addEventListener('abort', onAbort, { once: true });
			const rejectConnection = (): void => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', onAbort);
				reject(
					new TapError(
						courier.CourierErrorCode.MailboxAuthentication,
						'mailbox socket connection failed'
					)
				);
			};
			socket.addEventListener('open', () => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', onAbort);
				resolve();
			});
			socket.addEventListener('error', rejectConnection);
			socket.addEventListener('close', rejectConnection);
		});
		return {
			async send(message): Promise<void> {
				if (failure) throw failure;
				socket.send(JSON.stringify(message));
			},
			async receive(): Promise<unknown> {
				if (queue.length) return queue.shift();
				if (failure) throw failure;
				return new Promise((resolve, reject) =>
					waiters.push({ resolve, reject })
				);
			},
			async close(): Promise<void> {
				socket.close();
				closed();
			}
		};
	}
});
