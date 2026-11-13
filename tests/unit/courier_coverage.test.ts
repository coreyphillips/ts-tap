import { expect } from 'chai';
import { createCipheriv, createDecipheriv } from 'crypto';
import {
	AuthMailbox,
	CourierErrorCode,
	CourierHttp,
	UniverseRpcCourier,
	decodeSendFragment,
	deriveUniqueScriptKey,
	encodeSendFragment,
	fragmentFromProof,
	openFragment,
	proofLocator,
	type ChaCha20Poly1305,
	type CourierFetch,
	type EcdhProvider,
	type FetchResponse,
	type MailboxSigner,
	type MailboxStream,
	type ReceivedProof,
	type UniverseCourierOptions
} from '../../src/courier';
import { ecc } from '../../src/crypto';
import { sha256 } from '../../src/encoding';
import { isTapError, type TapErrorCode } from '../../src/errors';
import {
	anchorOutputKey,
	decodeFile,
	decodeProof,
	encodeFile,
	encodeProof,
	fileProofAt,
	newFile,
	txid,
	type Proof
} from '../../src/proof';
import {
	assetCommitmentKey,
	formatOutPoint,
	genesisId,
	tapCommitmentKey
} from '../../src/asset';
import { newAddress, type TapAddress } from '../../src/address';
import { TapCommitment } from '../../src/commitment';
import { readTestdata } from '../helpers';

const aead: ChaCha20Poly1305 = {
	encrypt(key, nonce, plaintext, aad): Buffer {
		const cipher = createCipheriv('chacha20-poly1305', key, nonce, {
			authTagLength: 16
		});
		cipher.setAAD(aad, { plaintextLength: plaintext.length });
		return Buffer.concat([
			cipher.update(plaintext),
			cipher.final(),
			cipher.getAuthTag()
		]);
	},
	decrypt(key, nonce, ciphertext, aad): Buffer {
		const cipher = createDecipheriv('chacha20-poly1305', key, nonce, {
			authTagLength: 16
		});
		cipher.setAAD(aad, { plaintextLength: ciphertext.length - 16 });
		cipher.setAuthTag(ciphertext.subarray(-16));
		return Buffer.concat([
			cipher.update(ciphertext.subarray(0, -16)),
			cipher.final()
		]);
	}
};
const scalar = Buffer.alloc(32, 3);
const receiver = Buffer.from(ecc.pointFromScalar(scalar, true)!);
const ephemeral = Buffer.alloc(32, 7);
const ecdh: EcdhProvider = {
	async ephemeralEcdh(remote) {
		return {
			publicKey: Buffer.from(ecc.pointFromScalar(ephemeral, true)!),
			sharedSecret: sha256(
				Buffer.from(ecc.pointMultiply(remote, ephemeral, true)!)
			)
		};
	},
	async ecdh(_receiver, remote) {
		return sha256(Buffer.from(ecc.pointMultiply(remote, scalar, true)!));
	},
	async randomBytes(length) {
		return Buffer.alloc(length, 9);
	}
};
const signature = (challenge: Buffer): Buffer =>
	Buffer.from(ecc.signSchnorr(challenge, scalar, Buffer.alloc(32)));
const signer: MailboxSigner = {
	async signChallenge(_r, h): Promise<Buffer> {
		return signature(h);
	}
};
const keyFor = (n: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);

const assertCode = async (
	fn: () => Promise<unknown>,
	code: TapErrorCode
): Promise<void> => {
	try {
		await fn();
	} catch (error) {
		expect(isTapError(error, code), String(error)).to.equal(true);
		return;
	}
	throw new Error(`expected ${code}`);
};
const reply = (status: number, body: unknown): FetchResponse => ({
	ok: status === 200,
	status,
	json: async (): Promise<unknown> => body
});
const genesisProof = (): Proof =>
	fileProofAt(
		decodeFile(Buffer.from(readTestdata('proof-file.hex').trim(), 'hex')),
		0
	);

interface Call {
	url: string;
	method: string;
	body?: Record<string, unknown>;
}

/**
 * A REST universe that stores posted leaves by URL and records every request.
 * `route` answers a request before the store does, when it returns a response.
 */
