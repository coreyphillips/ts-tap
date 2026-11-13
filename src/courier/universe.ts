import type { TapAddress } from '../address';
import {
	formatOutPoint,
	genesisId,
	isGenesisAsset,
	parseOutPoint
} from '../asset';
import { parseCompressedPubKey } from '../crypto';
import { isTapError, TapError } from '../errors';
import {
	abortable,
	isAbortError,
	throwIfAborted,
	type AbortSignalLike
} from '../flow';
import {
	decodeFile,
	decodeProof,
	encodeFile,
	fileLastProof,
	newFileRaw,
	txid,
	validateFile,
	type File,
	type Proof
} from '../proof';
import { CourierErrorCode } from './errors';
import { openFragment, sealFragment } from './ecies';
import {
	decodeSendFragment,
	deriveUniqueScriptKey,
	encodeSendFragment,
	fragmentFromProof,
	proofCommitment,
	type SendFragment
} from './fragment';
import {
	rpcBytes,
	CourierHttp,
	CourierHttpError,
	isRetryable,
	jsonObject,
	type CourierHttpOptions
} from './http';
import type {
	ChaCha20Poly1305,
	Courier,
	EcdhProvider,
	MailboxSigner,
	MailboxTransport,
	ProofLocator,
	ReceivedProof
} from './interface';
import { AuthMailbox } from './mailbox';

export const proofLocator = (p: Proof): ProofLocator => ({
	assetId: genesisId(p.asset.genesis).toString('hex'),
	scriptKey: p.asset.scriptKey.toString('hex'),
	anchorOutPoint: formatOutPoint({
		hash: txid(p.anchorTx),
		index: p.inclusionProof.outputIndex
	}),
	...(p.asset.groupKey
		? { groupKey: p.asset.groupKey.groupPubKey.toString('hex') }
		: {})
});

export const locatorKey = (loc: ProofLocator): string => {
	if (
		!/^[a-fA-F0-9]{64}$/.test(loc.assetId) ||
		!/^[a-fA-F0-9]{66}$/.test(loc.scriptKey)
	)
		throw new TapError(
			CourierErrorCode.LocatorMismatch,
			'invalid asset or script key'
		);
	parseCompressedPubKey(Buffer.from(loc.scriptKey, 'hex'));
	if (loc.groupKey) parseCompressedPubKey(Buffer.from(loc.groupKey, 'hex'));
	return `${loc.assetId.toLowerCase()}:${loc.scriptKey.toLowerCase()}:${formatOutPoint(
		parseOutPoint(loc.anchorOutPoint)
	)}`;
};

const matches = (p: Proof, loc: ProofLocator): boolean => {
	const actual = proofLocator(p);
	return (
		locatorKey(actual) === locatorKey(loc) &&
		(!loc.groupKey || actual.groupKey === loc.groupKey.toLowerCase())
	);
};

const decodeRemoteProof = (bytes: Buffer): Proof => {
	try {
		return decodeProof(bytes);
	} catch (error) {
		if (isTapError(error))
			throw new TapError(
				CourierErrorCode.InvalidResponse,
				'invalid remote proof encoding'
			);
		throw error;
	}
};

/**
 * tapd retries a failed group universe insert only for these gRPC statuses:
 * Canceled, DeadlineExceeded, ResourceExhausted, Unavailable and a rate
 * limited Unknown. grpc-gateway reports every Unknown as HTTP 500, so the
 * status alone would retry a universe that rejects the leaf for good.
 */
const retryableGroupInsert = (error: unknown): boolean => {
	if (error instanceof CourierHttpError && error.grpc)
		return (
			[1, 4, 8, 14].includes(error.grpc.code) ||
			(error.grpc.code === 2 && error.grpc.message.startsWith('rate limiter: '))
		);
	return isRetryable(error);
};

