import { expect } from 'chai';
import { createCipheriv, createDecipheriv } from 'crypto';
import {
	AuthMailbox,
	CourierErrorCode,
	CourierHttp,
	MemoryCourier,
	UniverseRpcCourier,
	decodeSendFragment,
	decryptEcies,
	deriveUniqueScriptKey,
	encodeSendFragment,
	fragmentFromProof,
	encryptEcies,
	hChaCha20,
	locatorKey,
	openFragment,
	proofLocator,
	removeMessageChallenge,
	sealFragment,
	type ChaCha20Poly1305,
	type CourierFetch,
	type EcdhProvider,
	type FetchResponse,
	type MailboxMessage,
	type MailboxStream,
	type MailboxTransport,
	type SendFragment,
	type RetryOptions
} from '../../src/courier';
import { ecc } from '../../src/crypto';
import { sha256, ByteWriter } from '../../src/encoding';
import {
	decodeFile,
	decodeProof,
	encodeFile,
	encodeProof,
	fileProofAt,
	anchorOutputKey,
	verifyFile,
	fileLastProof,
	newFile,
	txid,
	type Proof,
	type File
} from '../../src/proof';
import { isTapError, TapError, type TapErrorCode } from '../../src/errors';
import {
	formatOutPoint,
	genesisId,
	tapCommitmentKey,
	assetCommitmentKey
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
const pub = Buffer.from(ecc.pointFromScalar(ephemeral, true)!);
const ecdh: EcdhProvider = {
	async ephemeralEcdh(remote) {
		return {
			publicKey: pub,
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
const loadFile = (): Buffer =>
	Buffer.from(readTestdata('proof-file.hex').trim(), 'hex');
const sampleProof = (): Proof =>
	decodeProof(Buffer.from(readTestdata('proof.hex').trim(), 'hex'));

class MockUniverse {
	readonly calls: {
		url: string;
		method: string;
		body?: { asset_leaf: { proof: string } };
	}[] = [];
	readonly proofs = new Map<string, string>();
	failures: number[] = [];
	/** Answers a request before the default store does, when it returns a response. */
	route?: (url: string, method: string) => FetchResponse | undefined;
	readonly fetch: CourierFetch = async (url, init) => {
		const body = init.body ? JSON.parse(init.body) : undefined;
		this.calls.push({ url, method: init.method, body });
		const status = this.failures.shift();
		if (status) return { ok: false, status, json: async () => ({}) };
		const routed = this.route?.(url, init.method);
		if (routed) return routed;
		if (url.endsWith('/info'))
			return {
				ok: true,
				status: 200,
				json: async () => ({ runtime_id: 'test' })
			};
		if (body) this.proofs.set(url, body.asset_leaf.proof);
		const proof = this.proofs.get(url);
		return {
			ok: !!proof,
			status: proof ? 200 : 404,
			json: async () => ({ asset_leaf: { proof } })
		};
	};
}
const courier = (server: MockUniverse): UniverseRpcCourier =>
	new UniverseRpcCourier('universerpc://localhost:10029', {
		fetch: server.fetch,
		endpoint: 'http://localhost:8089',
		retry: { attempts: 1 }
	});

describe('courier ECIES', () => {
	it('matches the HChaCha20 draft test vector', () => {
		expect(
			hChaCha20(
				Buffer.from(
					'000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
					'hex'
				),
				Buffer.from('000000090000004a0000000031415927', 'hex')
			).toString('hex')
		).to.equal(
			'82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc'
		);
	});
	it('round trips with ECDH, HKDF and XChaCha20 and authenticates every part', async () => {
		const message = Buffer.from('receiver needs this fragment');
		const sealed = await sealFragment(receiver, message, ecdh, aead);
		expect(sealed.subarray(0, 2).toString('hex')).to.equal('0121');
		expect(sealed.subarray(2, 35)).to.deep.equal(pub);
		expect(await openFragment(receiver, sealed, ecdh, aead)).to.deep.equal(
			message
		);
		for (const offset of [4, 36, sealed.length - 1]) {
			const corrupt = Buffer.from(sealed);
			corrupt[offset] ^= 1;
			await assertCode(
				() =>
					decryptEcies(
						sha256(Buffer.from(ecc.pointMultiply(receiver, ephemeral, true)!)),
						corrupt,
						aead
					),
				CourierErrorCode.Decryption
			);
		}
		await assertCode(
			() => openFragment(receiver, sealed.subarray(0, 60), ecdh, aead),
			CourierErrorCode.InvalidCiphertext
		);
		await assertCode(
			() => decryptEcies(Buffer.alloc(32), sealed, aead),
			CourierErrorCode.Decryption
		);
	});
	it('rejects unsupported versions and oversized associated data', async () => {
		await assertCode(
			() => decryptEcies(Buffer.alloc(32), Buffer.alloc(100, 2), aead),
			CourierErrorCode.InvalidCiphertext
		);
		await assertCode(
			() =>
				encryptEcies(
					Buffer.alloc(32),
					Buffer.alloc(0),
					Buffer.alloc(256),
					Buffer.alloc(24),
					aead
				),
			CourierErrorCode.InvalidCiphertext
		);
	});
});

describe('universe courier', () => {
	it('posts transition proofs with pinned REST keys and reconstructs their provenance', async () => {
		const server = new MockUniverse();
		const service = courier(server);
		const bytes = loadFile();
		const file = decodeFile(bytes);
		const loc = proofLocator(fileLastProof(file));
		await service.deliverProof(loc, bytes);
		const received = await service.receiveProof(loc);
		expect(received).to.deep.equal(bytes);
		const first = server.calls[0];
		const p = decodeProof(file.proofs[0].proofBytes);
		const point = formatOutPoint({
			hash: txid(p.anchorTx),
			index: p.inclusionProof.outputIndex
		}).split(':');
		expect(first.url).to.equal(
			`http://localhost:8089/v1/taproot-assets/universe/proofs/asset-id/${
				proofLocator(p).assetId
			}/${point[0]}/${point[1]}/${p.asset.scriptKey.toString('hex')}`
		);
		expect(first.body).to.not.have.property('key');
		expect(first.body!.asset_leaf.proof).to.equal(
			file.proofs[0].proofBytes.toString('hex')
		);
	});
	it('uploads nested merged input proofs before the transition', async () => {
		const server = new MockUniverse();
		const service = courier(server);
		const p = sampleProof();
		const child = decodeFile(loadFile());
		p.additionalInputs = [child];
		const bytes = encodeFile(newFile(0, [p]));
		await service.deliverProof(proofLocator(p), bytes);
		const childLoc = proofLocator(fileLastProof(child));
		expect(server.calls[0].url).to.include('/asset-id/');
		expect(
			server.calls.some((c) => c.url.includes(childLoc.scriptKey))
		).to.equal(true);
	});
	describe('one output reached through two histories', () => {
		// The proof of one output, as the side that signed its anchor
		// transaction holds it and as the other side does.
		const copies = (): { signed: Proof; unsigned: Proof } => {
			const signed = fileLastProof(decodeFile(loadFile()));
			signed.anchorTx.txIn[0].witness = [Buffer.alloc(64, 5)];
			const unsigned = decodeProof(encodeProof(signed));
			for (const input of unsigned.anchorTx.txIn) input.witness = [];
			return { signed, unsigned };
		};
		// A transfer with two inputs, each with the history of its own.
		const merged = (
			first: Proof,
			second: Proof
		): { p: Proof; bytes: Buffer } => {
			const p = sampleProof();
			p.additionalInputs = [newFile(0, [first]), newFile(0, [second])];
			return { p, bytes: encodeFile(newFile(0, [p])) };
		};
		const sentOf = (server: MockUniverse, of: Proof): string[] =>
			server.calls
				.filter((c) => c.url.includes(of.asset.scriptKey.toString('hex')))
				.map((c) => c.body!.asset_leaf.proof);

		for (const order of ['signed first', 'unsigned first'] as const)
			it(`takes copies that differ only in the witnesses of the anchor transaction as one proof, and sends the one that carries them (${order})`, async () => {
				const server = new MockUniverse();
				const { signed, unsigned } = copies();
				expect(encodeProof(signed).equals(encodeProof(unsigned))).to.equal(
					false
				);
				expect(txid(signed.anchorTx).equals(txid(unsigned.anchorTx))).to.equal(
					true
				);
				const { p, bytes } =
					order === 'signed first'
						? merged(signed, unsigned)
						: merged(unsigned, signed);
				await courier(server).deliverProof(proofLocator(p), bytes);
				expect(sentOf(server, signed)).to.deep.equal([
					encodeProof(signed).toString('hex')
				]);
			});

		it('refuses copies that differ in anything else, says where each one is, and sends nothing', async () => {
			const server = new MockUniverse();
			const { signed, unsigned } = copies();
			unsigned.blockHeight += 1;
			const { p, bytes } = merged(signed, unsigned);
			let refusal: unknown;
			await courier(server)
				.deliverProof(proofLocator(p), bytes)
				.catch((error: unknown) => (refusal = error));
			expect(isTapError(refusal, CourierErrorCode.LocatorMismatch)).to.equal(
				true
			);
			expect((refusal as TapError).details).to.include({
				first: 'the file, proof 0, input file 0, proof 0',
				second: 'the file, proof 0, input file 1, proof 0'
			});
			expect(server.calls).to.have.length(0);
		});
	});
	it('rejects a different locator before upload and mismatched remote leaves', async () => {
		const server = new MockUniverse();
		const service = courier(server);
		const bytes = loadFile();
		const loc = proofLocator(fileLastProof(decodeFile(bytes)));
		await assertCode(
			() => service.deliverProof({ ...loc, assetId: '01'.repeat(32) }, bytes),
			CourierErrorCode.LocatorMismatch
		);
		expect(server.calls).to.have.length(0);
		await service.deliverProof(loc, bytes);
		for (const url of server.proofs.keys())
			server.proofs.set(url, encodeProof(sampleProof()).toString('hex'));
		await assertCode(
			() => service.receiveProof(loc),
			CourierErrorCode.LocatorMismatch
		);
	});
	it('keeps same asset and script key at separate outpoints in memory', async () => {
		const memory = new MemoryCourier();
		const p = sampleProof();
		const bytes = encodeFile(newFile(0, [p]));
		const first = proofLocator(p);
		await memory.deliverProof(first, bytes);
		p.anchorTx.lockTime++;
		const secondBytes = encodeFile(newFile(0, [p]));
		const second = proofLocator(p);
		await memory.deliverProof(second, secondBytes);
		expect(locatorKey(first)).not.to.equal(locatorKey(second));
		expect(await memory.receiveProof(first)).to.deep.equal(bytes);
		expect(await memory.receiveProof(second)).to.deep.equal(secondBytes);
	});
	it('uses bounded exponential backoff and does not retry malformed responses', async () => {
		const server = new MockUniverse();
		server.failures = [503, 429, 503];
		const delays: number[] = [];
		const http = new CourierHttp('universerpc://h:1', {
			endpoint: 'https://h:8089',
			fetch: server.fetch,
			retry: {
				attempts: 4,
				initialDelayMs: 2,
				maxDelayMs: 3,
				sleep: async (ms): Promise<void> => {
					delays.push(ms);
				}
			}
		});
		await http.retry(() => http.request('/info'));
		expect(delays).to.deep.equal([2, 3, 3]);
		let count = 0;
		const bad = new CourierHttp('universerpc://h:1', {
			endpoint: 'https://h:8089',
			fetch: async (): Promise<FetchResponse> => {
				count++;
				return {
					ok: true,
					status: 200,
					json: async (): Promise<unknown> => null
				};
			},
			retry: { attempts: 3, sleep: async (): Promise<void> => {} }
		});
		await assertCode(
			() => bad.retry(() => bad.request('/info')),
			CourierErrorCode.InvalidResponse
		);
		expect(count).to.equal(1);
	});
	it('does not retry malformed JSON in an HTTP success response', async () => {
		let calls = 0;
		const http = new CourierHttp('universerpc://h:1', {
			endpoint: 'https://h:8089',
			fetch: async (): Promise<FetchResponse> => {
				calls++;
				return {
					ok: true,
					status: 200,
					json: async (): Promise<unknown> => JSON.parse('{')
				};
			},
			retry: { attempts: 3, sleep: async (): Promise<void> => {} }
		});
		await assertCode(
			() => http.retry(() => http.request('/info')),
			CourierErrorCode.InvalidResponse
		);
		expect(calls).to.equal(1);
	});
	it('never derives a REST endpoint from the gRPC courier URI', () => {
		const uri = 'universerpc://universe.example:10029';
		const server = new MockUniverse();
		const unresolved = [
			{ fetch: server.fetch },
			{ fetch: server.fetch, resolveEndpoint: (): undefined => undefined }
		];
		for (const options of unresolved)
			expect(() => new UniverseRpcCourier(uri, options))
				.to.throw()
				.that.satisfies((error: unknown) =>
					isTapError(error, CourierErrorCode.EndpointRequired)
				);
		expect(server.calls).to.have.length(0);
	});
	it('resolves the REST endpoint through the host mapping', async () => {
		const server = new MockUniverse();
		const seen: [string, string][] = [];
		const options = {
			fetch: server.fetch,
			resolveEndpoint: (uri: string, host: string): string | undefined => {
				seen.push([uri, host]);
				return host === 'universe.example:10029'
					? 'https://rest.universe.example/'
					: undefined;
			}
		};
		const mailbox = 'authmailbox+universerpc://universe.example:10029';
		for (const uri of ['universerpc://universe.example:10029', mailbox])
			expect(new UniverseRpcCourier(uri, options).http.endpoint).to.equal(
				'https://rest.universe.example'
			);
		expect(seen[1]).to.deep.equal([mailbox, 'universe.example:10029']);
		await new UniverseRpcCourier(mailbox, options).info();
		expect(server.calls[0].url).to.equal(
			'https://rest.universe.example/v1/taproot-assets/universe/info'
		);
		const explicit = new UniverseRpcCourier(mailbox, {
			...options,
			endpoint: 'http://127.0.0.1:8089'
		});
		expect(explicit.http.endpoint).to.equal('http://127.0.0.1:8089');
		expect(seen).to.have.length(3);
	});
	it('rejects hashmail delivery and receipt with a stable code', () => {
		expect(
			() =>
				new UniverseRpcCourier('hashmail://mailbox:443', {
					fetch: new MockUniverse().fetch
				})
		)
			.to.throw()
			.that.satisfies((error: unknown) =>
				isTapError(error, CourierErrorCode.UnsupportedCourier)
			);
	});
});

describe('grouped asset proofs', () => {
	const keyFor = (n: number): Buffer =>
		Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
	const groupKey = keyFor(5);
	const groupHex = groupKey.toString('hex');
	/** The sample genesis proof, made into the anchor issuance of a group. */
	const anchor = (key = groupKey): Proof => {
		const p = decodeProof(decodeFile(loadFile()).proofs[0].proofBytes);
		p.asset.groupKey = { groupPubKey: key };
		p.groupKeyReveal = {
			version: 0,
			rawKey: key,
			tapscriptRoot: Buffer.alloc(0)
		};
		return p;
	};
	const reply = (status: number, body: unknown): FetchResponse => ({
		ok: status === 200,
		status,
		json: async (): Promise<unknown> => body
	});
	const service = (
		server: MockUniverse,
		warnings: unknown[] = []
	): UniverseRpcCourier =>
		new UniverseRpcCourier('universerpc://localhost:10029', {
			fetch: server.fetch,
			endpoint: 'http://localhost:8089',
			retry: { attempts: 4, sleep: async (): Promise<void> => {} },
			logger: { warn: (message, error): number => warnings.push(error) }
		});
	const groupInserts = (server: MockUniverse): number =>
		server.calls.filter(
			(c) => c.method === 'POST' && c.url.includes('/group-key/')
		).length;

	describe('delivery', () => {
		const p = anchor();
		const bytes = encodeFile(newFile(0, [p]));
		const loc = proofLocator(p);
		const refuseGroup =
			(status: number, body: unknown) =>
			(url: string, method: string): FetchResponse | undefined =>
				method === 'POST' && url.includes('/group-key/')
					? reply(status, body)
					: undefined;

		it('completes when the group universe refuses the proof for good', async () => {
			for (const [status, body] of [
				[400, { code: 3, message: 'unknown group' }],
				// grpc-gateway reports tapd's plain errors as Unknown over HTTP 500.
				[500, { code: 2, message: 'group key mismatch' }],
				[409, {}]
			] as const) {
				const server = new MockUniverse();
				server.route = refuseGroup(status, body);
				const warnings: unknown[] = [];
				const client = service(server, warnings);
				await client.deliverProof(loc, bytes);
				expect(groupInserts(server)).to.equal(1);
				expect(warnings).to.have.length(1);
				expect(warnings[0]).to.be.instanceOf(Error);
				expect(await client.receiveProof(loc)).to.deep.equal(bytes);
			}
		});
		it('completes when the group universe acknowledges a different proof', async () => {
			const server = new MockUniverse();
			server.route = (url, method): FetchResponse | undefined =>
				method === 'POST' && url.includes('/group-key/')
					? reply(200, {
							asset_leaf: { proof: encodeProof(sampleProof()).toString('hex') }
						})
					: undefined;
			const warnings: unknown[] = [];
			await service(server, warnings).deliverProof(loc, bytes);
			expect(warnings).to.have.length(1);
			expect(
				isTapError(warnings[0], CourierErrorCode.LocatorMismatch)
			).to.equal(true);
		});
		it('retries a transient group failure and fails once the budget is spent', async () => {
			const server = new MockUniverse();
			let refusals = 2;
			server.route = (url, method): FetchResponse | undefined =>
				method === 'POST' && url.includes('/group-key/') && refusals-- > 0
					? reply(503, { code: 14, message: 'unavailable' })
					: undefined;
			const warnings: unknown[] = [];
			await service(server, warnings).deliverProof(loc, bytes);
			expect(groupInserts(server)).to.equal(3);
			expect(warnings).to.have.length(0);

			for (const body of [
				{ code: 2, message: 'rate limiter: too many requests' },
				{}
			]) {
				const limited = new MockUniverse();
				limited.route = refuseGroup(500, body);
				await assertCode(
					() => service(limited).deliverProof(loc, bytes),
					CourierErrorCode.Http
				);
				expect(groupInserts(limited)).to.equal(4);
			}
		});
		it('still fails when the asset ID universe refuses the proof', async () => {
			const server = new MockUniverse();
			server.route = (url, method): FetchResponse | undefined =>
				method === 'POST' && url.includes('/asset-id/')
					? reply(400, { code: 3, message: 'invalid proof' })
					: undefined;
			await assertCode(
				() => service(server).deliverProof(loc, bytes),
				CourierErrorCode.Http
			);
			expect(groupInserts(server)).to.equal(0);
		});
	});

	describe('receiveGroupProof', () => {
		const leavesPath = `/v1/taproot-assets/universe/leaves/group-key/${groupHex}`;
		const leaf = (p: Proof): { proof: string } => ({
			proof: encodeProof(p).toString('hex')
		});
		const offsetOf = (url: string): number =>
			Number(new URL(url).searchParams.get('offset'));
		const serve = (
			server: MockUniverse,
			pages: Record<number, { leaves: unknown[]; has_more?: boolean }>
		): void => {
			server.route = (url): FetchResponse | undefined => {
				if (!url.includes(leavesPath)) return undefined;
				const page = pages[offsetOf(url)];
				return page ? reply(200, page) : reply(404, { code: 5 });
			};
		};

		it('pages past malformed and mismatched leaves to the group anchor', async () => {
			const server = new MockUniverse();
			const wanted = encodeProof(anchor());
			serve(server, {
				0: {
					leaves: [
						leaf(sampleProof()),
						leaf(anchor(keyFor(6))),
						{ proof: '00ff' }
					],
					has_more: true
				},
				100: {
					leaves: [null, { proof: 'zz' }, { proof: wanted.toString('hex') }]
				}
			});
			const file = decodeFile(
				await service(server).receiveGroupProof(groupHex.toUpperCase())
			);
			expect(file.proofs).to.have.length(1);
			expect(file.proofs[0].proofBytes).to.deep.equal(wanted);
			expect(server.calls.map((c) => offsetOf(c.url))).to.deep.equal([0, 100]);
			const query = new URL(server.calls[0].url).searchParams;
			expect(query.get('id.proof_type')).to.equal('PROOF_TYPE_ISSUANCE');
			expect(query.get('limit')).to.equal('100');
		});
		it('fails fast with ProofNotFound when the universe has no leaves', async () => {
			const server = new MockUniverse();
			serve(server, {});
			await assertCode(
				() => service(server).receiveGroupProof(groupHex),
				CourierErrorCode.ProofNotFound
			);
			expect(server.calls).to.have.length(1);
		});
		it('reports ProofNotFound when no page holds the anchor', async () => {
			const server = new MockUniverse();
			serve(server, {
				0: { leaves: [leaf(anchor(keyFor(6)))], has_more: true },
				100: { leaves: [{ proof: '00' }] }
			});
			await assertCode(
				() => service(server).receiveGroupProof(groupHex),
				CourierErrorCode.ProofNotFound
			);
			expect(server.calls).to.have.length(2);

			const empty = new MockUniverse();
			serve(empty, { 0: { leaves: [], has_more: true } });
			await assertCode(
				() => service(empty).receiveGroupProof(groupHex),
				CourierErrorCode.ProofNotFound
			);
			expect(empty.calls).to.have.length(1);
		});
		it('retries a transient failure on the leaves endpoint', async () => {
			const server = new MockUniverse();
			server.failures = [503];
			serve(server, { 0: { leaves: [leaf(anchor())] } });
			await service(server).receiveGroupProof(groupHex);
			expect(server.calls).to.have.length(2);
		});
	});

	describe('receiveIssuanceProof', () => {
		const universe = '/v1/taproot-assets/universe';
		/** The sample issuance, renamed into another asset or put in a group. */
		const issuance = (tag?: string, key?: Buffer): Proof => {
			const p = decodeProof(decodeFile(loadFile()).proofs[0].proofBytes);
			if (tag !== undefined) p.asset.genesis = { ...p.asset.genesis, tag };
			// A later issuance into a group carries no group key reveal.
			if (key) p.asset.groupKey = { groupPubKey: key };
			return p;
		};
		const idOf = (p: Proof): string =>
			genesisId(p.asset.genesis).toString('hex');
		const leaf = (p: Proof): { proof: string } => ({
			proof: encodeProof(p).toString('hex')
		});
		const xOnly = groupHex.slice(2);
		/**
		 * Answers the root query with `root`, or an error without one, and
		 * each universe's leaves with its list.
		 */
		const serve = (
			server: MockUniverse,
			root: unknown,
			leaves: Record<string, unknown>
		): void => {
			server.route = (url): FetchResponse | undefined => {
				const path = new URL(url).pathname.slice(universe.length);
				if (path.startsWith('/roots/asset-id/'))
					return root === undefined
						? reply(500, { code: 2, message: 'no universe root' })
						: reply(200, root);
				if (!path.startsWith('/leaves/')) return undefined;
				const found = leaves[path.slice('/leaves/'.length)];
				return reply(200, found ?? { leaves: [] });
			};
		};
		const paths = (server: MockUniverse): string[] =>
			server.calls.map((c) => new URL(c.url).pathname.slice(universe.length));
		const only = async (file: Promise<Buffer>): Promise<Buffer> => {
			const { proofs } = decodeFile(await file);
			expect(proofs).to.have.length(1);
			return proofs[0].proofBytes;
		};

		it('finds an asset the universe lists under its own ID', async () => {
			const server = new MockUniverse();
			const wanted = issuance('wanted');
			const id = idOf(wanted);
			serve(
				server,
				{ issuance_root: { id: { asset_id: id }, asset_name: 'wanted' } },
				{
					[`asset-id/${id}`]: {
						leaves: [
							{ proof: 'zz' },
							leaf(sampleProof()),
							leaf(issuance('another')),
							leaf(wanted)
						]
					}
				}
			);
			expect(
				await only(
					service(server).receiveIssuanceProof({ assetId: id.toUpperCase() })
				)
			).to.deep.equal(encodeProof(wanted));
			expect(paths(server)).to.deep.equal([
				`/roots/asset-id/${id}`,
				`/leaves/asset-id/${id}`
			]);
			const query = new URL(server.calls[1].url).searchParams;
			expect(query.get('id.proof_type')).to.equal('PROOF_TYPE_ISSUANCE');
			expect(query.get('offset')).to.equal('0');
			expect(query.get('limit')).to.equal('100');
		});
		it('finds a grouped asset under the group the universe names for it', async () => {
			const server = new MockUniverse();
			const reissued = issuance('reissued', groupKey);
			const id = idOf(reissued);
			// tapd names the group by its 32-byte key and keeps no leaves under
			// the asset ID of a grouped asset.
			serve(
				server,
				{ issuanceRoot: { id: { groupKey: xOnly.toUpperCase() } } },
				{
					[`group-key/${xOnly}`]: { leaves: [leaf(anchor()), leaf(reissued)] }
				}
			);
			expect(
				await only(service(server).receiveIssuanceProof({ assetId: id }))
			).to.deep.equal(encodeProof(reissued));
			expect(paths(server)).to.deep.equal([
				`/roots/asset-id/${id}`,
				`/leaves/group-key/${xOnly}`
			]);
			// The group's own issuance is an asset like any other.
			expect(
				await only(
					service(server).receiveIssuanceProof({ assetId: idOf(anchor()) })
				)
			).to.deep.equal(encodeProof(anchor()));
		});
		it('looks under the asset ID when the group has no such leaf or the root is unknown', async () => {
			const wanted = issuance('wanted', groupKey);
			const id = idOf(wanted);
			const byId = { [`asset-id/${id}`]: { leaves: [leaf(wanted)] } };

			const partial = new MockUniverse();
			serve(
				partial,
				{ issuance_root: { id: { group_key: groupHex } } },
				{ [`group-key/${groupHex}`]: { leaves: [leaf(anchor())] }, ...byId }
			);
			await only(service(partial).receiveIssuanceProof({ assetId: id }));
			expect(paths(partial)).to.deep.equal([
				`/roots/asset-id/${id}`,
				`/leaves/group-key/${groupHex}`,
				`/leaves/asset-id/${id}`
			]);

			for (const root of [
				undefined,
				{},
				{ issuance_root: null },
				{ issuance_root: { id: null } },
				{ issuance_root: { id: { group_key: 'not a key' } } }
			]) {
				const server = new MockUniverse();
				serve(server, root, byId);
				await only(service(server).receiveIssuanceProof({ assetId: id }));
				expect(paths(server)).to.deep.equal([
					`/roots/asset-id/${id}`,
					`/leaves/asset-id/${id}`
				]);
			}
		});
		it('finds the issuance that created a group by its group key', async () => {
			const server = new MockUniverse();
			serve(server, undefined, {
				[`group-key/${groupHex}`]: {
					leaves: [leaf(issuance('reissued', groupKey)), leaf(anchor())]
				}
			});
			expect(
				await only(service(server).receiveIssuanceProof({ groupKey: groupHex }))
			).to.deep.equal(encodeProof(anchor()));
			expect(paths(server)).to.deep.equal([`/leaves/group-key/${groupHex}`]);
		});
		it('asks once: a failure reaches the caller instead of the delivery backoff', async () => {
			const id = idOf(issuance());
			for (const ref of [{ assetId: id }, { groupKey: groupHex }]) {
				const server = new MockUniverse();
				serve(server, {}, {});
				const answer = server.route!;
				server.route = (url, method): FetchResponse | undefined =>
					url.includes('/leaves/')
						? reply(503, { code: 14, message: 'unavailable' })
						: answer(url, method);
				await assertCode(
					() => service(server).receiveIssuanceProof(ref),
					CourierErrorCode.Http
				);
				expect(
					server.calls.filter((c) => c.url.includes('/leaves/'))
				).to.have.length(1);
			}
		});
		it('reports ProofNotFound for an asset or group the universe does not list', async () => {
			const id = idOf(issuance('unknown'));
			for (const ref of [{ assetId: id }, { groupKey: groupHex }]) {
				const empty = new MockUniverse();
				serve(empty, { issuance_root: { id: null } }, {});
				await assertCode(
					() => service(empty).receiveIssuanceProof(ref),
					CourierErrorCode.ProofNotFound
				);
				// The default store answers 404 for a path it does not hold.
				const missing = new MockUniverse();
				await assertCode(
					() => service(missing).receiveIssuanceProof(ref),
					CourierErrorCode.ProofNotFound
				);
			}
			const other = new MockUniverse();
			serve(
				other,
				{},
				{ [`asset-id/${id}`]: { leaves: [leaf(issuance('another'))] } }
			);
			await assertCode(
				() => service(other).receiveIssuanceProof({ assetId: id }),
				CourierErrorCode.ProofNotFound
			);
		});
		it('refuses a response without leaves', async () => {
			const id = idOf(issuance());
			const server = new MockUniverse();
			serve(server, {}, { [`asset-id/${id}`]: { leaves: 'none' } });
			await assertCode(
				() => service(server).receiveIssuanceProof({ assetId: id }),
				CourierErrorCode.InvalidResponse
			);
		});
		it('refuses a reference that names nothing, both, or neither an asset ID nor a key', async () => {
			const id = idOf(issuance());
			const server = new MockUniverse();
			for (const ref of [
				{},
				{ assetId: id, groupKey: groupHex },
				{ assetId: id.slice(2) },
				{ assetId: 'zz'.repeat(32) }
			])
				for (const lookup of [service(server), new MemoryCourier()])
					await assertCode(
						() => lookup.receiveIssuanceProof(ref),
						CourierErrorCode.LocatorMismatch
					);
			for (const lookup of [service(server), new MemoryCourier()]) {
				let error: unknown;
				await lookup
					.receiveIssuanceProof({ groupKey: '05'.repeat(33) })
					.catch((e: unknown) => (error = e));
				expect(isTapError(error), String(error)).to.equal(true);
			}
			expect(server.calls).to.have.length(0);
		});
		it('serves issuances from the files a memory courier was given', async () => {
			const memory = new MemoryCourier();
			const first = anchor();
			const second = issuance('reissued', groupKey);
			for (const p of [first, second])
				await memory.deliverProof(proofLocator(p), encodeFile(newFile(0, [p])));
			expect(
				await only(memory.receiveIssuanceProof({ assetId: idOf(second) }))
			).to.deep.equal(encodeProof(second));
			expect(
				await only(memory.receiveIssuanceProof({ groupKey: groupHex }))
			).to.deep.equal(encodeProof(first));
			expect(await only(memory.receiveGroupProof(groupHex))).to.deep.equal(
				encodeProof(first)
			);
			await assertCode(
				() =>
					memory.receiveIssuanceProof({ assetId: idOf(issuance('unknown')) }),
				CourierErrorCode.ProofNotFound
			);
			await assertCode(
				() =>
					memory.receiveIssuanceProof({ groupKey: keyFor(6).toString('hex') }),
				CourierErrorCode.ProofNotFound
			);
		});
	});
});

class FakeStream implements MailboxStream {
	readonly sent: {
		init?: { start_block_height_inclusive: number };
		auth_sig?: { signature: string };
	}[] = [];
	closed = false;
	constructor(private readonly responses: unknown[]) {}
	async send(message: unknown): Promise<void> {
		this.sent.push(message as (typeof this.sent)[number]);
	}
	async receive(): Promise<unknown> {
		if (!this.responses.length) throw new Error('unexpected stream read');
		return this.responses.shift();
	}
	async close(): Promise<void> {
		this.closed = true;
	}
}
const signature = (challenge: Buffer): Buffer =>
	Buffer.from(ecc.signSchnorr(challenge, scalar, Buffer.alloc(32)));

describe('authenticated mailbox', () => {
	it('authenticates the WebSocket challenge, preserves uint64 IDs, and signs removals', async () => {
		const challenge = Buffer.alloc(32, 5);
		const messages: MailboxMessage[] = [
			{
				id: 9007199254740993n,
				payload: Buffer.from('sealed'),
				arrivalTimestamp: 100n
			}
		];
		const stream = new FakeStream([
			{
				result: { challenge: { challenge_hash: challenge.toString('hex') } }
			},
			{ result: { auth_success: true } },
			{
				result: {
					messages: {
						messages: messages.map((m) => ({
							message_id: String(m.id),
							encrypted_payload: m.payload.toString('hex'),
							arrival_timestamp: String(m.arrivalTimestamp)
						}))
					}
				}
			}
		]);
		const calls: {
			url: string;
			headers?: Record<string, string>;
			body?: unknown;
		}[] = [];
		const transport: MailboxTransport = {
			async connect(url, headers): Promise<MailboxStream> {
				calls.push({ url, headers });
				return stream;
			}
		};
		const http = new CourierHttp('authmailbox+universerpc://mailbox:10029', {
			resolveEndpoint: (_uri, host): string | undefined =>
				host === 'mailbox:10029' ? 'https://mailbox:8089' : undefined,
			fetch: async (url, init): Promise<FetchResponse> => {
				calls.push({ url, body: JSON.parse(init.body!) });
				return {
					ok: true,
					status: 200,
					json: async (): Promise<unknown> => ({ num_removed: '1' })
				};
			}
		});
		const mailbox = new AuthMailbox(http, transport, {
			async signChallenge(_receiver, hash): Promise<Buffer> {
				return signature(hash);
			}
		});
		expect(await mailbox.receive(receiver)).to.deep.equal(messages);
		expect(stream.sent[0].init!.start_block_height_inclusive).to.equal(1);
		expect(stream.sent[1].auth_sig!.signature).to.equal(
			signature(sha256(challenge)).toString('hex')
		);
		expect(calls[0].url).to.equal(
			'wss://mailbox:8089/v1/taproot-assets/mailbox/receive?method=POST'
		);
		expect(stream.closed).to.equal(true);
		expect(await mailbox.remove(receiver, [messages[0].id])).to.equal(1n);
		const hash = sha256(
			new ByteWriter().writeBytes(receiver).writeU64(messages[0].id).toBuffer()
		);
		expect(removeMessageChallenge(receiver, [messages[0].id])).to.deep.equal(
			hash
		);
		expect(calls[1].body).to.deep.equal({
			receiver_id: receiver.toString('hex'),
			message_ids: ['9007199254740993'],
			signature: signature(sha256(hash)).toString('hex')
		});
	});
	it('retries a lost send response with the same receiver and outpoint token', async () => {
		const accepted = new Map<string, { id: string; receiver: string }>();
		let requests = 0;
		const http = new CourierHttp('authmailbox+universerpc://h:1', {
			endpoint: 'https://h:8089',
			fetch: async (_url, init): Promise<FetchResponse> => {
				requests++;
				const body = JSON.parse(init.body!) as {
					receiver_id: string;
					encrypted_payload: string;
					tx_proof: {
						claimed_outpoint: { txid: string; output_index: number };
						raw_tx_data: string;
						raw_block_header_data: string;
					};
				};
				expect(body.tx_proof.raw_tx_data).to.match(/^[0-9a-f]+$/);
				expect(body.tx_proof.raw_block_header_data).to.have.length(160);
				const token = `${body.tx_proof.claimed_outpoint.txid}:${body.tx_proof.claimed_outpoint.output_index}`;
				const old = accepted.get(token);
				if (!old) {
					accepted.set(token, { id: '42', receiver: body.receiver_id });
					throw new Error('connection lost after server committed the message');
				}
				if (old.receiver !== body.receiver_id)
					return {
						ok: false,
						status: 400,
						json: async (): Promise<unknown> => ({
							message: 'outpoint already in use'
						})
					};
				return {
					ok: true,
					status: 200,
					json: async (): Promise<unknown> => ({ message_id: old.id })
				};
			},
			retry: { attempts: 2, sleep: async (): Promise<void> => {} }
		});
		const mailbox = new AuthMailbox(
			http,
			{
				async connect(): Promise<MailboxStream> {
					throw new Error('not used');
				}
			},
			{
				async signChallenge(_r, h): Promise<Buffer> {
					return signature(h);
				}
			}
		);
		const p = sampleProof();
		expect(
			await http.retry(() =>
				mailbox.send(receiver, Buffer.from('first ciphertext'), p)
			)
		).to.equal(42n);
		// A new courier invocation may use fresh ECIES randomness. tapd binds
		// idempotence to receiver+outpoint, not to the ciphertext bytes.
		expect(
			await mailbox.send(receiver, Buffer.from('fresh ciphertext'), p)
		).to.equal(42n);
		expect(accepted.size).to.equal(1);
		expect(requests).to.equal(3);
		await assertCode(
			() => mailbox.send(pub, Buffer.from('other receiver'), p),
			CourierErrorCode.Http
		);
	});
	it('bounds a silent mailbox stream and closes it on timeout', async () => {
		const stream = new FakeStream([]);
		stream.receive = (): Promise<unknown> => new Promise(() => {});
		const mailbox = new AuthMailbox(
			new CourierHttp('authmailbox+universerpc://h:1', {
				fetch: new MockUniverse().fetch,
				endpoint: 'https://h:8089'
			}),
			{
				async connect(): Promise<MailboxStream> {
					return stream;
				}
			},
			{
				async signChallenge(_r, h): Promise<Buffer> {
					return signature(h);
				}
			}
		);
		await assertCode(
			() => mailbox.receive(receiver, { timeoutMs: 5 }),
			CourierErrorCode.MailboxTimeout
		);
		expect(stream.closed).to.equal(true);
	});
	it('closes a connection that finishes after the receive deadline', async () => {
		const stream = new FakeStream([]);
		let connect!: (stream: MailboxStream) => void;
		const mailbox = new AuthMailbox(
			new CourierHttp('authmailbox+universerpc://h:1', {
				fetch: new MockUniverse().fetch,
				endpoint: 'https://h:8089'
			}),
			{
				connect: (): Promise<MailboxStream> =>
					new Promise((resolve) => {
						connect = resolve;
					})
			},
			{
				async signChallenge(_r, h): Promise<Buffer> {
					return signature(h);
				}
			}
		);
		await assertCode(
			() => mailbox.receive(receiver, { timeoutMs: 5 }),
			CourierErrorCode.MailboxTimeout
		);
		connect(stream);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(stream.closed).to.equal(true);
		expect(stream.sent).to.have.length(0);
	});
	// A receive that waits on close() never settles, so mocha's timeout
	// fails the test.
	it('keeps receive bounded when socket cleanup never settles', async () => {
		const stream = new FakeStream([
			{ challenge: { challenge_hash: Buffer.alloc(32, 5).toString('hex') } },
			{ auth_success: true },
			{ messages: { messages: [] } }
		]);
		stream.close = (): Promise<void> => {
			stream.closed = true;
			return new Promise(() => {});
		};
		const mailbox = new AuthMailbox(
			new CourierHttp('authmailbox+universerpc://h:1', {
				fetch: new MockUniverse().fetch,
				endpoint: 'https://h:8089'
			}),
			{
				async connect(): Promise<MailboxStream> {
					return stream;
				}
			},
			{
				async signChallenge(_r, h): Promise<Buffer> {
					return signature(h);
				}
			}
		);
		expect(await mailbox.receive(receiver, { timeoutMs: 25 })).to.deep.equal(
			[]
		);
		expect(stream.closed).to.equal(true);
	});
	it('preserves authentication failures when cleanup also fails', async () => {
		const stream = new FakeStream([{ messages: { messages: [] } }]);
		stream.close = async (): Promise<void> => {
			throw new Error('socket closed unexpectedly');
		};
		const mailbox = new AuthMailbox(
			new CourierHttp('authmailbox+universerpc://h:1', {
				fetch: new MockUniverse().fetch,
				endpoint: 'https://h:8089'
			}),
			{
				async connect(): Promise<MailboxStream> {
					return stream;
				}
			},
			{
				async signChallenge(_r, h): Promise<Buffer> {
					return signature(h);
				}
			}
		);
		await assertCode(
			() => mailbox.receive(receiver),
			CourierErrorCode.MailboxAuthentication
		);
	});
	it('rejects messages before authentication and closes the stream', async () => {
		const stream = new FakeStream([{ result: { messages: { messages: [] } } }]);
		const mailbox = new AuthMailbox(
			new CourierHttp('authmailbox+universerpc://h:1', {
				fetch: new MockUniverse().fetch,
				endpoint: 'https://h:8089'
			}),
			{
				async connect(): Promise<MailboxStream> {
					return stream;
				}
			},
			{
				async signChallenge(_r, h): Promise<Buffer> {
					return signature(h);
				}
			}
		);
		await assertCode(
			() => mailbox.receive(receiver),
			CourierErrorCode.MailboxAuthentication
		);
		expect(stream.closed).to.equal(true);
	});
	describe('a stream closed before authentication', () => {
		const closedError = (): TapError =>
			new TapError(CourierErrorCode.MailboxClosed, 'socket closed');
		const over = (stream: MailboxStream): AuthMailbox =>
			new AuthMailbox(
				new CourierHttp('authmailbox+universerpc://h:1', {
					fetch: new MockUniverse().fetch,
					endpoint: 'https://h:8089'
				}),
				{
					async connect(): Promise<MailboxStream> {
						return stream;
					}
				},
				{
					async signChallenge(_r, h): Promise<Buffer> {
						return signature(h);
					}
				}
			);
		const challenge = {
			result: {
				challenge: { challenge_hash: Buffer.alloc(32, 5).toString('hex') }
			}
		};
		it('reports a server without bidirectional streaming when no challenge arrives', async () => {
			const stream = new FakeStream([]);
			stream.receive = async (): Promise<unknown> => {
				throw closedError();
			};
			await assertCode(
				() => over(stream).receive(receiver),
				CourierErrorCode.MailboxNotBidirectional
			);
			expect(stream.sent).to.have.length(1);
			expect(stream.closed).to.equal(true);
		});
		it('reports it when the stream closes before the signed challenge is sent', async () => {
			// Stock tapd sends the challenge, then ends the stream on the
			// request side's EOF, so the answer meets a closed socket.
			const stream = new FakeStream([challenge]);
			const send = stream.send.bind(stream);
			stream.send = async (message): Promise<void> => {
				if (stream.sent.length) throw closedError();
				await send(message);
			};
			await assertCode(
				() => over(stream).receive(receiver),
				CourierErrorCode.MailboxNotBidirectional
			);
		});
		it('reports it when the stream closes after the signed challenge', async () => {
			const closing = new FakeStream([challenge]);
			const receive = closing.receive.bind(closing);
			closing.receive = async (): Promise<unknown> => {
				if (closing.sent.length > 1) throw closedError();
				return receive();
			};
			await assertCode(
				() => over(closing).receive(receiver),
				CourierErrorCode.MailboxNotBidirectional
			);
			expect(closing.sent[1].auth_sig).to.not.equal(undefined);
		});
		it('keeps the server error when the server rejects the handshake', async () => {
			const stream = new FakeStream([
				{ error: { code: 16, message: 'invalid signature' } }
			]);
			await assertCode(
				() => over(stream).receive(receiver),
				CourierErrorCode.MailboxProtocol
			);
		});
		it('passes a close after authentication through unchanged', async () => {
			const stream = new FakeStream([
				challenge,
				{ result: { auth_success: true } }
			]);
			const receive = stream.receive.bind(stream);
			let reads = 0;
			stream.receive = async (): Promise<unknown> => {
				if (reads++ === 2) throw closedError();
				return receive();
			};
			await assertCode(
				() => over(stream).receive(receiver),
				CourierErrorCode.MailboxClosed
			);
		});
	});
});

describe('V2 send fragment', () => {
	const make = (): SendFragment => {
		const p = sampleProof();
		return {
			version: 1,
			blockHeader: p.blockHeader,
			blockHeight: p.blockHeight,
			outPoint: { hash: txid(p.anchorTx), index: p.inclusionProof.outputIndex },
			outputs: [
				{
					assetId: Buffer.alloc(32, 9),
					assetVersion: 1,
					amount: 3n,
					derivationMethod: 0,
					scriptKey: deriveUniqueScriptKey(receiver, Buffer.alloc(32, 9))
				}
			],
			taprootAssetRoot: Buffer.alloc(32, 2),
			unknownOddTypes: [{ type: 101n, value: Buffer.from('future') }]
		};
	};
	it('round trips canonical TLV, big amounts and unknown odd fields', () => {
		const f = make();
		f.outputs[0].amount = 18446744073709551615n;
		const bytes = encodeSendFragment(f);
		expect(encodeSendFragment(decodeSendFragment(bytes))).to.deep.equal(bytes);
		expect(decodeSendFragment(bytes).outputs[0].amount).to.equal(
			f.outputs[0].amount
		);
	});
	const receiveFixture = async (
		provider: EcdhProvider = ecdh,
		retry: RetryOptions = { attempts: 1 }
	): Promise<{
		service: UniverseRpcCourier;
		server: MockUniverse;
		destination: TapAddress;
		payload: Buffer;
		file: File;
	}> => {
		const p = fileProofAt(decodeFile(loadFile()), 0);
		const id = genesisId(p.asset.genesis);
		const destination = newAddress({
			version: 2,
			hrp: 'taprt',
			genesis: p.asset.genesis,
			amount: p.asset.amount,
			assetVersion: p.asset.version,
			scriptKey: receiver,
			internalKey: p.inclusionProof.internalKey,
			proofCourierAddr: 'authmailbox+universerpc://h:1'
		});
		p.asset.scriptKey = deriveUniqueScriptKey(receiver, id);
		const tree = TapCommitment.fromAssets(2, [p.asset]);
		p.inclusionProof.commitmentProof!.proof = tree.proof(
			tapCommitmentKey(p.asset),
			assetCommitmentKey(p.asset)
		).proof;
		p.inclusionProof.commitmentProof!.tapSiblingPreimage = undefined;
		const internalKey = Buffer.from(destination.internalKey);
		internalKey[0] ^= 1;
		p.inclusionProof.internalKey = internalKey;
		const outputKey = anchorOutputKey({
			outputIndex: p.inclusionProof.outputIndex,
			internalKey,
			commitment: tree
		});
		p.anchorTx.txOut[p.inclusionProof.outputIndex].pkScript = Buffer.concat([
			Buffer.from([0x51, 0x20]),
			outputKey.subarray(1)
		]);
		p.blockHeader.merkleRoot = txid(p.anchorTx);
		p.txMerkleProof = { nodes: [], bits: [] };
		const file = newFile(0, [p]);
		// The parity-flipped anchor proof remains valid under Taproot's x-only rule.
		await verifyFile(file, {
			headerVerifier: async (): Promise<void> => {},
			groupVerifier: async (): Promise<void> => {}
		});
		const payload = await sealFragment(
			receiver,
			encodeSendFragment(fragmentFromProof(p, destination)),
			ecdh,
			aead
		);
		const server = new MockUniverse();
		const service = new UniverseRpcCourier(destination.proofCourierAddr, {
			fetch: server.fetch,
			endpoint: 'http://localhost:8089',
			retry,
			mailbox: {
				transport: {
					async connect(): Promise<MailboxStream> {
						throw new Error('not used');
					}
				},
				signer: {
					async signChallenge(_r, h): Promise<Buffer> {
						return signature(h);
					}
				},
				ecdh: provider,
				aead
			}
		});
		await service.deliverProof(proofLocator(p), encodeFile(file));
		service.mailbox!.receive = async (): Promise<MailboxMessage[]> => [
			{ id: 1n, payload, arrivalTimestamp: 1n }
		];
		return { service, server, destination, payload, file };
	};
	it('accepts opposite internal-key parity and rejects a different x coordinate', async () => {
		const { service, destination, file } = await receiveFixture();
		const received = await service.receiveAddress(destination);
		expect(received.file).to.deep.equal(encodeFile(file));
		await assertCode(
			() => service.receiveAddress({ ...destination, internalKey: pub }),
			CourierErrorCode.InvalidFragment
		);
	});
	it('accepts a fragment naming the block a reorg replaced', async () => {
		const { service, destination, file } = await receiveFixture();
		const stale = fragmentFromProof(fileLastProof(file), destination);
		stale.blockHeader = {
			...stale.blockHeader,
			timestamp: stale.blockHeader.timestamp + 1
		};
		stale.blockHeight -= 1;
		const payload = await sealFragment(
			receiver,
			encodeSendFragment(stale),
			ecdh,
			aead
		);
		service.mailbox!.receive = async (): Promise<MailboxMessage[]> => [
			{ id: 1n, payload, arrivalTimestamp: 1n }
		];
		const received = await service.receiveAddress(destination);
		expect(received.file).to.deep.equal(encodeFile(file));
	});
	it('skips malformed inbox payloads without deleting them or blocking a valid delivery', async () => {
		const { service, destination, payload, file } = await receiveFixture();
		const invalidKey = Buffer.from(payload);
		invalidKey[2] = 0;
		const invalidTag = Buffer.from(payload);
		invalidTag[invalidTag.length - 1] ^= 1;
		const invalidFragment = await sealFragment(
			receiver,
			Buffer.from([255]),
			ecdh,
			aead
		);
		const payloads = [
			Buffer.alloc(0),
			invalidKey,
			invalidTag,
			invalidFragment,
			payload
		];
		service.mailbox!.receive = async (): Promise<MailboxMessage[]> =>
			payloads.map((data, i) => ({
				id: BigInt(i + 1),
				payload: data,
				arrivalTimestamp: 1n
			}));
		const removed: bigint[][] = [];
		service.mailbox!.remove = async (_r, ids): Promise<bigint> => {
			removed.push([...ids]);
			return BigInt(ids.length);
		};
		const received = await service.receiveAddress(destination);
		expect(received.file).to.deep.equal(encodeFile(file));
		expect(received.mailboxMessageId).to.equal('5');
		expect(removed).to.deep.equal([]);
		await service.acknowledgeAddress(destination, [received]);
		expect(removed).to.deep.equal([[5n]]);
		payloads.pop();
		await assertCode(
			() => service.receiveAddress(destination),
			CourierErrorCode.ProofNotFound
		);
	});
	it('tries later mailbox fragments before retrying a missing proof', async () => {
		const delays: number[] = [];
		const { service, server, destination, payload, file } =
			await receiveFixture(ecdh, {
				attempts: 3,
				sleep: async (ms): Promise<void> => {
					delays.push(ms);
				}
			});
		const missing = fragmentFromProof(fileLastProof(file), destination);
		missing.outPoint.hash = Buffer.alloc(32, 0x88);
		const invalidPayload = await sealFragment(
			receiver,
			encodeSendFragment(missing),
			ecdh,
			aead
		);
		service.mailbox!.receive = async (): Promise<MailboxMessage[]> => [
			{ id: 1n, payload: invalidPayload, arrivalTimestamp: 1n },
			{ id: 2n, payload, arrivalTimestamp: 1n }
		];
		const received = await service.receiveAddress(destination);
		expect(received.mailboxMessageId).to.equal('2');
		expect(received.file).to.deep.equal(encodeFile(file));
		expect(delays).to.have.length(0);
		const missingRequests = server.calls.filter((call) =>
			call.url.includes('88'.repeat(32))
		);
		expect(missingRequests).to.have.length(1);
		const loc = {
			...proofLocator(fileLastProof(file)),
			anchorOutPoint: formatOutPoint(missing.outPoint)
		};
		await assertCode(() => service.receiveProof(loc), CourierErrorCode.Http);
		expect(delays).to.have.length(2);
	});
	it('tries later fragments after a mismatched proof and keeps transient service failures visible', async () => {
		const { service, server, destination, payload, file } =
			await receiveFixture(ecdh, {
				attempts: 2,
				sleep: async (): Promise<void> => {}
			});
		const mismatched = fragmentFromProof(fileLastProof(file), destination);
		mismatched.outPoint.hash = Buffer.alloc(32, 0x88);
		const correctPath = [...server.proofs.keys()][0];
		const wrongPath = correctPath.replace(
			proofLocator(fileLastProof(file)).anchorOutPoint.split(':')[0],
			'88'.repeat(32)
		);
		server.proofs.set(wrongPath, server.proofs.get(correctPath)!);
		service.mailbox!.receive = async (): Promise<MailboxMessage[]> => [
			{
				id: 1n,
				payload: await sealFragment(
					receiver,
					encodeSendFragment(mismatched),
					ecdh,
					aead
				),
				arrivalTimestamp: 1n
			},
			{ id: 2n, payload, arrivalTimestamp: 1n }
		];
		expect(
			(await service.receiveAddress(destination)).mailboxMessageId
		).to.equal('2');
		server.proofs.set(wrongPath, '00');
		expect(
			(await service.receiveAddress(destination)).mailboxMessageId
		).to.equal('2');
		server.failures.push(503, 503);
		await assertCode(
			() => service.receiveAddress(destination),
			CourierErrorCode.Http
		);
	});
	it('preserves host ECDH failures when receiving mailbox fragments', async () => {
		const failure = new Error('wallet key unavailable');
		const { service, destination } = await receiveFixture({
			...ecdh,
			async ecdh(): Promise<Buffer> {
				throw failure;
			}
		});
		try {
			await service.receiveAddress(destination);
			throw new Error('expected the provider failure');
		} catch (error) {
			expect(error).to.equal(failure);
		}
	});
	it('rejects duplicate asset IDs and unsupported derivation methods', () => {
		const f = make();
		f.outputs.push(f.outputs[0]);
		expect(() => encodeSendFragment(f))
			.to.throw()
			.that.satisfies((e: unknown) =>
				isTapError(e, CourierErrorCode.InvalidFragment)
			);
		const other = make();
		other.outputs[0].derivationMethod = 1;
		expect(() => encodeSendFragment(other))
			.to.throw()
			.that.satisfies((e: unknown) =>
				isTapError(e, CourierErrorCode.InvalidFragment)
			);
	});
});