class Universe {
	readonly calls: Call[] = [];
	readonly proofs = new Map<string, string>();
	route?: (call: Call) => FetchResponse | undefined;
	readonly fetch: CourierFetch = async (url, init) => {
		const call: Call = {
			url,
			method: init.method,
			body: init.body ? JSON.parse(init.body) : undefined
		};
		this.calls.push(call);
		const routed = this.route?.(call);
		if (routed) return routed;
		if (url.includes('/mailbox/send')) return reply(200, { message_id: '7' });
		const leaf = call.body?.asset_leaf as { proof: string } | undefined;
		if (leaf) this.proofs.set(url, leaf.proof);
		const proof = this.proofs.get(url);
		return proof
			? reply(200, { asset_leaf: { proof } })
			: reply(404, { code: 5, message: 'not found' });
	};
	paths(method: string, part: string): string[] {
		return this.calls
			.filter((c) => c.method === method && c.url.includes(part))
			.map((c) => new URL(c.url).pathname);
	}
}

const service = (
	server: Universe,
	uri = 'authmailbox+universerpc://h:1',
	extra: Partial<UniverseCourierOptions> = {}
): UniverseRpcCourier =>
	new UniverseRpcCourier(uri, {
		fetch: server.fetch,
		endpoint: 'http://localhost:8089',
		retry: { attempts: 2, sleep: async (): Promise<void> => {} },
		mailbox: {
			transport: {
				async connect(): Promise<MailboxStream> {
					throw new Error('not used');
				}
			},
			signer,
			ecdh,
			aead
		},
		...extra
	});

/**
 * Genesis proofs of `count` distinct assets committed in one anchor output and
 * paid to a V2 address, so their fragments share an outpoint and asset root.
 */
const v2Delivery = (
	count: number
): { destination: TapAddress; proofs: Proof[]; received: ReceivedProof[] } => {
	const base = genesisProof();
	const destination = newAddress({
		version: 2,
		hrp: 'taprt',
		genesis: base.asset.genesis,
		amount: base.asset.amount,
		assetVersion: base.asset.version,
		scriptKey: receiver,
		internalKey: base.inclusionProof.internalKey,
		proofCourierAddr: 'authmailbox+universerpc://h:1'
	});
	const proofs = Array.from({ length: count }, (_, i) => {
		const p = decodeProof(encodeProof(base));
		if (i) p.asset.genesis = { ...p.asset.genesis, tag: `${i}` };
		p.asset.scriptKey = deriveUniqueScriptKey(
			receiver,
			genesisId(p.asset.genesis)
		);
		return p;
	});
	const tree = TapCommitment.fromAssets(
		2,
		proofs.map((p) => p.asset)
	);
	const outputKey = anchorOutputKey({
		outputIndex: base.inclusionProof.outputIndex,
		internalKey: base.inclusionProof.internalKey,
		commitment: tree
	});
	for (const p of proofs) {
		p.inclusionProof.commitmentProof!.proof = tree.proof(
			tapCommitmentKey(p.asset),
			assetCommitmentKey(p.asset)
		).proof;
		p.inclusionProof.commitmentProof!.tapSiblingPreimage = undefined;
		p.anchorTx.txOut[p.inclusionProof.outputIndex].pkScript = Buffer.concat([
			Buffer.from([0x51, 0x20]),
			outputKey.subarray(1)
		]);
	}
	const received = proofs.map((p) => ({
		locator: proofLocator(p),
		file: encodeFile(newFile(0, [p]))
	}));
	return { destination, proofs, received };
};

const sealedFragment = async (call: Call): Promise<Buffer> =>
	openFragment(
		receiver,
		Buffer.from(call.body!.encrypted_payload as string, 'hex'),
		ecdh,
		aead
	);