/** The leaf's proof bytes if it is the issuance that reveals `groupKey`. */
const groupAnchorLeaf = (
	item: unknown,
	groupKey: string
): Buffer | undefined => {
	let bytes: Buffer;
	let p: Proof;
	try {
		bytes = rpcBytes(jsonObject(item).proof);
		p = decodeRemoteProof(bytes);
	} catch (error) {
		// One malformed leaf must not hide a valid anchor later in the list.
		if (isTapError(error)) return undefined;
		throw error;
	}
	return p.groupKeyReveal &&
		isGenesisAsset(p.asset) &&
		p.asset.groupKey?.groupPubKey.toString('hex') === groupKey
		? bytes
		: undefined;
};

const pathFor = (loc: ProofLocator, group = false): string => {
	const point = parseOutPoint(loc.anchorOutPoint);
	const [hash] = formatOutPoint(point).split(':');
	return `/v1/taproot-assets/universe/proofs/${
		group ? 'group-key/' + loc.groupKey : 'asset-id/' + loc.assetId
	}/${hash}/${point.index}/${loc.scriptKey}`;
};

export interface UniverseCourierOptions extends CourierHttpOptions {
	mailbox?: {
		transport: MailboxTransport;
		signer: MailboxSigner;
		ecdh: EcdhProvider;
		aead: ChaCha20Poly1305;
	};
	/** Bound work on untrusted remote proof chains. Defaults to 420000, tapd's limit. */
	maxProofs?: number;
}

/**
 * REST Universe proof courier and optional authenticated V2 mailbox. The
 * constructor throws `ERR_COURIER_ENDPOINT` unless the options give a REST
 * endpoint for `uri`, so a courier factory fails before a send is funded.
 */
export class UniverseRpcCourier implements Courier {
	readonly http: CourierHttp;
	readonly mailbox?: AuthMailbox;
	constructor(
		uri: string,
		private readonly options: UniverseCourierOptions
	) {
		this.http = new CourierHttp(uri, options);
		if (options.mailbox && this.http.authMailbox)
			this.mailbox = new AuthMailbox(
				this.http,
				options.mailbox.transport,
				options.mailbox.signer
			);
	}

	async info(signal?: AbortSignalLike): Promise<Record<string, unknown>> {
		return this.http.request(
			'/v1/taproot-assets/universe/info',
			undefined,
			signal
		);
	}

	async deliverProof(
		locator: ProofLocator,
		bytes: Buffer,
		address?: TapAddress,
		signal?: AbortSignalLike
	): Promise<void> {
		throwIfAborted(signal);
		const file = decodeFile(bytes);
		validateFile(file);
		if (!matches(fileLastProof(file), locator))
			throw new TapError(CourierErrorCode.LocatorMismatch);
		// Collect the complete DAG before issuing a request. A conflicting locator
		// must not result in a partially uploaded transfer.
		const seen = new Map<string, Buffer>();
		const leaves: { p: Proof; bytes: Buffer; loc: ProofLocator }[] = [];
		const walk = (f: File, depth: number): void => {
			if (depth > 256)
				throw new TapError(
					CourierErrorCode.ProvenanceCycle,
					'nested proof depth exceeds 256'
				);
			for (const item of f.proofs) {
				const p = decodeProof(item.proofBytes);
				for (const child of p.additionalInputs) walk(child, depth + 1);
				const loc = proofLocator(p);
				const key = locatorKey(loc);
				const old = seen.get(key);
				if (old) {
					if (!old.equals(item.proofBytes))
						throw new TapError(
							CourierErrorCode.LocatorMismatch,
							'conflicting proofs for one locator'
						);
					continue;
				}
				seen.set(key, item.proofBytes);
				leaves.push({ p, bytes: item.proofBytes, loc });
				if (leaves.length > (this.options.maxProofs ?? 420_000))
					throw new TapError(
						CourierErrorCode.ProvenanceCycle,
						'proof count exceeds limit'
					);
			}
		};
		walk(file, 0);
		const insert = async (
			leaf: (typeof leaves)[number],
			group: boolean
		): Promise<void> => {
			const response = await this.http.request(
				pathFor(leaf.loc, group),
				{ asset_leaf: { proof: leaf.bytes.toString('hex') } },
				signal
			);
			const returned = decodeRemoteProof(
				rpcBytes(jsonObject(response.asset_leaf ?? response.assetLeaf).proof)
			);
			if (!matches(returned, leaf.loc))
				throw new TapError(
					CourierErrorCode.LocatorMismatch,
					'universe acknowledged a different asset proof'
				);
		};
		for (const leaf of leaves) {
			await this.http.retry(() => insert(leaf, false), false, signal);
			if (!leaf.loc.groupKey) continue;
			// Receivers can always fetch from the asset ID universe. The group
			// copy is for discovery, so tapd only warns when it is refused.
			try {
				await this.http.retry(
					() => insert(leaf, true),
					retryableGroupInsert,
					signal
				);
			} catch (error) {
				if (isAbortError(error) || retryableGroupInsert(error)) throw error;
				this.options.logger?.warn(
					`group universe refused the proof for asset ${leaf.loc.assetId}`,
					error
				);
			}
		}
		if (address?.version === 2)
			await this.deliverFragment([{ locator, file: bytes }], address, signal);
	}

