// Two independent wallets fund the same private asset channel. Each run gives
// one owner the chance to close it with the other Lightning peer disconnected.
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	BeignetNode,
	type IBeignetExtension,
	type IExtensionAttachment
} from 'beignet/node';
import * as native from 'beignet/lightning';
import {
	asset,
	lightning,
	isTapError,
	proof,
	tapfreighter,
	tapgarden
} from 'ts-tap';
import { BeignetErrorCode, unwrap } from '@ts-tap/beignet';
import {
	BeignetLightningErrorCode,
	createAssetLightningHost,
	isSpliceParentObservationPending,
	lightningStore
} from '@ts-tap/beignet/lightning';
import {
	bitcoin,
	configureTapd,
	connectAdapter,
	COURIER_URI,
	mine,
	tapd
} from './helpers';
import { freePort, until } from './lightning-regtest';
import { openDurable } from './restart';
import {
	advanceEmptyPayoutBlock,
	captureNativeFrame,
	restoreNativeFrame,
	restoreNativeHost
} from './lightning-splice-backup';
import { stageNativePeerEngine } from './lightning-native-peer';
import { NativeSpliceObservations } from './lightning-splice-observations';
import {
	exerciseAssetSplices,
	NativeSplicePolicy,
	type PendingExit,
	refuseUnrelatedWithdrawal,
	spliceNode
} from './lightning-asset-splice-regtest';

import { NativeRecoveryHtlc } from './lightning-splice-htlc-recovery';

export type Role = 'initiator' | 'acceptor';
const recovery = process.env.LIGHTNING_REGTEST_ASSET_RECOVERY === '1';
const splicing = recovery || process.env.LIGHTNING_REGTEST_ASSET_SPLICE === '1';
const breachTrace = process.env.LIGHTNING_REGTEST_ASSET_BREACH === '1';
type Adapter = ReturnType<typeof connectAdapter>;
type Genesis = ReturnType<typeof asset.decodeAsset>['genesis'];
export const sats = { initiator: 400_000n, acceptor: 200_000n };
export const units = { initiator: 410n, acceptor: 250n };
export const before = { initiator: 600n, acceptor: 400n };
const roles = ['initiator', 'acceptor'] as const;

const openingSteps = [
	'negotiating dual funding',
	'waiting for signed funding in Core',
	'waiting for confirmed channel_ready'
];

