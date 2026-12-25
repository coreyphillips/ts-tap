import assert from 'node:assert/strict';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tapsend
} from '../../../src';
import { groupedFundingFixture } from '../../../tests/unit/dual_grouped_funding_fixture';
import { fixture, pub } from '../../../tests/unit/dual_funding_fixtures';
import { hostLock } from '../../../tests/unit/tapgarden_fixtures';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	keep,
	ownedScript,
	pack,
	point,
	save,
	unbytes,
	unpack,
	type LocalPlan,
	type Proposal
} from '../src/lightning-dual-funding-data';
import type { AssetLightningWallet } from '../src/lightning-service';
import { spliceKey, spliceNamespace } from '../src/lightning-dual-splice-store';

/**
 * A confirmed dual-funded opening of two devices: GFX's two issuances of
 * one group by default, or with `single` FX's one issuance (410 units the
 * initiator's, 250 the acceptor's), the form a conversion converts (#2151
 * T2b). `exitProfile` gives the funding output's key and value and each
 * exit's trees; with `payoutRevocationKey` each holder's exit keeps that
 * key, as a generation 5 opening's does.
 */
export async function openingFixture(
	exitProfile?: {
		fundingInternalKey: Buffer;
		fundingValue?: bigint;
		delayedPayoutKey?(
			holder: number,
			payoutKey: Buffer,
			assetId: Buffer,
			channelId: string,
			fundingTxid: string
		): Buffer;
		payoutRevocationKey?(holder: number): Buffer;
		trees?(
			holder: number,
			index: number
		): Pick<tapsend.Allocation, 'internalKey' | 'nonAssetLeaves'>;
	},
	single = false
) {
	const {
		request: initial,
		owners,
		keys,
		verification,
		env,
		idA,
		idB,
		group
	} = single
		? // FX's one issuance, ungrouped: no group key (read as absent below).
			((await (async (): Promise<unknown> => {
				const fx = await fixture();
				const id = fx.request.balances[0].assetId;
				return { ...fx, idA: id, idB: id, group: undefined };
			})()) as unknown as Awaited<ReturnType<typeof groupedFundingFixture>>)
		: await groupedFundingFixture(exitProfile?.fundingValue);
	const descriptors = await Promise.all(
		owners.map(async (keyring) => ({
			joint: tapgarden.keyRecord(await keyring.deriveNextKey(212)),
			payout: tapgarden.keyRecord(await keyring.deriveNextKey(212)),
			changeScript: tapgarden.keyRecord(await keyring.deriveNextKey(212)),
			changeAnchor: tapgarden.keyRecord(await keyring.deriveNextKey(212))
		}))
	);
	const attempt = hex(initial.attemptId),
		channelId = attempt;
	const request = {
		...initial,
		initiatorKey: ownedScript(descriptors[0].joint).subarray(1),
		acceptorKey: ownedScript(descriptors[1].joint).subarray(1),
		inputs: initial.inputs.map((item, i) => ({
			...item,
			serialId: BigInt(1000 + i)
		})),
		outputs: initial.outputs.map((o) => {
			if (o.role === 'funding')
				return {
					...o,
					serialId: 0n,
					...(exitProfile
						? {
								internalKey: exitProfile.fundingInternalKey,
								value: exitProfile.fundingValue ?? 1200n
							}
						: {})
				};
			assert(o.role === 'asset-change');
			const index = o.owner === 'initiator' ? 0 : 1;
			return {
				...o,
				serialId: BigInt(2 + index),
				scriptKey: ownedScript(descriptors[index].changeScript),
				internalKey: tapgarden.keyFromRecord(descriptors[index].changeAnchor)
					.pubKey
			};
		})
	};
	const plan = await lightning.prepareDualFunding(request, verification);
	const consents = await Promise.all(
		owners.map((owner, i) =>
			owner.signVirtualTx({
				key: tapgarden.keyFromRecord(descriptors[i].joint),
				sigHash: plan.layoutDigest
			})
		)
	);
	const ack = { initiator: consents[0], acceptor: consents[1] };
	const shares = await Promise.all(
		lightning.authorizeDualFunding(plan, ack).map(async (s) => {
			const i = s.owner === 'initiator' ? 0 : 1;
			return {
				...s,
				signature: await owners[i].signVirtualTx({
					key: keys[i],
					sigHash: s.sigHash
				})
			};
		})
	);
	const result = lightning.completeDualFunding(plan, ack, shares);
	const raw = encodeFundingEvidence(
		attempt,
		result.prove().map((r) => r.provenance)
	);
	await env.wallet.broadcast(result.transaction);
	const receipts = result.prove(
		await env.chain.waitForConfirmation(result.transaction, 3)
	);
	const oldOutpoint = { hash: proof.txid(result.transaction), index: 0 };
	const pair = owners.map((_, i): Proposal => {
		const owner = i === 0 ? 'initiator' : 'acceptor';
		return {
			version: 1,
			attempt,
			owner,
			jointKey: hex(ownedScript(descriptors[i].joint).subarray(1)),
			payoutKey: hex(ownedScript(descriptors[i].payout)),
			...(group && { group: hex(group) }),
			assets: [
				{ id: hex(i === 0 ? idA : idB), units: i === 0 ? '410' : '250' }
			],
			inputs: request.inputs
				.filter((input) => input.owner === owner)
				.map((input) => ({
					prevTx: bytes(proof.encodeTx(input.prevTx)),
					vout: input.outputIndex,
					serial: String(input.serialId),
					assets: input.assets!.map((a) => ({
						proof: bytes(proof.encodeProof(a.ownership)),
						history: bytes(proof.encodeFile(a.provenance))
					}))
				})),
			outputs: request.outputs
				.filter((o) => o.role === 'asset-change' && o.owner === owner)
				.map((o) => {
					assert(o.role === 'asset-change');
					return {
						serial: String(o.serialId),
						sats: String(o.value),
						role: o.role,
						key: hex(o.internalKey),
						script: hex(o.scriptKey)
					};
				})
		};
	});
	const exits = await Promise.all(
		[0, 1].map(async (holder) => {
			const joint: tapchannel.JointCommitmentRequest = {
				firstKey: request.initiatorKey,
				secondKey: request.acceptorKey,
				chainParamsHrp: 'taprt',
				stxo: true,
				spender: true,
				fundingProofs: result
					.prove()
					.filter((r) => r.outputIndex === 0)
					.map((r) => r.proof),
				fundingOutpoint: oldOutpoint,
				balances: request.balances.map((b) => ({
					assetId: b.assetId,
					local: holder === 0 ? b.initiator : b.acceptor,
					remote: holder === 0 ? b.acceptor : b.initiator
				})),
				allocations: [holder, 1 - holder].map((owner, index) => ({
					type:
						index === 0
							? tapsend.AllocationType.ToLocal
							: tapsend.AllocationType.ToRemote,
					amount: owner === 0 ? 410n : 250n,
					assetVersion: 1,
					outputIndex: index,
					btcAmount: exitProfile ? 550n : 400n,
					internalKey: pub(50 + index),
					...exitProfile?.trees?.(holder, index),
					sortTaprootKeyBytes: pub(50 + index).subarray(1),
					genScriptKey: (assetId) => {
						const payoutKey = ownedScript(descriptors[owner].payout);
						return {
							pubKey:
								index === 0 && exitProfile?.delayedPayoutKey
									? exitProfile.delayedPayoutKey(
											holder,
											payoutKey,
											assetId,
											channelId,
											Buffer.from(oldOutpoint.hash).reverse().toString('hex')
										)
									: payoutKey
						};
					}
				}))
			};
			const signatures = await Promise.all(
				tapchannel
					.jointCommitmentDigests(joint)
					.map(async ({ assetId, sigHash }) => {
						const [firstSignature, secondSignature] = await Promise.all(
							owners.map((keyring, owner) =>
								keyring.signVirtualTx({
									key: tapgarden.keyFromRecord(descriptors[owner].joint),
									sigHash
								})
							)
						);
						return { assetId, firstSignature, secondSignature };
					})
			);
			const { commitment } = tapchannel.completeJointCommitment(
				joint,
				signatures
			);
			const leaf = (l: typeof commitment.auxLeaves.localAuxLeaf) =>
				l && { script: hex(l.script), leafVersion: l.leafVersion };
			return {
				...(exitProfile?.payoutRevocationKey && {
					payoutRevocationKey: hex(exitProfile.payoutRevocationKey(holder))
				}),
				toLocal: leaf(commitment.auxLeaves.localAuxLeaf),
				toRemote: leaf(commitment.auxLeaves.remoteAuxLeaf),
				proofs: hex(tapchannelmsg.encodeCommitment(commitment))
			};
		})
	);
	const finalRecord = {
		transaction: bytes(proof.encodeTx(result.transaction)),
		root: hex(result.fundingRoot),
		proofDigest: hex(result.finalDigest),
		proofs: bytes(raw),
		fundingIndex: 0,
		minimumDepth: 3
	};
	async function device(i: number, walletGeneration?: 4 | 5) {
		const store = new lightning.MemoryLightningStore();
		const stores = tapgarden.memoryMintStores();
		const peer = hex(pub(21 + 1 - i));
		const local: LocalPlan = {
			channelId,
			peer,
			owner: pair[i].owner,
			proposal: pair[i],
			...(walletGeneration !== undefined && { walletGeneration }),
			...descriptors[i],
			psbt: '',
			maxFee: '1000',
			selected: []
		};
		save(store, 'local/' + attempt, local);
		keep(store, 'channel/' + channelId, request.attemptId);
		keep(store, 'paired/' + attempt, pack(pair));
		keep(store, 'layout/' + attempt, plan.layoutDigest);
		keep(store, 'consent/' + attempt, consents[i]);
		keep(store, 'final/' + attempt, pack(finalRecord));
		keep(
			store,
			'exits/' + attempt,
			pack({ local: exits[i], remote: exits[1 - i] })
		);
		const flags = { unspent: true };
		const wallet = {
			network: 'regtest',
			lock: hostLock().lock,
			keys: owners[i],
			stores,
			chain: Object.assign(Object.create(env.chain), {
				isAnchorUnspent: async (outpoint: asset.OutPoint, script: Buffer) =>
					flags.unspent &&
					outpoint.hash.equals(oldOutpoint.hash) &&
					script.equals(
						result.transaction.txOut[outpoint.index]?.pkScript ??
							Buffer.alloc(0)
					)
			}),
			freighter: { verifierContext: () => verification.context }
		} as unknown as AssetLightningWallet;
		async function importConfirmed(includeLocalChange = false) {
			for (const r of receipts) {
				const funding = r.outputIndex === 0;
				const owned = r.proof.asset.scriptKey.equals(
					ownedScript(descriptors[i].changeScript)
				);
				if (!funding && !(includeLocalChange && owned)) continue;
				const tip = r.proof.asset,
					loc = point(proof.proofOutPoint(r.proof));
				await stores.proofs.putProofFile(
					hex(r.assetId),
					hex(tip.scriptKey),
					proof.encodeFile(r.provenance),
					loc
				);
				await stores.assets.putAsset({
					assetId: hex(r.assetId),
					scriptKey: hex(tip.scriptKey),
					anchorOutPoint: loc,
					name: tip.genesis.tag,
					type: tip.genesis.type,
					amount: String(tip.amount),
					asset: hex(asset.encodeAsset(tip)),
					...(group && { groupKey: hex(group) }),
					watchOnly: funding,
					...(!funding && {
						scriptKeyDescriptor: descriptors[i].changeScript,
						anchorKeyDescriptor: descriptors[i].changeAnchor
					}),
					spentExternally: false
				});
			}
		}
		return {
			wallet,
			store,
			stores,
			flags,
			local,
			importConfirmed,
			query: { channelId, peer, oldOutpoint, stateNumber: 0n }
		};
	}
	return {
		exits,
		device,
		oldOutpoint,
		receipts,
		idA,
		idB,
		group,
		request,
		result,
		pair,
		attempt,
		verification,
		env
	};
}