	async deliverProofs(
		proofs: ReceivedProof[],
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<void> {
		for (const item of proofs)
			await this.deliverProof(item.locator, item.file, undefined, signal);
		if (address.version === 2)
			await this.deliverFragment(proofs, address, signal);
	}

	private async deliverFragment(
		proofs: ReceivedProof[],
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<void> {
		const config = this.options.mailbox;
		if (!config || !this.mailbox)
			throw new TapError(CourierErrorCode.MailboxRequired);
		if (!proofs.length)
			throw new TapError(
				CourierErrorCode.InvalidFragment,
				'missing fragment outputs'
			);
		const p = fileLastProof(decodeFile(proofs[0].file));
		const fragment = fragmentFromProof(p, address);
		for (const other of proofs.slice(1)) {
			const leaf = fileLastProof(decodeFile(other.file));
			const part = fragmentFromProof(leaf, address);
			if (
				formatOutPoint(part.outPoint) !== formatOutPoint(fragment.outPoint) ||
				!part.taprootAssetRoot.equals(fragment.taprootAssetRoot)
			)
				throw new TapError(
					CourierErrorCode.InvalidFragment,
					'fragment outputs use different anchors'
				);
			fragment.outputs.push(...part.outputs);
		}
		const sealed = await abortable(
			sealFragment(
				address.scriptKey,
				encodeSendFragment(fragment),
				config.ecdh,
				config.aead
			),
			signal
		);
		// tapd returns the existing message ID for the same receiver and outpoint,
		// including after removal. This makes post-broadcast resume idempotent.
		await this.http.retry(
			() => this.mailbox!.send(address.scriptKey, sealed, p, signal),
			false,
			signal
		);
	}

	private async fetchOne(
		loc: ProofLocator,
		retryMissing: boolean,
		signal?: AbortSignalLike
	): Promise<Buffer> {
		locatorKey(loc);
		return this.http.retry(
			async () => {
				if (loc.groupKey) {
					try {
						const response = await this.http.request(
							pathFor(loc, true),
							undefined,
							signal
						);
						const bytes = rpcBytes(
							jsonObject(response.asset_leaf ?? response.assetLeaf).proof
						);
						if (matches(decodeRemoteProof(bytes), loc)) return bytes;
					} catch (error) {
						if (
							!(error instanceof CourierHttpError) ||
							![404, 500].includes(error.status)
						)
							throw error;
					}
				}
				const response = await this.http.request(
					pathFor(loc),
					undefined,
					signal
				);
				const bytes = rpcBytes(
					jsonObject(response.asset_leaf ?? response.assetLeaf).proof
				);
				if (!matches(decodeRemoteProof(bytes), loc))
					throw new TapError(
						CourierErrorCode.LocatorMismatch,
						'universe returned a different proof'
					);
				return bytes;
			},
			retryMissing,
			signal
		);
	}

	/** Fetches the group anchor issuance; the caller must verify it before trusting the group. */
	async receiveGroupProof(
		groupKey: string,
		signal?: AbortSignalLike
	): Promise<Buffer> {
		parseCompressedPubKey(Buffer.from(groupKey, 'hex'));
		const key = groupKey.toLowerCase();
		for (
			let offset = 0;
			offset < (this.options.maxProofs ?? 420_000);
			offset += 100
		) {
			let response: Record<string, unknown>;
			try {
				response = await this.http.retry(
					() =>
						this.http.request(
							`/v1/taproot-assets/universe/leaves/group-key/${key}?id.proof_type=PROOF_TYPE_ISSUANCE&offset=${offset}&limit=100`,
							undefined,
							signal
						),
					false,
					signal
				);
			} catch (error) {
				if (error instanceof CourierHttpError && error.status === 404)
					throw new TapError(
						CourierErrorCode.ProofNotFound,
						'universe has no issuance leaves for the group'
					);
				throw error;
			}
			const page = response.leaves;
			if (!Array.isArray(page))
				throw new TapError(
					CourierErrorCode.InvalidResponse,
					'missing group leaves'
				);
			for (const item of page) {
				const bytes = groupAnchorLeaf(item, key);
				if (bytes) return encodeFile(newFileRaw(0, [bytes]));
			}
			// An empty page that claims more would otherwise cost a request per
			// 100 leaves up to maxProofs.
			if (!page.length || !(response.has_more ?? response.hasMore)) break;
		}
		throw new TapError(
			CourierErrorCode.ProofNotFound,
			'group anchor issuance not found'
		);
	}

	async receiveProof(
		locator: ProofLocator,
		signal?: AbortSignalLike
	): Promise<Buffer> {
		return this.receiveProofFile(locator, true, signal);
	}

	private async receiveProofFile(
		locator: ProofLocator,
		retryMissing: boolean,
		signal?: AbortSignalLike
	): Promise<Buffer> {
		const reversed: Buffer[] = [];
		const visited = new Set<string>();
		let loc = locator;
		for (;;) {
			const key = locatorKey(loc);
			if (
				visited.has(key) ||
				visited.size >= (this.options.maxProofs ?? 420_000)
			)
				throw new TapError(CourierErrorCode.ProvenanceCycle);
			visited.add(key);
			const bytes = await this.fetchOne(loc, retryMissing, signal);
			const p = decodeProof(bytes);
			reversed.push(bytes);
			if (isGenesisAsset(p.asset)) break;
			const root =
				p.asset.prevWitnesses[0]?.splitCommitment?.rootAsset ?? p.asset;
			const prev = root.prevWitnesses[0]?.prevId;
			if (!prev)
				throw new TapError(
					CourierErrorCode.InvalidResponse,
					'transfer has no primary input'
				);
			loc = {
				assetId: prev.id.toString('hex'),
				scriptKey: prev.scriptKey.toString('hex'),
				anchorOutPoint: formatOutPoint(prev.outPoint),
				groupKey: locator.groupKey
			};
		}
		return encodeFile(newFileRaw(0, reversed.reverse()));
	}

	async receiveAddress(
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<ReceivedProof> {
		const proofs = await this.receiveAddressProofs(address, [], signal);
		if (proofs.length !== 1)
			throw new TapError(
				CourierErrorCode.InvalidFragment,
				'multiple asset tranches require receiveAddressProofs'
			);
		return proofs[0];
	}

	async receiveAddressProofs(
		address: TapAddress,
		excludeLocators: readonly ProofLocator[] = [],
		signal?: AbortSignalLike
	): Promise<ReceivedProof[]> {
		const config = this.options.mailbox;
		if (address.version !== 2 || !config || !this.mailbox)
			throw new TapError(CourierErrorCode.MailboxRequired);
		const excluded = new Set(excludeLocators.map(locatorKey));
		const messages = await this.mailbox.receive(address.scriptKey, { signal });
		const reject = (id: bigint, reason: string, error?: unknown): void =>
			this.options.logger?.warn(
				`mailbox message ${id} rejected: ${reason}`,
				error
			);
		let candidateError: unknown;
		for (const message of messages) {
			throwIfAborted(signal);
			let plaintext: Buffer;
			try {
				plaintext = await abortable(
					openFragment(
						address.scriptKey,
						message.payload,
						config.ecdh,
						config.aead
					),
					signal
				);
			} catch (error) {
				// A malformed public inbox message must not block later deliveries.
				// Errors from the host key provider still reach the caller.
				if (
					isTapError(error, CourierErrorCode.InvalidCiphertext) ||
					isTapError(error, CourierErrorCode.Decryption)
				) {
					reject(message.id, 'cannot be decrypted', error);
					continue;
				}
				throw error;
			}
			let fragment: SendFragment;
			try {
				fragment = decodeSendFragment(plaintext);
			} catch (error) {
				if (isTapError(error)) {
					reject(message.id, 'invalid send fragment', error);
					continue;
				}
				throw error;
			}
			const outputs = fragment.outputs.filter(
				(output) =>
					address.assetId.equals(Buffer.alloc(32)) ||
					output.assetId.equals(address.assetId)
			);
			if (!outputs.length) {
				reject(message.id, 'no output for the address asset');
				continue;
			}
			if (
				address.amount !== 0n &&
				outputs.reduce((sum, output) => sum + output.amount, 0n) !==
					address.amount
			) {
				reject(message.id, 'amount differs from the address');
				continue;
			}
			try {
				const results: ReceivedProof[] = [];
				for (const output of outputs) {
					if (
						!deriveUniqueScriptKey(address.scriptKey, output.assetId).equals(
							output.scriptKey
						)
					)
						throw new TapError(
							CourierErrorCode.InvalidFragment,
							'fragment script key mismatch'
						);
					const loc: ProofLocator = {
						assetId: output.assetId.toString('hex'),
						scriptKey: output.scriptKey.toString('hex'),
						anchorOutPoint: formatOutPoint(fragment.outPoint),
						groupKey: address.groupKey?.toString('hex')
					};
					if (excluded.has(locatorKey(loc))) continue;
					// A missing candidate must not monopolize the inbox retry budget.
					const file = await this.receiveProofFile(loc, false, signal);
					const p = fileLastProof(decodeFile(file));
					// The block is not compared. The mailbox keeps the first fragment
					// for an outpoint, so after a reorg it names a block the repaired
					// proof has left. The receiver checks the proof's block itself.
					if (
						p.asset.amount !== output.amount ||
						p.asset.version !== output.assetVersion ||
						!p.inclusionProof.internalKey
							.subarray(1)
							.equals(address.internalKey.subarray(1)) ||
						!proofCommitment(p).assetRoot.equals(fragment.taprootAssetRoot)
					)
						throw new TapError(
							CourierErrorCode.InvalidFragment,
							'fragment does not match its proof or address'
						);
					results.push({
						locator: loc,
						file,
						mailboxMessageId: String(message.id)
					});
				}
				if (results.length) return results;
			} catch (error) {
				const missing =
					error instanceof CourierHttpError && error.status === 404;
				const rejected =
					isTapError(error) &&
					[
						CourierErrorCode.LocatorMismatch,
						CourierErrorCode.InvalidFragment,
						CourierErrorCode.InvalidResponse,
						CourierErrorCode.ProvenanceCycle
					].some((code) => error.code === code);
				if (!missing && !rejected) throw error;
				reject(
					message.id,
					missing ? 'proof not found in the universe' : 'proof does not match',
					error
				);
				candidateError ??= error;
			}
		}
		if (candidateError) throw candidateError;
		throw new TapError(
			CourierErrorCode.ProofNotFound,
			'no matching mailbox fragment'
		);
	}

	async acknowledgeAddress(
		address: TapAddress,
		proofs: ReceivedProof[],
		signal?: AbortSignalLike
	): Promise<void> {
		if (!this.mailbox) throw new TapError(CourierErrorCode.MailboxRequired);
		const ids = [
			...new Set(
				proofs
					.map((p) => p.mailboxMessageId)
					.filter((id): id is string => id !== undefined)
			)
		];
		if (ids.length)
			await this.mailbox.remove(address.scriptKey, ids.map(BigInt), signal);
	}
}

/** An in-process courier for tests and applications that exchange files directly. */
export class MemoryCourier implements Courier {
	private readonly files = new Map<string, Buffer>();
	private readonly addresses = new Map<string, ProofLocator[]>();
	async deliverProof(
		locator: ProofLocator,
		file: Buffer,
		address?: TapAddress,
		signal?: AbortSignalLike
	): Promise<void> {
		throwIfAborted(signal);
		if (!matches(fileLastProof(decodeFile(file)), locator))
			throw new TapError(CourierErrorCode.LocatorMismatch);
		this.files.set(locatorKey(locator), Buffer.from(file));
		if (address) {
			const key = address.scriptKey.toString('hex');
			const list = this.addresses.get(key) ?? [];
			if (!list.some((item) => locatorKey(item) === locatorKey(locator)))
				list.push({ ...locator });
			this.addresses.set(key, list);
		}
	}
	async deliverProofs(
		proofs: ReceivedProof[],
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<void> {
		for (const item of proofs)
			await this.deliverProof(item.locator, item.file, address, signal);
	}
	async receiveGroupProof(
		groupKey: string,
		signal?: AbortSignalLike
	): Promise<Buffer> {
		throwIfAborted(signal);
		for (const file of this.files.values()) {
			for (const item of decodeFile(file).proofs) {
				const p = decodeProof(item.proofBytes);
				if (
					p.groupKeyReveal &&
					isGenesisAsset(p.asset) &&
					p.asset.groupKey?.groupPubKey.toString('hex') ===
						groupKey.toLowerCase()
				)
					return encodeFile(newFileRaw(0, [item.proofBytes]));
			}
		}
		throw new TapError(
			CourierErrorCode.ProofNotFound,
			'group anchor issuance not found'
		);
	}

	async receiveProof(
		locator: ProofLocator,
		signal?: AbortSignalLike
	): Promise<Buffer> {
		throwIfAborted(signal);
		const file = this.files.get(locatorKey(locator));
		if (!file) throw new TapError(CourierErrorCode.ProofNotFound);
		return Buffer.from(file);
	}
	async receiveAddress(
		address: TapAddress,
		signal?: AbortSignalLike
	): Promise<ReceivedProof> {
		const proofs = await this.receiveAddressProofs(address, [], signal);
		if (proofs.length !== 1)
			throw new TapError(
				CourierErrorCode.InvalidFragment,
				'multiple asset tranches require receiveAddressProofs'
			);
		return proofs[0];
	}
	async receiveAddressProofs(
		address: TapAddress,
		excludeLocators: readonly ProofLocator[] = [],
		signal?: AbortSignalLike
	): Promise<ReceivedProof[]> {
		throwIfAborted(signal);
		const excluded = new Set(excludeLocators.map(locatorKey));
		const list = (
			this.addresses.get(address.scriptKey.toString('hex')) ?? []
		).filter((loc) => !excluded.has(locatorKey(loc)));
		const matchesAddress = list.filter(
			(loc) =>
				(address.assetId.equals(Buffer.alloc(32)) ||
					loc.assetId === address.assetId.toString('hex')) &&
				(!address.groupKey || loc.groupKey === address.groupKey.toString('hex'))
		);
		const first = matchesAddress[0];
		if (!first) throw new TapError(CourierErrorCode.ProofNotFound);
		return Promise.all(
			matchesAddress
				.filter((loc) => loc.anchorOutPoint === first.anchorOutPoint)
				.map(async (loc) => ({
					locator: { ...loc },
					file: await this.receiveProof(loc)
				}))
		);
	}
	async acknowledgeAddress(
		address: TapAddress,
		proofs: ReceivedProof[],
		signal?: AbortSignalLike
	): Promise<void> {
		throwIfAborted(signal);
		const removed = new Set(proofs.map((p) => locatorKey(p.locator)));
		const key = address.scriptKey.toString('hex');
		this.addresses.set(
			key,
			(this.addresses.get(key) ?? []).filter(
				(loc) => !removed.has(locatorKey(loc))
			)
		);
	}
}