describe('universe courier deliverProofs and fragments', () => {
	it('delivers each proof of a V1 address without touching the mailbox', async () => {
		const server = new Universe();
		const { destination, received } = v2Delivery(2);
		await service(server).deliverProofs(received, {
			...destination,
			version: 1
		});
		expect(server.paths('POST', '/universe/proofs/asset-id/')).to.deep.equal(
			received.map((r) => {
				const [hash, index] = r.locator.anchorOutPoint.split(':');
				return `/v1/taproot-assets/universe/proofs/asset-id/${r.locator.assetId}/${hash}/${index}/${r.locator.scriptKey}`;
			})
		);
		expect(server.paths('POST', '/mailbox/')).to.deep.equal([]);
	});

	it('sends one sealed fragment after a V2 single-proof delivery', async () => {
		const server = new Universe();
		const { destination, proofs, received } = v2Delivery(1);
		await service(server).deliverProof(
			received[0].locator,
			received[0].file,
			destination
		);
		expect(server.calls.map((c) => new URL(c.url).pathname)).to.deep.equal([
			server.paths('POST', '/asset-id/')[0],
			'/v1/taproot-assets/mailbox/send'
		]);
		const send = server.calls[1];
		expect(send.body!.receiver_id).to.equal(receiver.toString('hex'));
		const claimed = (send.body!.tx_proof as Record<string, unknown>)
			.claimed_outpoint as { txid: string; output_index: number };
		// A REST bytes field, so the hash is in internal order, not display order.
		expect(claimed).to.deep.equal({
			txid: txid(proofs[0].anchorTx).toString('hex'),
			output_index: proofs[0].inclusionProof.outputIndex
		});
		expect(await sealedFragment(send)).to.deep.equal(
			encodeSendFragment(fragmentFromProof(proofs[0], destination))
		);
	});

	it('merges proofs that share an anchor into one fragment, after every upload', async () => {
		const server = new Universe();
		const { destination, proofs, received } = v2Delivery(2);
		await service(server).deliverProofs(received, destination);
		const methods = server.calls.map((c) =>
			c.url.includes('/mailbox/send') ? 'send' : 'upload'
		);
		expect(methods).to.deep.equal(['upload', 'upload', 'send']);
		const fragment = decodeSendFragment(await sealedFragment(server.calls[2]));
		expect(
			fragment.outputs.map((o) => o.assetId.toString('hex'))
		).to.deep.equal(
			proofs.map((p) => genesisId(p.asset.genesis).toString('hex'))
		);
		expect(formatOutPoint(fragment.outPoint)).to.equal(
			received[0].locator.anchorOutPoint
		);
	});

	it('refuses to merge proofs at different anchors and sends nothing to the mailbox', async () => {
		const server = new Universe();
		const { destination, proofs, received } = v2Delivery(2);
		proofs[1].anchorTx.lockTime++;
		received[1] = {
			locator: proofLocator(proofs[1]),
			file: encodeFile(newFile(0, [proofs[1]]))
		};
		expect(received[1].locator.anchorOutPoint).to.not.equal(
			received[0].locator.anchorOutPoint
		);
		await assertCode(
			() => service(server).deliverProofs(received, destination),
			CourierErrorCode.InvalidFragment
		);
		expect(server.paths('POST', '/mailbox/')).to.deep.equal([]);
	});

	it('requires a mailbox for a V2 delivery and outputs for a fragment', async () => {
		const { destination, received } = v2Delivery(1);
		const plain = new Universe();
		await assertCode(
			() =>
				new UniverseRpcCourier('universerpc://h:1', {
					fetch: plain.fetch,
					endpoint: 'http://localhost:8089',
					retry: { attempts: 1 }
				}).deliverProofs(received, destination),
			CourierErrorCode.MailboxRequired
		);
		// The proofs are uploaded before the missing mailbox is noticed.
		expect(plain.paths('POST', '/asset-id/')).to.have.length(1);

		const empty = new Universe();
		await assertCode(
			() => service(empty).deliverProofs([], destination),
			CourierErrorCode.InvalidFragment
		);
		expect(empty.calls).to.deep.equal([]);
	});

	it('retries a transient mailbox send failure', async () => {
		const server = new Universe();
		let refusals = 1;
		server.route = (call): FetchResponse | undefined =>
			call.url.includes('/mailbox/send') && refusals-- > 0
				? reply(503, { code: 14, message: 'unavailable' })
				: undefined;
		const { destination, received } = v2Delivery(1);
		await service(server).deliverProofs(received, destination);
		expect(server.paths('POST', '/mailbox/send')).to.have.length(2);
	});
});