/**
 * Rewrites attempt `attempt`'s retained splice receipt row raw (#245): the
 * receipt `receipt` padded past the 4 MiB one-object bound in a field no
 * reader decodes, in the row's own encoding. Answers the row it wrote.
 */
export function padRetainedReceipt(
	store: lightning.LightningStore,
	attempt: Buffer,
	receipt: object
): string {
	const key = spliceNamespace + spliceKey(attempt) + 'exits';
	assert.ok(store.transaction((tx) => tx.get(key)));
	const padded = { ...receipt, padding: '0'.repeat(5 * 1024 * 1024) };
	const row = JSON.stringify(bytes(Buffer.from(JSON.stringify(padded))));
	store.transaction((tx) => tx.put(key, row));
	return row;
}

/**
 * The own change and withdrawal files a splice kept beside attempt
 * `attempt` (#245), read raw: each row's `<outputIndex>/<assetId>` to the
 * file's bytes, in key order.
 */
export function ownSpliceRows(
	store: lightning.LightningStore,
	attempt: Buffer
): Map<string, Buffer> {
	const at = spliceNamespace + spliceKey(attempt) + 'own/';
	return store.transaction(
		(tx) =>
			new Map(
				tx
					.keys(at)
					.map((key): [string, Buffer] => [
						key.slice(at.length),
						unbytes(JSON.parse(tx.get(key)!) as string)
					])
			)
	);
}

/**
 * Rewrites attempt `attempt`'s local splice plan as a build before #245
 * wrote it, with no bundle form, so the attempt finalizes a version 1
 * bundle, every output's files in it.
 */
export function planAsVersion1(
	store: lightning.LightningStore,
	attempt: Buffer
): void {
	const key = spliceNamespace + spliceKey(attempt) + 'local';
	const raw = store.transaction((tx) => tx.get(key));
	assert.ok(raw);
	const local = unpack<Record<string, unknown>>(
		unbytes(JSON.parse(raw) as string)
	);
	delete local.bundleVersion;
	store.transaction((tx) => tx.put(key, JSON.stringify(bytes(pack(local)))));
}
