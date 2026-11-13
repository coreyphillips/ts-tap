import { expect } from 'chai';
import { isTapError, type TapError } from '../../src/errors';
import { ScriptKeyType } from '../../src/asset/script-key';
import { AssetType } from '../../src/asset/types';
import {
	preimageFromBranch,
	preimageFromLeaf,
	TAPROOT_ASSETS_MARKER,
	tapLeafHash,
	BASE_LEAF_VERSION,
	type TapscriptPreimage
} from '../../src/commitment/tapscript';
import { decodeFile, fileLastProof } from '../../src/proof/file';
import { TransitionVersion, type Proof } from '../../src/proof/proof';
import type { VerifierContext } from '../../src/proof/verifier';
import { verifyFile } from '../../src/proof/verify';
import {
	BatchState,
	TAPROOT_ASSETS_KEY_FAMILY,
	TapgardenErrorCode,
	tweakedScriptKey,
	validateSeedling,
	type MintResult,
	type OwnedAssetRecord,
	type Seedling
} from '../../src/tapgarden';
import { newEnv, type Env } from './tapgarden_fixtures';

const expectCode = async (fn: () => unknown, code: string): Promise<void> => {
	try {
		await fn();
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const seedling = (name: string, extra: Partial<Seedling> = {}): Seedling => ({
	name,
	type: AssetType.Normal,
	amount: 1000n,
	...extra
});

const mint = async (
	env: Env,
	seedlings: Seedling[],
	tapscriptSibling?: TapscriptPreimage
): Promise<MintResult> => {
	for (const s of seedlings) await env.minter.queue(s);
	const res = await env.minter.finalize({
		feeRate: 2,
		...(tapscriptSibling ? { tapscriptSibling } : {})
	});
	expect(res.state).to.equal(BatchState.Broadcast);
	return env.minter.waitForConfirmation(res.batchId);
};

// A verifier that knows only the groups the minter stored.
const ctxOf = (env: Env, activationHeight?: number): VerifierContext => ({
	headerVerifier: (h, height) => env.chain.verifyHeader(h, height),
	groupVerifier: async (gk): Promise<void> => {
		if (!(await env.stores.assets.getGroup(gk.toString('hex')))) {
			throw new Error('unknown group');
		}
	},
	chainLookup: env.chain,
	...(activationHeight !== undefined ? { activationHeight } : {})
});

/** Exports every minted file and verifies it outside the minter. */
const verifyAll = async (
	env: Env,
	version: number,
	activationHeight?: number
): Promise<void> => {
	const owned = await env.minter.listAssets();
	expect(owned).to.not.be.empty;
	for (const a of owned) {
		const f = decodeFile(
			await env.minter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		);
		expect(fileLastProof(f).version).to.equal(version);
		const snap = await verifyFile(f, ctxOf(env, activationHeight));
		expect(snap.asset.amount.toString()).to.equal(a.amount);
	}
};

const lastProof = async (env: Env, a: OwnedAssetRecord): Promise<Proof> =>
	fileLastProof(
		decodeFile(
			await env.minter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		)
	);

const byName = async (env: Env, name: string): Promise<OwnedAssetRecord> =>
	(await env.minter.listAssets()).find((a) => a.name === name)!;

const leaf = (tag: string): TapscriptPreimage =>
	preimageFromLeaf(
		Buffer.concat([
			Buffer.from([0x20]),
			Buffer.alloc(32, tag.charCodeAt(0)),
			Buffer.from([0xac])
		])
	);
const root = (tag: string): Buffer =>
	tapLeafHash(BASE_LEAF_VERSION, leaf(tag).preimage.subarray(2));

const modes = [
	{ name: 'V0 without activation', version: TransitionVersion.V0 },
	{
		name: 'V1 with activation',
		version: TransitionVersion.V1,
		activationHeight: 1
	}
];

describe('tapgarden mint options', () => {
	for (const mode of modes) {
		const opts = {
			proofVersion: mode.version,
			...(mode.activationHeight
				? { activationHeight: mode.activationHeight }
				: {})
		};
		const verify = (env: Env): Promise<void> =>
			verifyAll(env, mode.version, mode.activationHeight);

		for (const groupKeyVersion of [0, 1]) {
			it(`mints a V${groupKeyVersion} group anchor and its members in one batch (${mode.name})`, async () => {
				const env = newEnv(opts);
				await mint(env, [
					seedling('anchor', { newGroup: true, groupKeyVersion }),
					seedling('member', { groupAnchor: 'anchor', amount: 5n }),
					seedling('loner'),
					seedling('member 2', { groupAnchor: 'anchor', amount: 7n })
				]);
				expect(env.wallet.funds).to.equal(1);
				const anchor = await byName(env, 'anchor');
				expect(anchor.groupKey).to.be.a('string');
				for (const name of ['member', 'member 2']) {
					const m = await byName(env, name);
					expect(m.groupKey).to.equal(anchor.groupKey);
					// Proven against the group, which the anchor's reveal starts.
					expect((await lastProof(env, m)).groupKeyReveal).to.equal(undefined);
				}
				expect((await byName(env, 'loner')).groupKey).to.equal(undefined);
				expect((await lastProof(env, anchor)).groupKeyReveal?.version).to.equal(
					groupKeyVersion
				);
				await verify(env);
				const [group] = await env.minter.listBalances({ groupBy: 'groupKey' });
				expect(group.balance).to.equal(1012n);
			});

			it(`mints a V${groupKeyVersion} group on a caller's internal key and tapscript root, then reissues into it (${mode.name})`, async () => {
				const env = newEnv(opts);
				const internal = await env.keys.deriveNextKey(300);
				const groupRoot = root('g');
				await mint(env, [
					seedling('anchor', {
						newGroup: true,
						groupKeyVersion,
						groupInternalKey: internal,
						groupTapscriptRoot: groupRoot
					})
				]);
				const anchor = await byName(env, 'anchor');
				const group = (await env.stores.assets.getGroup(anchor.groupKey!))!;
				expect(group.rawKey).to.deep.equal({
					pubKey: internal.pubKey.toString('hex'),
					family: 300,
					index: 0
				});
				const reveal = (await lastProof(env, anchor)).groupKeyReveal!;
				if (reveal.version === 0) {
					expect(reveal.rawKey).to.deep.equal(internal.pubKey);
					expect(reveal.tapscriptRoot).to.deep.equal(groupRoot);
					expect(group.tapscriptRoot).to.equal(groupRoot.toString('hex'));
				} else {
					expect(reveal.internalKey).to.deep.equal(internal.pubKey);
					expect(reveal.customSubtreeRoot).to.deep.equal(groupRoot);
					expect(group.customSubtreeRoot).to.equal(groupRoot.toString('hex'));
				}
				await verify(env);
				// The reissuance signs with the caller's key and root.
				await mint(env, [
					seedling('again', { groupKey: Buffer.from(anchor.groupKey!, 'hex') })
				]);
				expect((await byName(env, 'again')).groupKey).to.equal(anchor.groupKey);
				await verify(env);
			});
		}

		it(`mints to a caller's script key (${mode.name})`, async () => {
			const env = newEnv(opts);
			const raw = await env.keys.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
			const tweak = root('s');
			const pubKey = tweakedScriptKey(raw.pubKey, tweak);
			const plain = await env.keys.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
			await mint(env, [
				seedling('scripted', { scriptKey: { pubKey, rawKey: raw, tweak } }),
				seedling('bip86', {
					scriptKey: {
						pubKey: tweakedScriptKey(plain.pubKey),
						rawKey: plain
					}
				})
			]);
			const a = await byName(env, 'scripted');
			expect(a.scriptKey).to.equal(pubKey.toString('hex'));
			expect(a.scriptKeyTweak).to.equal(tweak.toString('hex'));
			expect(a.scriptKeyDescriptor?.pubKey).to.equal(
				raw.pubKey.toString('hex')
			);
			expect(a.scriptKeyType).to.equal(ScriptKeyType.ScriptPathExternal);
			const b = await byName(env, 'bip86');
			expect(b.scriptKeyTweak).to.equal(undefined);
			expect(b.scriptKeyType).to.equal(ScriptKeyType.Bip86);
			await verify(env);
		});

		const siblings: [string, () => TapscriptPreimage][] = [
			['leaf', (): TapscriptPreimage => leaf('l')],
			[
				'branch',
				(): TapscriptPreimage => preimageFromBranch(root('a'), root('b'))
			]
		];
		for (const [kind, sibling] of siblings) {
			it(`anchors a batch next to a tapscript ${kind} sibling (${mode.name})`, async () => {
				const env = newEnv(opts);
				await mint(
					env,
					[seedling('one'), seedling('two', { newGroup: true })],
					sibling()
				);
				for (const a of await env.minter.listAssets()) {
					const p = await lastProof(env, a);
					expect(
						p.inclusionProof.commitmentProof?.tapSiblingPreimage
					).to.deep.equal(sibling());
				}
				await verify(env);
			});
		}
	}

	it('a group member must follow its anchor in the batch and match its type and decimal display', async () => {
		const env = newEnv();
		await expectCode(
			() => env.minter.queue(seedling('m', { groupAnchor: 'anchor' })),
			TapgardenErrorCode.UnknownGroupAnchor
		);
		await env.minter.queue(seedling('plain'));
		await expectCode(
			() => env.minter.queue(seedling('m', { groupAnchor: 'plain' })),
			TapgardenErrorCode.UnknownGroupAnchor
		);
		await env.minter.queue(seedling('anchor', { newGroup: true }));
		await expectCode(
			() =>
				env.minter.queue({
					name: 'm',
					type: AssetType.Collectible,
					amount: 1n,
					groupAnchor: 'anchor'
				}),
			TapgardenErrorCode.GroupTypeMismatch
		);
		await expectCode(
			() =>
				env.minter.queue(
					seedling('m', {
						groupAnchor: 'anchor',
						meta: {
							type: 0,
							data: Buffer.from('x'),
							decimalDisplay: 2,
							universeCommitments: false,
							unknownOddTypes: []
						}
					})
				),
			TapgardenErrorCode.DecDisplayMismatch
		);
	});

	it('rejects malformed option combinations before queueing', async () => {
		const env = newEnv();
		const key = await env.keys.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		const other = await env.keys.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		const cases: [Partial<Seedling>, string][] = [
			[{ newGroup: true, groupAnchor: 'a' }, TapgardenErrorCode.GroupConflict],
			[
				{ groupKey: Buffer.from(key.pubKey), groupAnchor: 'a' },
				TapgardenErrorCode.GroupConflict
			],
			[{ groupInternalKey: key }, TapgardenErrorCode.GroupConflict],
			[{ groupTapscriptRoot: root('r') }, TapgardenErrorCode.GroupConflict],
			[
				{ newGroup: true, groupTapscriptRoot: Buffer.alloc(31) },
				TapgardenErrorCode.InvalidTapscriptRoot
			],
			[
				{
					newGroup: true,
					groupKeyVersion: 1,
					groupTapscriptRoot: Buffer.alloc(32)
				},
				TapgardenErrorCode.InvalidTapscriptRoot
			],
			[
				{
					scriptKey: {
						pubKey: tweakedScriptKey(key.pubKey, Buffer.from([1])),
						rawKey: key,
						tweak: Buffer.from([1])
					}
				},
				TapgardenErrorCode.InvalidTapscriptRoot
			],
			[
				{
					newGroup: true,
					groupInternalKey: { pubKey: key.pubKey } as typeof key
				},
				TapgardenErrorCode.InvalidKey
			],
			[
				{
					scriptKey: {
						pubKey: tweakedScriptKey(key.pubKey),
						rawKey: { ...key, locator: { family: 0x80000000, index: 0 } }
					}
				},
				TapgardenErrorCode.InvalidKey
			],
			[
				{
					scriptKey: {
						pubKey: tweakedScriptKey(key.pubKey),
						rawKey: { ...key, locator: { family: 0, index: 2 ** 32 } }
					}
				},
				TapgardenErrorCode.InvalidKey
			],
			[
				{
					scriptKey: {
						pubKey: tweakedScriptKey(other.pubKey),
						rawKey: key
					}
				},
				TapgardenErrorCode.InvalidKey
			],
			[
				{
					scriptKey: {
						pubKey: tweakedScriptKey(key.pubKey),
						rawKey: key,
						tweak: root('t')
					}
				},
				TapgardenErrorCode.InvalidKey
			]
		];
		for (const [extra, code] of cases) {
			await expectCode(() => validateSeedling(seedling('x', extra)), code);
			await expectCode(() => env.minter.queue(seedling('x', extra)), code);
		}
		expect(await env.minter.pendingBatch()).to.equal(undefined);
	});

	it('refuses a batch sibling that cannot be hashed or is a Taproot Asset commitment, and leaves the batch pending', async () => {
		const env = newEnv();
		await env.minter.queue(seedling('one'));
		const commitmentLeaf: TapscriptPreimage = {
			type: 0,
			preimage: Buffer.concat([
				Buffer.from([BASE_LEAF_VERSION, 73, 0]),
				TAPROOT_ASSETS_MARKER,
				Buffer.alloc(40)
			])
		};
		for (const bad of [
			{ type: 1, preimage: Buffer.alloc(63) },
			{ type: 2, preimage: Buffer.alloc(64) },
			commitmentLeaf,
			preimageFromLeaf(Buffer.alloc(65536, 0x51))
		]) {
			await expectCode(
				() => env.minter.finalize({ feeRate: 1, tapscriptSibling: bad }),
				TapgardenErrorCode.InvalidTapscriptSibling
			);
		}
		expect((await env.minter.pendingBatch())?.seedlings).to.have.length(1);
		expect(env.wallet.funds).to.equal(0);
	});
});