describe('universe courier group key upload and fetch', () => {
	const groupKey = keyFor(5);
	const groupHex = groupKey.toString('hex');
	const grouped = (): Proof => {
		const p = genesisProof();
		p.asset.groupKey = { groupPubKey: groupKey };
		p.groupKeyReveal = {
			version: 0,
			rawKey: groupKey,
			tapscriptRoot: Buffer.alloc(0)
		};
		return p;
	};
	const delivered = async (): Promise<{
		server: Universe;
		client: UniverseRpcCourier;
		loc: ReturnType<typeof proofLocator>;
		bytes: Buffer;
		paths: { asset: string; group: string };
	}> => {
		const p = grouped();
		const loc = proofLocator(p);
		const bytes = encodeFile(newFile(0, [p]));
		const server = new Universe();
		const client = service(server, 'universerpc://h:1', { mailbox: undefined });
		await client.deliverProof(loc, bytes);
		const [hash, index] = loc.anchorOutPoint.split(':');
		const tail = `${hash}/${index}/${loc.scriptKey}`;
		const base = '/v1/taproot-assets/universe/proofs';
		return {
			server,
			client,
			loc,
			bytes,
			paths: {
				asset: `${base}/asset-id/${loc.assetId}/${tail}`,
				group: `${base}/group-key/${groupHex}/${tail}`
			}
		};
	};

	it('uploads a grouped proof to the asset ID universe, then the group universe', async () => {
		const { server, loc, paths } = await delivered();
		expect(loc.groupKey).to.equal(groupHex);
		expect(server.paths('POST', '/universe/proofs/')).to.deep.equal([
			paths.asset,
			paths.group
		]);
	});

	it('fetches a grouped proof from the group universe first', async () => {
		const { server, client, loc, bytes, paths } = await delivered();
		server.calls.length = 0;
		expect(await client.receiveProof(loc)).to.deep.equal(bytes);
		expect(server.paths('GET', '/universe/proofs/')).to.deep.equal([
			paths.group
		]);
	});

	it('falls back to the asset ID universe when the group copy is missing or different', async () => {
		const { server, client, loc, bytes, paths } = await delivered();
		const url = `http://localhost:8089${paths.group}`;
		for (const stored of [
			undefined,
			encodeProof(
				decodeProof(Buffer.from(readTestdata('proof.hex').trim(), 'hex'))
			).toString('hex')
		]) {
			if (stored) server.proofs.set(url, stored);
			else server.proofs.delete(url);
			server.calls.length = 0;
			expect(await client.receiveProof(loc)).to.deep.equal(bytes);
			expect(server.paths('GET', '/universe/proofs/')).to.deep.equal([
				paths.group,
				paths.asset
			]);
		}
	});

	it('does not fall back when the group universe fails another way', async () => {
		const { server, client, loc } = await delivered();
		server.route = (call): FetchResponse | undefined =>
			call.method === 'GET' && call.url.includes('/group-key/')
				? reply(400, { code: 3, message: 'bad request' })
				: undefined;
		server.calls.length = 0;
		await assertCode(() => client.receiveProof(loc), CourierErrorCode.Http);
		expect(server.paths('GET', '/asset-id/')).to.deep.equal([]);
	});
});

describe('universe courier group leaf pagination', () => {
	const groupHex = keyFor(5).toString('hex');
	it('stops at maxProofs when every page claims more', async () => {
		const server = new Universe();
		const unrelated = encodeProof(genesisProof()).toString('hex');
		server.route = (call): FetchResponse | undefined =>
			call.url.includes('/universe/leaves/group-key/')
				? reply(200, { leaves: [{ proof: unrelated }], hasMore: true })
				: undefined;
		await assertCode(
			() =>
				service(server, 'universerpc://h:1', {
					mailbox: undefined,
					maxProofs: 250
				}).receiveGroupProof(groupHex),
			CourierErrorCode.ProofNotFound
		);
		expect(
			server.calls.map((c) => new URL(c.url).searchParams.get('offset'))
		).to.deep.equal(['0', '100', '200']);
	});

	it('rejects a page without a leaves list', async () => {
		const server = new Universe();
		server.route = (): FetchResponse => reply(200, { has_more: true });
		await assertCode(
			() =>
				service(server, 'universerpc://h:1', {
					mailbox: undefined
				}).receiveGroupProof(groupHex),
			CourierErrorCode.InvalidResponse
		);
		expect(server.calls).to.have.length(1);
	});
});

class FakeStream implements MailboxStream {
	readonly sent: Record<string, unknown>[] = [];
	closed = false;
	constructor(private readonly responses: unknown[]) {}
	async send(message: unknown): Promise<void> {
		this.sent.push(message as Record<string, unknown>);
	}
	async receive(): Promise<unknown> {
		if (!this.responses.length) throw new Error('unexpected stream read');
		return this.responses.shift();
	}
	async close(): Promise<void> {
		this.closed = true;
	}
}