export function capable(): boolean {
	const api = (
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API;
	return api?.surfaces.includes('dualFunding:v1') === true;
}

export function describeError(error: unknown): string {
	const message =
		error instanceof Error
			? error.message
			: typeof error === 'string'
				? error
				: '';
	const first = message.split(/[\r\n\[{]/, 1)[0];
	if (
		!first ||
		/mnemonic|seed phrase|(?:private|secret) key|password|passphrase|[xt]prv/i.test(
			first
		)
	)
		return 'See the failing step';
	return first.replace(/[a-zA-Z0-9+/=_-]{40,}/g, '[data]').slice(0, 240);
}

export function wallet(
	dir: string,
	role: Role,
	port: number,
	abort: AbortController,
	engine = BeignetNode
) {
	let node: BeignetNode;
	let adapter: Adapter;
	let walletGeneration = 0;
	let hostStore: lightning.LightningStore;
	let recoveredHost: Awaited<ReturnType<typeof restoreNativeFrame>> | undefined;
	let recoveryInstalled = false;
	let restoreNumber = 0;
	const signedPayouts = new Map<string, string>();
	const importedPayouts = new Set<string>();
	const providerClaims: NativeProviderClaim[] = [];
	let frame: Awaited<ReturnType<typeof captureNativeFrame>> | undefined;
	const recoveredParents = new Set<string>();
	let allowedPeer: string | undefined;
	let wanted: Buffer | undefined;
	let payoutDelay: number | undefined;
	const splicePolicy = new NativeSplicePolicy(role);
	const spliceAdoptions = new Set<string>();
	const spliceObservations = new NativeSpliceObservations();
	let pending = 'initialization';
	const step = (label: string): void => {
		pending = label;
		console.log(role + ' ' + label);
	};
	const report = (error: unknown): void =>
		console.error(role + ' ' + pending + ': ' + describeError(error));
	const rejected = (stage: string, error: unknown): void => {
		const message = role + ' ' + stage + ': ' + describeError(error);
		console.error(message);
		abort.abort(Error(message));
	};
	const providerFailure = (
		method: string,
		error: unknown,
		input: unknown
	): void => {
		const stage = 'provider ' + method;
		if (
			recoveredHost &&
			[
				'confirmFunding',
				'retractFunding',
				'verifySpliceFunding',
				'confirmSpliceFunding',
				'retractSpliceFunding'
			].includes(method) &&
			isTapError(error, BeignetLightningErrorCode.Recovery) &&
			error.message ===
				BeignetLightningErrorCode.Recovery +
					': A restored payout locator cannot confirm or adopt channel funding'
		) {
			console.log(role + ' retained its recovery-only funding refusal');
			return;
		}
		if (
			breachTrace &&
			(method === 'verifySpliceFunding' || method === 'confirmSpliceFunding') &&
			error instanceof Error &&
			error.message === 'Candidate funding has already been spent'
		) {
			console.log(
				JSON.stringify({ owner: role, refusedSpentCandidate: method })
			);
			return;
		}
		if (isSpliceParentObservationPending(error, input)) {
			console.log(
				role +
					' returned the pending parent observation to the splice transport'
			);
			return;
		}
		if (spliceObservations.fundingReadFailure(method, error, input)) {
			console.log(role + ' returned the failed funding read to its watcher');
			return;
		}
		if (
			(method === 'verifySpliceFunding' || method === 'confirmSpliceFunding') &&
			error instanceof Error &&
			error.message ===
				'Original device lock disagrees with the candidate or chain' &&
			input &&
			typeof input === 'object' &&
			'currentLock' in input &&
			typeof input.currentLock === 'function' &&
			input.currentLock() === undefined
		) {
			console.log(role + ' discarded an expired ' + method + ' observation');
			return;
		}
		if (splicing && error instanceof Error) {
			const locations = (error.stack ?? '')
				.split('\n')
				.filter((row) => /^\s+at .*(?:\.ts|\.js):\d+:\d+\)?$/.test(row))
				.slice(0, 9);
			console.error(locations.join('\n'));
		}
		if (splicePolicy.recordRefusal(method, error)) {
			console.log(role + ' rejected the foreign splice issuance');
			return;
		}
		// Return transient chain reads to the live watcher's normal retry path.
		if (
			!openingSteps.includes(pending) &&
			[
				'recoverOutput',
				'confirmFunding',
				'retractFunding',
				'verifySpliceFunding',
				'confirmSpliceFunding',
				'retractSpliceFunding'
			].includes(method) &&
			isTapError(error, BeignetErrorCode.Wallet) &&
			[
				'Timed Out.',
				'close connect',
				'Connection to server lost, please retry'
			].some(
				(reason) => error.message === BeignetErrorCode.Wallet + ': ' + reason
			)
		) {
			console.error(role + ' ' + stage + ' retry: ' + describeError(error));
			return;
		}
		rejected(stage, error);
	};
	const durable = openDurable(join(dir, role + '-assets.sqlite'));
	const extension: IBeignetExtension = {
		id: 'ts-tap',
		api: 1,
		version: '1.0.0',
		attach(context) {
			const generation = ++walletGeneration;
			adapter = connectAdapter(
				context.wallet,
				durable.stores,
				durable.keyIndexes
			);
			if (splicing) {
				const read = adapter.chain.isAnchorUnspent.bind(adapter.chain);
				adapter.chain.isAnchorUnspent = (...args): Promise<boolean> =>
					spliceObservations.anchorRead(() => read(...args));
			}
			hostStore = lightningStore(
				context.storage,
				recoveredHost ? 'recovery-' + restoreNumber + '-ln/' : 'ln/'
			);
			if (recoveredHost && !recoveryInstalled) {
				restoreNativeHost(hostStore, recoveredHost);
				recoveryInstalled = true;
			}
			const host = createAssetLightningHost({
				store: hostStore,
				hrp: 'taprt',
				fixedOutputFees: {
					maxFeeSatoshis: 10000n,
					maxTotalFeeSatoshis: 100000n,
					maxPreparationFeeSatoshis: 2000n
				},
				dualFunding: {
					...(recovery && { assetSpliceRecovery: true }),
					...(splicing && { selectSplice: splicePolicy.select }),
					contribution(peer: string, isInitiator: boolean, opener: bigint) {
						if (
							wanted &&
							peer === allowedPeer &&
							isInitiator === (role === 'initiator') &&
							opener === sats.initiator
						)
							return sats[role];
						return undefined;
					},
					async selectContribution(terms: {
						role: Role;
						peerPubkey: string;
						bitcoinContributionSats: bigint;
					}) {
						assert.equal(terms.peerPubkey, allowedPeer);
						assert.equal(terms.role, role);
						assert.equal(terms.bitcoinContributionSats, sats[role]);
						assert(wanted);
						return {
							assets: [{ assetId: wanted, amount: units[role] }],
							maximumFeeSats: 5000n
						};
					}
				}
			});
			const hooks = host.attachment.auxiliaryChannels;
			const dual = hooks.dualFunding;
			assert(dual, 'Asset wallet omitted its opening provider');
			const observed = new Set<string>();
			const trace = new Proxy(dual, {
				get(target, property, receiver) {
					const member: unknown = Reflect.get(target, property, receiver);
					if (typeof property !== 'string' || typeof member !== 'function')
						return member;
					return (...args: unknown[]): unknown => {
						if (!observed.has(property)) {
							observed.add(property);
							console.log(role + ' provider ' + property);
						}
						try {
							if (
								recoveredHost &&
								![
									'verifySpliceFunding',
									'confirmSpliceFunding',
									'retractSpliceFunding',
									'confirmFunding',
									'retractFunding',
									'recoverOutput',
									'recoverHtlc',
									'retireHtlcPayout',
									'outputRecoveryReceipt',
									'restoreOutputReceipt'
								].includes(property)
							)
								throw Error(
									'Recovery wallet received a live channel callback ' + property
								);
							if (property === 'propose') {
								const ctx = args[0] as {
									isInitiator: boolean;
									open: { toSelfDelay: number };
									accept: { toSelfDelay: number };
								};
								payoutDelay = (ctx.isInitiator ? ctx.accept : ctx.open)
									.toSelfDelay;
							}
							const result: unknown = Reflect.apply(member, target, args);
							if (result instanceof Promise)
								return result
									.then((value: unknown) => {
										if (
											breachTrace &&
											generation === walletGeneration &&
											value &&
											(property === 'recoverOutput' ||
												property === 'recoverHtlc')
										) {
											const ctx = args[0] as {
												kind?: string;
												holder?: string;
												delay?: number;
												revocation?: unknown;
												outputIndex: number;
												parent: { getId(): string };
											};
											const claim: NativeProviderClaim = {
												method: property,
												parent: ctx.parent.getId(),
												vout: ctx.outputIndex,
												kind: ctx.kind ?? null,
												holder: ctx.holder ?? null,
												delay: ctx.delay ?? null,
												revocation: ctx.revocation !== undefined,
												claim: (value as { getId(): string }).getId()
											};
											if (
												!providerClaims.some(
													(c) => JSON.stringify(c) === JSON.stringify(claim)
												)
											) {
												providerClaims.push(claim);
												console.log(
													JSON.stringify({ owner: role, providerClaim: claim })
												);
											}
										}
										if (property === 'recoverHtlc' && value) {
											const ctx = args[0] as {
												kind: string;
												holder: string;
												outputIndex: number;
												parent: { getId(): string };
											};
											console.log(
												JSON.stringify({
													owner: role,
													kind: ctx.kind,
													holder: ctx.holder,
													parent: ctx.parent.getId(),
													vout: ctx.outputIndex,
													signedHtlc: (value as { getId(): string }).getId()
												})
											);
										}
										if (
											recoveredHost &&
											generation === walletGeneration &&
											property === 'recoverOutput' &&
											value
										) {
											const parent = (
												args[0] as { parent: { getId(): string } }
											).parent.getId();
											recoveredParents.add(parent);
											signedPayouts.set(
												parent,
												(value as { getId(): string }).getId()
											);
										}
										if (
											recoveredHost &&
											generation === walletGeneration &&
											property === 'restoreOutputReceipt'
										) {
											importedPayouts.add(
												(args[3] as { getId(): string }).getId()
											);
										}
										if (
											generation === walletGeneration &&
											property === 'confirmSpliceFunding'
										) {
											spliceObservations.adopt(
												args[0] as Parameters<
													NativeSpliceObservations['adopt']
												>[0]
											);
											spliceAdoptions.add(
												(args[0] as { fundingTxid: string }).fundingTxid
											);
										}
										return value;
									})
									.catch((error: unknown) => {
										if (generation === walletGeneration)
											providerFailure(property, error, args[0]);
										throw error;
									});
							return result;
						} catch (error) {
							if (generation === walletGeneration)
								providerFailure(property, error, args[0]);
							throw error;
						}
					};
				}
			});
			return {
				...host.attachment,
				auxiliaryChannels: { ...hooks, dualFunding: trace },
				start() {
					host.start(adapter, {
						async fetchProvenance(input) {
							const out = proof.proofOutPoint(input);
							const key =
								Buffer.from(out.hash).reverse().toString('hex') +
								':' +
								out.index;
							const file = await adapter.stores.proofs.getProofFile(
								asset.assetId(input.asset).toString('hex'),
								input.asset.scriptKey.toString('hex'),
								key
							);
							if (!file)
								throw Error('Input history is unavailable to this wallet');
							return proof.decodeFile(file);
						},
						onError: report
					});
				},
				stop() {
					host.close();
				}
			} as unknown as IExtensionAttachment;
		}
	};
	return {
		role,
		port,
		step,
		splicePolicy,
		spliceAdoptions,
		spliceObservations,
		recoveredParents,
		signedPayouts,
		importedPayouts,
		providerClaims,
		async captureFrame(
			stage: Parameters<typeof captureNativeFrame>[2],
			channelId: string
		) {
			frame = await captureNativeFrame(
				dir,
				role,
				stage,
				channelId,
				node,
				hostStore,
				frame
			);
		},
		async stopForRecovery() {
			assert(frame);
			const words = node.getMnemonic();
			++walletGeneration;
			await node.gracefulShutdown();
			recoveredHost = await restoreNativeFrame(dir, role, frame, words);
			recoveryInstalled = false;
			restoreNumber++;
			importedPayouts.clear();
			return () => this.start(words);
		},
		get payoutDelay() {
			return payoutDelay;
		},
		get node() {
			return node;
		},
		get adapter() {
			return adapter;
		},
		allow(peer: string, id: Buffer) {
			allowedPeer = peer;
			wanted = id;
		},
		async start(mnemonic?: string) {
			const options = {
				network: 'regtest' as const,
				finalTaprootWallet: true,
				...(recovery
					? { assetSpliceRecovery: true }
					: splicing
						? { assetSplice: true }
						: { dualFundedAssets: true }),
				dataDir: join(dir, role),
				...(mnemonic && { mnemonic }),
				listenPort: port,
				electrumHost: '127.0.0.1',
				electrumPort: Number(process.env.TAP_ELECTRUM_PORT ?? 60701),
				electrumTls: false,
				autoBootstrap: false,
				autoReconnect: false,
				autoGossipSync: false,
				extensions: [extension]
			};
			node = await engine.create(options);
			if (recovery)
				assert(
					node.lightningNode.getLocalFeatures().hasBit(461),
					'Missing asset recovery negotiation'
				);
			if (splicing)
				assert(
					node.lightningNode.getLocalFeatures().hasBit(459),
					'Splice enrollment must advertise bit 459'
				);
			node.lightningNode.getChannelManager().on('error', (channel, reason) => {
				if (
					splicing &&
					channel &&
					splicePolicy.recordChannelRefusal(channel, reason)
				) {
					console.log(role + ' rejected the foreign splice issuance');
					return;
				}
				if (openingSteps.includes(pending)) rejected('opening', reason);
				else report(reason);
			});
			node.lightningNode.on('node:error', (event) => report(event.message));
			assert(
				node.lightningNode.getLocalFeatures().hasBit(457),
				role + ' did not advertise dual-funded assets'
			);
		},
		async restart() {
			const words = node.getMnemonic();
			++walletGeneration;
			await node.gracefulShutdown();
			await this.start(words);
		},
		/** Stop the original wallet, keeping its data, and return its restart. */
		async pause() {
			const words = node.getMnemonic();
			++walletGeneration;
			await node.gracefulShutdown();
			return () => this.start(words);
		},
		async close() {
			++walletGeneration;
			try {
				await node?.gracefulShutdown();
			} finally {
				durable.close();
			}
		}
	};
}
export type NativeOwner = ReturnType<typeof wallet>;
type Owner = NativeOwner;
/** A claim the wallet's host signed for an observed commitment output. */
export interface NativeProviderClaim {
	method: 'recoverOutput' | 'recoverHtlc';
	parent: string;
	vout: number;
	kind: string | null;
	holder: string | null;
	delay: number | null;
	revocation: boolean;
	claim: string;
}

export async function refresh(owner: Owner) {
	unwrap(await owner.node.getWallet().refreshWallet({}));
}
export async function balance(owner: Owner, id: string) {
	return (
		(await owner.adapter.freighter.listBalances()).find((b) => b.assetId === id)
			?.balance ?? 0n
	);
}
export async function owned(owner: Owner, id: string) {
	return (await owner.adapter.freighter.listAssets()).filter(
		(r) => r.assetId === id && !r.watchOnly && !r.spent && BigInt(r.amount) > 0n
	);
}
export async function spend(
	from: Owner,
	to: Owner,
	genesis: Genesis,
	amount: bigint
) {
	await refresh(from);
	const receive = await to.adapter.freighter.createAddress({
		genesis,
		amount,
		version: 1,
		proofCourierAddr: COURIER_URI
	});
	const parcel = await from.adapter.freighter.send({
		addresses: [receive],
		feeRate: 1
	});
	await mine();
	assert.equal(
		(await from.adapter.freighter.advance(parcel.id)).state,
		tapfreighter.SendState.Complete
	);
	await to.adapter.freighter.receive(receive);
	if (splicing) {
		assert(parcel.signedTx);
		return txid(proof.decodeTx(Buffer.from(parcel.signedTx, 'hex')));
	}
	return undefined;
}

export function txid(tx: proof.MsgTx) {
	return Buffer.from(proof.txid(tx)).reverse().toString('hex');
}
async function verifyPayout(
	owner: Owner,
	id: string,
	fundingTxid: string,
	closeTxid: string,
	delay: number,
	expectedUnits: bigint,
	generationTxids: string[],
	held?: NativeRecoveryHtlc
) {
	let reclaimed = 0n;
	const recovered: { txid: string; vout: number }[] = [];
	for (const record of await owned(owner, id)) {
		const [hash, n] = record.anchorOutPoint.split(':');
		assert(
			await bitcoin('gettxout', [hash, Number(n)]),
			'Expected an unspent asset anchor'
		);
		const bytes = await owner.adapter.freighter.exportProof(
			Buffer.from(id, 'hex'),
			Buffer.from(record.scriptKey, 'hex'),
			record.anchorOutPoint
		);
		const upstream = await tapd<{ valid: boolean }>(
			'/v1/taproot-assets/proofs/verify',
			{ raw_proof_file: bytes.toString('hex') }
		);
		assert.equal(upstream.valid, true);
		const history = proof
			.decodeFile(bytes)
			.proofs.map((p) => proof.decodeProof(p.proofBytes));
		const chain = history.map((p) => txid(p.anchorTx));
		assert.equal(chain[chain.length - 1], hash);
		const funded = chain.indexOf(fundingTxid);
		const closed = chain.indexOf(closeTxid);
		if (closed >= 0) {
			assert(funded >= 0, 'Exit proof must descend from the selected funding');
			assert(closed > funded, 'Exit history precedes channel funding');
			const payout = history[closed],
				swept = history[closed + 1];
			assert(swept, 'Expected a confirmed spend of the commitment output');
			const input = swept.anchorTx.txIn.find(
				(i) =>
					i.prevOut.hash.equals(proof.txid(payout.anchorTx)) &&
					i.prevOut.index === payout.inclusionProof.outputIndex
			);
			assert(input);
			const htlc =
				held && payout.inclusionProof.outputIndex === held.outputIndex
					? held
					: undefined;
			const firstDelay = htlc ? 1 : delay;
			assert.equal(input.sequence, firstDelay);
			assert(
				swept.blockHeight >= payout.blockHeight + firstDelay,
				'Sweep confirmed before its negotiated delay'
			);
			if (htlc) {
				assert.equal(owner.role, htlc.receiver);
				assert.equal(record.amount, String(htlc.units));
				htlc.verifyChild(input, swept.anchorTx.lockTime);
				const final = history[closed + 2];
				assert(final, 'Expected the delayed HTLC child payout');
				const inputIndex = swept.anchorTx.txIn.indexOf(input);
				const childSpend = final.anchorTx.txIn.find(
					(v) =>
						v.prevOut.hash.equals(proof.txid(swept.anchorTx)) &&
						v.prevOut.index === inputIndex
				);
				assert(childSpend && childSpend.sequence === delay);
				assert(final.blockHeight >= swept.blockHeight + delay);
				console.log(
					JSON.stringify({
						owner: owner.role,
						htlc: htlc.succeeds ? 'success' : 'timeout',
						commitment: closeTxid,
						funding: fundingTxid,
						htlcVout: htlc.outputIndex,
						child: txid(swept.anchorTx),
						childVout: inputIndex,
						payout: txid(final.anchorTx),
						delay,
						units: String(htlc.units)
					})
				);
			}
			reclaimed += BigInt(record.amount);
			recovered.push({ txid: hash, vout: Number(n) });
			if (splicing)
				console.log(
					JSON.stringify({
						owner: owner.role,
						funding: fundingTxid,
						commitment: closeTxid,
						commitmentVout: payout.inclusionProof.outputIndex,
						creditedAnchor: record.anchorOutPoint,
						amount: record.amount,
						delay,
						sweepHeight: swept.blockHeight
					})
				);
		} else
			assert(
				generationTxids.includes(hash),
				'Change or withdrawals must be on an authenticated funding transaction'
			);
	}
	assert.equal(
		reclaimed,
		expectedUnits,
		'The recovered units must come from the confirmed exit'
	);
	return recovered;
}

async function scenario(
	closer: Role,
	pendingExit?: PendingExit,
	held?: NativeRecoveryHtlc
) {
	const dir = mkdtempSync(join(tmpdir(), 'dual-funded-assets-'));
	const abort = new AbortController();
	const waitFor = (
		label: string,
		probe: () => boolean | Promise<boolean>,
		timeout?: number
	): Promise<void> => until(label, probe, timeout, undefined, abort.signal);
	const a = wallet(dir, 'initiator', await freePort(), abort);
	const b = wallet(
		dir,
		'acceptor',
		await freePort(),
		abort,
		splicing ? stageNativePeerEngine(dir).node : BeignetNode
	);
	const owners = [a, b];
	const expectedWalletUnits = { ...before };
	try {
		for (const o of owners) {
			o.step('starting original wallet');
			await o.start();
			o.step('funding fee coins');
			// Real wallet fee coins, separate from the two minted asset inputs.
			for (let i = 0; i < 3; i++)
				await bitcoin('sendtoaddress', [await o.node.getNewAddress(), 0.02]);
		}
		await mine(6);
		for (const o of owners) await refresh(o);
		a.step('minting initial issuance');
		await a.adapter.minter.queue({
			name: 'Dual-funded regtest ' + closer,
			type: asset.AssetType.Normal,
			amount: 1000n
		});
		const batch = await a.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		assert.equal(
			(await a.adapter.minter.waitForConfirmation(batch.batchId)).state,
			tapgarden.BatchState.Finalized
		);
		const [coin] = await a.adapter.minter.listAssets();
		const id = coin.assetId,
			idBytes = Buffer.from(id, 'hex');
		const genesis = asset.decodeAsset(Buffer.from(coin.asset, 'hex')).genesis;
		a.step('splitting the issuance');
		await spend(a, b, genesis, 400n);
		const sources: string[] = [];
		for (const o of owners) {
			assert.equal(await balance(o, id), before[o.role]);
			const funds = await owned(o, id);
			assert.equal(funds.length, 1);
			sources.push(funds[0].anchorOutPoint);
			o.allow((o === a ? b : a).node.getInfo().nodeId, idBytes);
			await refresh(o);
		}
		for (const owner of owners) owner.step('negotiating dual funding');
		await a.node.connectPeer(b.node.getInfo().nodeId, '127.0.0.1', b.port);
		const options = {
			fundingSatoshis: sats.initiator,
			dualFundedAssets: true,
			fundingFeeratePerkw: 1000,
			commitmentFeeratePerkw: pendingExit ? 8000 : 1000
		};
		a.node.lightningNode.openChannelV2(b.node.getInfo().nodeId, options);
		for (const owner of owners)
			owner.step('waiting for signed funding in Core');
		let fundingTxid = '';
		await waitFor('Core accepted funding from both owners', async () => {
			fundingTxid =
				a.node.listChannels().find((c) => c.fundingTxid)?.fundingTxid ?? '';
			if (!fundingTxid) return false;
			return (await bitcoin<string[]>('getrawmempool')).includes(fundingTxid);
		});
		const tx = await bitcoin<{ vin: { txid: string; vout: number }[] }>(
			'getrawtransaction',
			[fundingTxid, true]
		);
		for (const source of sources)
			assert(
				tx.vin.some((i) => i.txid + ':' + i.vout === source),
				'Missing original asset anchor ' + source
			);
		for (const o of owners)
			assert(
				!o.node.listChannels().some((c) => String(c.state) === 'CHANNEL_READY')
			);
		await mine(6);
		for (const owner of owners)
			owner.step('waiting for confirmed channel_ready');
		await waitFor('both wallets confirmed and exchanged channel_ready', () =>
			owners.every((o) =>
				o.node
					.listChannels()
					.some(
						(c) =>
							c.fundingTxid === fundingTxid &&
							String(c.state) === 'CHANNEL_READY'
					)
			)
		);
		for (const o of owners) {
			o.step('watching the confirmed channel');
			assert.equal(o.node.getBalance().assetChannelSats, Number(sats[o.role]));
		}
		const [view] = a.node.listChannels();
		const [other] = b.node.listChannels();
		assert.equal(view.channelId, other.channelId);
		assert.equal(view.fundingOutputIndex, other.fundingOutputIndex);
		assert.equal(view.isPrivate, true);
		assert.equal(view.localBalanceSats, Number(sats.initiator));
		assert.equal(other.localBalanceSats, Number(sats.acceptor));
		assert.equal(view.remoteBalanceSats, other.localBalanceSats);
		assert.equal(view.fundingTxid, fundingTxid);
		assert(view.fundingOutputIndex !== undefined);
		let source = {
			hash: Buffer.from(fundingTxid, 'hex').reverse(),
			index: view.fundingOutputIndex
		};
		const out = await bitcoin<{ value: number }>('gettxout', [
			fundingTxid,
			source.index
		]);
		assert.equal(
			Math.round(out.value * 1e8),
			Number(sats.initiator + sats.acceptor)
		);
		for (const o of owners)
			assert.equal(await balance(o, id), before[o.role] - units[o.role]);
		let currentSats = sats,
			currentUnits = units;
		let generations = [fundingTxid];
		if (splicing) {
			spliceNode(a);
			spliceNode(b);
			a.step('minting an unrelated issuance');
			for (const owner of owners) {
				await bitcoin('sendtoaddress', [
					await owner.node.getNewAddress(),
					0.02
				]);
			}
			await mine(2);
			for (const owner of owners) await refresh(owner);
			await a.adapter.minter.queue({
				name: 'Unrelated native splice ' + closer,
				type: asset.AssetType.Normal,
				amount: 37n
			});
			const separate = await a.adapter.minter.finalize({ feeRate: 1 });
			await mine();
			assert.equal(
				(await a.adapter.minter.waitForConfirmation(separate.batchId)).state,
				tapgarden.BatchState.Finalized
			);
			const untouched = (await a.adapter.minter.listAssets()).find(
				(r) => r.assetId !== id && !r.spent && !r.watchOnly
			);
			assert(untouched && BigInt(untouched.amount) === 37n);
			if (recovery)
				for (const owner of owners)
					await owner.captureFrame('before-splices', view.channelId);
			const result = await exerciseAssetSplices(
				[a, b],
				id,
				view.channelId,
				{ txid: fundingTxid, index: source.index },
				sats,
				units,
				before,
				waitFor,
				pendingExit,
				held
			);
			if (recovery) await b.captureFrame('after-signed-splice', view.channelId);
			fundingTxid = result.parent.txid;
			source = {
				hash: Buffer.from(fundingTxid, 'hex').reverse(),
				index: result.parent.index
			};
			currentSats = result.sats;
			currentUnits = result.units;
			for (const role of roles)
				expectedWalletUnits[role] += result.settledUnits[role];
			generations = result.generations;
			if (held) {
				currentSats = {
					...currentSats,
					initiator: currentSats.initiator - held.amountSats
				};
				if (held.succeeds) {
					currentUnits = {
						...currentUnits,
						initiator: currentUnits.initiator - held.units,
						acceptor: currentUnits.acceptor + held.units
					};
					expectedWalletUnits.initiator -= held.units;
					expectedWalletUnits.acceptor += held.units;
				}
			}
			const [unrelatedTxid, unrelatedIndex] =
				untouched.anchorOutPoint.split(':');
			if (closer === 'initiator' && !pendingExit)
				await refuseUnrelatedWithdrawal(
					[a, b],
					view.channelId,
					untouched.assetId,
					result.parent,
					waitFor,
					{ txid: unrelatedTxid, index: Number(unrelatedIndex) }
				);
			const [unrelated] = await owned(a, untouched.assetId);
			assert.equal(unrelated.anchorOutPoint, untouched.anchorOutPoint);
			assert.equal(unrelated.amount, untouched.amount);
			const [hash, n] = unrelated.anchorOutPoint.split(':');
			assert(await bitcoin('gettxout', [hash, Number(n)]));
			const file = await a.adapter.freighter.exportProof(
				Buffer.from(unrelated.assetId, 'hex'),
				Buffer.from(unrelated.scriptKey, 'hex'),
				unrelated.anchorOutPoint
			);
			assert.equal(
				(
					await tapd<{ valid: boolean }>('/v1/taproot-assets/proofs/verify', {
						raw_proof_file: file.toString('hex')
					})
				).valid,
				true
			);
			if (closer === 'initiator' && !pendingExit)
				console.log(
					JSON.stringify({
						refusedIssuance: unrelated.assetId,
						unrelatedOutpoint: unrelated.anchorOutPoint,
						units: unrelated.amount,
						parent: result.parent
					})
				);
		}
		a.node.disconnectPeer(b.node.getInfo().nodeId);
		const publisher = closer === 'initiator' ? a : b;
		if (closer === 'acceptor') {
			publisher.step('restarting original wallet');
			await publisher.restart();
		}
		publisher.step('publishing unilateral commitment');
		await waitFor(
			'the publisher is disconnected',
			() => publisher.node.getInfo().peerCount === 0
		);
		if (splicing && !pendingExit)
			await waitFor('the offline publisher verified its active funding', () =>
				spliceNode(publisher)
					.getChannelManager()
					.isAssetSpliceFundingAvailable(view.channelId, fundingTxid)
			);
		let result = publisher.node.forceCloseChannel(view.channelId);
		if (pendingExit && !result.ok) {
			await waitFor('offline publisher reconciled its pending funding', () => {
				if (
					result.error !==
					'Asset splice close needs one confirmed unspent funding outpoint'
				)
					throw Error(result.error);
				result = publisher.node.forceCloseChannel(view.channelId);
				return result.ok;
			});
		}
		assert(result.ok, result.error);
		assert(
			result.commitmentTxid,
			'Force close must identify its published commitment'
		);
		const closeTxid = result.commitmentTxid;
		await waitFor('Core accepted the unilateral commitment', async () =>
			(await bitcoin<string[]>('getrawmempool')).includes(closeTxid)
		);
		const close = await bitcoin<{ vin: { txid: string; vout: number }[] }>(
			'getrawtransaction',
			[closeTxid, true]
		);
		assert(
			close.vin.some(
				(input) => input.txid === fundingTxid && input.vout === source.index
			)
		);
		const resume = [];
		if (recovery) {
			for (const owner of owners) {
				owner.step('restoring original device and private recovery frame');
				resume.push(await owner.stopForRecovery());
			}
		}
		await mine();
		for (const restart of resume) await restart();
		if (recovery)
			for (const owner of owners)
				assert.equal(owner.node.getInfo().peerCount, 0);
		await waitFor('Core confirmed the unilateral commitment', async () => {
			const spent = await publisher.adapter.chain.spender(source);
			return (
				!!spent && spent.height > 0 && txid(spent.transaction) === closeTxid
			);
		});
		await held?.waitForSuccess(closeTxid, waitFor);
		let closingObservation: string | undefined;
		await waitFor(
			'the delayed payout is reported in the closing balance',
			() => {
				const amount = publisher.node.getBalance().assetChannelClosingSats;
				if (splicing && String(amount) !== closingObservation) {
					closingObservation = String(amount);
					console.log(
						JSON.stringify({
							closer,
							commitment: closeTxid,
							closingSats: amount ?? null,
							expectedClosingSats: String(currentSats[closer])
						})
					);
				}
				return amount === Number(currentSats[closer]);
			}
		);
		assert(publisher.payoutDelay && publisher.payoutDelay > 1);
		assert.equal(
			await balance(publisher, id),
			expectedWalletUnits[closer] - currentUnits[closer],
			'Delayed units were credited before maturity'
		);
		// Each batch waits until Electrum serves its new tip before mining more.
		for (let remaining = publisher.payoutDelay - 1; remaining > 0;) {
			abort.signal.throwIfAborted();
			const count = Math.min(12, remaining);
			await mine(count);
			remaining -= count;
			assert.equal(
				await balance(publisher, id),
				expectedWalletUnits[closer] - currentUnits[closer],
				'Delayed units were credited before maturity'
			);
		}
		if (recovery && !held) {
			publisher.step('restoring again after payout broadcast');
			let payoutTxid: string | undefined;
			let nextHeader = Date.now() + 8000;
			let remainingHeaders = 6;
			await waitFor(
				'Core accepted the delayed asset payout before restore',
				async () => {
					payoutTxid = publisher.signedPayouts.get(closeTxid);
					if (
						payoutTxid &&
						(await bitcoin<string[]>('getrawmempool')).includes(payoutTxid)
					)
						return true;
					// A claim built during a tip change is retried on another header. Leave the payout for the offline owner's block.
					if (remainingHeaders > 0 && Date.now() >= nextHeader) {
						remainingHeaders--;
						nextHeader = Date.now() + 8000;
						try {
							const empty = await advanceEmptyPayoutBlock(
								bitcoin,
								closeTxid,
								payoutTxid
							);
							if (empty)
								console.log(
									JSON.stringify({
										owner: closer,
										commitment: closeTxid,
										emptyPayoutBlock: empty
									})
								);
						} catch (error) {
							abort.abort(error);
							throw error;
						}
					}
					return false;
				}
			);
			assert(payoutTxid);
			const payout = payoutTxid;
			const restart = await publisher.stopForRecovery();
			await mine();
			const mined = await bitcoin<{ confirmations: number }>(
				'getrawtransaction',
				[payout, true]
			);
			assert(mined.confirmations >= 1);
			await restart();
			assert.equal(publisher.node.getInfo().peerCount, 0);
			await waitFor(
				'restored wallet imported the actual on-chain payout without new signing',
				async () =>
					publisher.importedPayouts.has(payout) &&
					(await balance(publisher, id)) === expectedWalletUnits[closer],
				600000
			);
			console.log(
				JSON.stringify({
					owner: closer,
					importedAfterPayout: payout,
					commitment: closeTxid
				})
			);
		}
		for (const owner of owners)
			owner.step('waiting for confirmed asset payout');
		await waitFor(
			'both confirmed payouts reached their original owners',
			async () => {
				await mine(held ? 6 : 1);
				for (const o of owners)
					if ((await balance(o, id)) !== expectedWalletUnits[o.role])
						return false;
				return true;
			},
			600000
		);
		await waitFor('confirmed payouts clear both daemon closing balances', () =>
			owners.every(
				(o) => o.node.getBalance().assetChannelClosingSats === undefined
			)
		);
		const recovered = new Map<Role, { txid: string; vout: number }[]>();
		for (const o of owners) {
			if (recovery) {
				assert.equal(o.node.getInfo().peerCount, 0);
				assert(
					o.recoveredParents.has(closeTxid),
					'Expected the private recovery host to return this confirmed payout'
				);
			}
			o.step('verifying recovered asset history with tapd');
			recovered.set(
				o.role,
				await verifyPayout(
					o,
					id,
					fundingTxid,
					closeTxid,
					o === publisher ? publisher.payoutDelay : 1,
					currentUnits[o.role],
					generations,
					held
				)
			);
		}
		// Each transfer exceeds that owner's original asset change. Both require a recovered output.
		a.step('spending recovered units');
		const spendA = await spend(a, b, genesis, expectedWalletUnits.initiator);
		b.step('spending recovered units');
		const spendB = await spend(b, a, genesis, 1000n);
		if (splicing) {
			for (const [i, o] of owners.entries()) {
				const spendingTxid = [spendA, spendB][i];
				assert(spendingTxid);
				const confirmed = await bitcoin<{
					confirmations: number;
					vin: { txid: string; vout: number }[];
				}>('getrawtransaction', [spendingTxid, true]);
				assert(confirmed.confirmations >= 1);
				for (const prev of recovered.get(o.role)!) {
					assert(
						confirmed.vin.some(
							(v) => v.txid === prev.txid && v.vout === prev.vout
						)
					);
					assert.equal(await bitcoin('gettxout', [prev.txid, prev.vout]), null);
					console.log(
						JSON.stringify({
							owner: o.role,
							spentRecovered: prev,
							spendingTxid
						})
					);
				}
			}
		}
		assert.equal(await balance(a, id), 1000n);
		assert.equal(await balance(b, id), 0n);
		console.log(
			closer +
				' unilateral close passed, funding ' +
				fundingTxid +
				', commitment ' +
				closeTxid
		);
	} finally {
		await Promise.allSettled(owners.map((o) => o.close()));
		rmSync(dir, { force: true, recursive: true });
	}
}

async function main() {
	if (!capable())
		throw Error('Beignet must advertise the dualFunding:v1 extension');
	if (
		splicing &&
		typeof (
			native.node as unknown as {
				LightningNode?: { prototype?: { startAssetSplice?: unknown } };
			}
		).LightningNode?.prototype?.startAssetSplice !== 'function'
	)
		throw Error('Engine does not expose the asset splice SDK entry');
	if (process.argv.includes('--check')) return;
	await configureTapd();
	const htlcCase = process.env.LIGHTNING_REGTEST_ASSET_RECOVERY_HTLCS;
	if (recovery && htlcCase && htlcCase !== '0') {
		assert(
			['1', 'success', 'timeout'].includes(htlcCase),
			'Unknown HTLC recovery case'
		);
		if (htlcCase !== 'timeout')
			await scenario('acceptor', 'parent', new NativeRecoveryHtlc('acceptor'));
		if (htlcCase !== 'success')
			await scenario(
				'initiator',
				'candidate',
				new NativeRecoveryHtlc('initiator')
			);
	} else if (recovery) {
		for (const branch of ['parent', 'candidate'] as const)
			for (const closer of roles) await scenario(closer, branch);
	} else for (const closer of roles) await scenario(closer);
}
if (require.main === module)
	main().catch((error) => {
		console.error(describeError(error));
		process.exitCode = 1;
	});