describe('authenticated mailbox envelopes and removal', () => {
	const challenge = {
		result: {
			challenge: { challenge_hash: Buffer.alloc(32, 5).toString('hex') }
		}
	};
	const authenticated = { result: { auth_success: true } };
	const over = (stream: MailboxStream, fetch?: CourierFetch): AuthMailbox =>
		new AuthMailbox(
			new CourierHttp('authmailbox+universerpc://h:1', {
				fetch: fetch ?? new Universe().fetch,
				endpoint: 'https://h:8089'
			}),
			{
				async connect(): Promise<MailboxStream> {
					return stream;
				}
			},
			signer
		);

	it('returns no messages on eos after authentication and closes the stream', async () => {
		const stream = new FakeStream([
			challenge,
			authenticated,
			{ result: { eos: {} } }
		]);
		expect(await over(stream).receive(receiver)).to.deep.equal([]);
		expect(stream.sent).to.have.length(2);
		expect(stream.closed).to.equal(true);
	});

	it('rejects eos before authentication', async () => {
		const stream = new FakeStream([challenge, { result: { eos: {} } }]);
		await assertCode(
			() => over(stream).receive(receiver),
			CourierErrorCode.MailboxAuthentication
		);
		expect(stream.closed).to.equal(true);
	});

	it('reports an error envelope after authentication as a protocol error', async () => {
		const stream = new FakeStream([
			challenge,
			authenticated,
			{ error: { code: 13, message: 'internal' } }
		]);
		await assertCode(
			() => over(stream).receive(receiver),
			CourierErrorCode.MailboxProtocol
		);
		expect(stream.closed).to.equal(true);
	});

	it('accepts string frames and camelCase fields', async () => {
		const stream = new FakeStream([
			JSON.stringify({
				challenge: { challengeHash: Buffer.alloc(32, 5).toString('hex') }
			}),
			JSON.stringify({ authSuccess: true }),
			JSON.stringify({
				messages: {
					messages: [
						{ messageId: '3', encryptedPayload: 'abcd', arrivalTimestamp: '4' }
					]
				}
			})
		]);
		expect(await over(stream).receive(receiver)).to.deep.equal([
			{ id: 3n, payload: Buffer.from('abcd', 'hex'), arrivalTimestamp: 4n }
		]);
	});

	describe('a failing remove', () => {
		const ids = [5n];
		it('surfaces an HTTP failure', async () => {
			const server = new Universe();
			server.route = (): FetchResponse =>
				reply(500, { code: 13, message: 'database closed' });
			await assertCode(
				() => over(new FakeStream([]), server.fetch).remove(receiver, ids),
				CourierErrorCode.Http
			);
			expect(server.paths('POST', '/mailbox/remove')).to.have.length(1);
		});

		it('rejects a malformed removal count', async () => {
			const server = new Universe();
			server.route = (): FetchResponse => reply(200, { num_removed: '-1' });
			await assertCode(
				() => over(new FakeStream([]), server.fetch).remove(receiver, ids),
				CourierErrorCode.InvalidResponse
			);
		});

		it('sends nothing when the signer returns an invalid signature', async () => {
			const server = new Universe();
			const mailbox = new AuthMailbox(
				new CourierHttp('authmailbox+universerpc://h:1', {
					fetch: server.fetch,
					endpoint: 'https://h:8089'
				}),
				{
					async connect(): Promise<MailboxStream> {
						throw new Error('not used');
					}
				},
				{
					async signChallenge(): Promise<Buffer> {
						return Buffer.alloc(64, 1);
					}
				}
			);
			await assertCode(
				() => mailbox.remove(receiver, ids),
				CourierErrorCode.MailboxAuthentication
			);
			expect(server.calls).to.deep.equal([]);
		});

		it('fails acknowledgeAddress with the remove error', async () => {
			const server = new Universe();
			server.route = (call): FetchResponse | undefined =>
				call.url.includes('/mailbox/remove')
					? reply(503, { code: 14, message: 'unavailable' })
					: undefined;
			const { destination, received } = v2Delivery(1);
			await assertCode(
				() =>
					service(server).acknowledgeAddress(destination, [
						{ ...received[0], mailboxMessageId: '9' }
					]),
				CourierErrorCode.Http
			);
			expect(server.calls.map((c) => c.body!.message_ids)).to.deep.equal([
				['9']
			]);
		});
	});
});
