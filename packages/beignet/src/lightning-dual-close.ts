import * as ecc from '@bitcoinerlab/secp256k1';
import { lightning, proof, tapchannel, TapError, tapgarden } from 'ts-tap';
import { SEED_MISMATCH, spliceEra } from './lightning-asset-era';
import type { AssetCloseRefusal } from './lightning-channel';
import {
	importClose,
	keptClose,
	type ConfirmedClose
} from './lightning-close-import';
import {
	checkCloseFacts,
	closeLayout,
	closePair,
	closeParent,
	closeProposal,
	isTaproot,
	type CloseLayout,
	type CloseParent
} from './lightning-close-layout';
import {
	abandonCloseAttempt,
	CLOSE_IMPORTED,
	closeBytes,
	closeFinal,
	closeKeysKey,
	closePartKey,
	keepClosePart,
	readCloseAttempt,
	readCloseKeys,
	requireCloseStart,
	requireLiveClose,
	requireNoImport,
	retainCloseAttempt,
	startCloseAttempt,
	TOO_MANY_CLOSES,
	type CloseAt,
	type CloseAttempt,
	type CloseFinal,
	type CloseKeys,
	type ClosePart
} from './lightning-close-store';
import { restoredStore } from './lightning-dual-backup';
import type { ConversionVerification } from './lightning-dual-conversion';
import {
	bytes,
	hex,
	normalized,
	pack,
	point,
	unbytes,
	unhex,
	unpack,
	type Side
} from './lightning-dual-funding-data';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import {
	checkCurrent,
	spliceContext,
	type WalletSpliceContext
} from './lightning-dual-splice-proposal';
import type {
	AssetOpenPair,
	IAssetCloseBitcoin,
	IAssetCloseContext,
	IAssetCloseDescription,
	IAssetCloseFinal,
	IAssetClosePlan,
	IAssetCloseReceipt
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import type { AssetLightningWallet } from './lightning-service';

/** One call's own copy of the engine's context. */
interface CloseCall {
	/** As the shared splice checks read it: the same state, with the wallet's generation. */
	ctx: WalletSpliceContext;
	at: CloseAt;
	owner: Side;
	/** The attempt's row as this context gives it. */
	row: CloseAttempt;
}
/** One start of the service: another start is another object, of the same wallet too. */
interface Attached {
	wallet: AssetLightningWallet;
	verification: ConversionVerification;
}
interface PreparedClose extends CloseLayout {
	keys: CloseKeys;
	parent: CloseParent;
	consentKeys: AssetOpenPair<Buffer>;
	/** The internal key of this side's own taproot output, when it has one. */
	plainKey?: Buffer;
}

const refuseRestored = (): never =>
	refuse(
		BeignetLightningErrorCode.Recovery,
		'A restored payout wallet cannot close a channel cooperatively'
	);

const isId = (value: unknown, length = 32): boolean =>
	typeof value === 'string' &&
	value.length === length * 2 &&
	/^[0-9a-f]+$/.test(value);

function closeCall(source: IAssetCloseContext): CloseCall {
	if (typeof source?.isInitiator !== 'boolean' || source.walletGeneration !== 5)
		throw Error('Invalid asset close context');
	const ctx = spliceContext({
		channelId: source.channelId,
		peer: source.peer,
		attempt: source.attempt,
		oldOutpoint: source.oldOutpoint,
		stateNumber: source.stateNumber,
		...(source.priorDigest && { priorDigest: source.priorDigest }),
		isInitiator: source.isInitiator,
		walletGeneration: 5,
		// The engine's close states name no generation: only 5 can close.
		currentParent: () => {
			const now = source.currentParent();
			return now && { ...now, walletGeneration: 5 };
		}
	});
	return {
		ctx,
		at: {
			channelId: ctx.channelId,
			attempt: hex(ctx.attempt),
			peer: ctx.peer
		},
		owner: source.isInitiator ? 'initiator' : 'acceptor',
		row: {
			version: 1,
			peer: ctx.peer,
			isInitiator: source.isInitiator,
			outpoint: point(ctx.oldOutpoint),
			stateNumber: String(ctx.stateNumber),
			...(ctx.priorDigest && { priorDigest: hex(ctx.priorDigest) })
		}
	};
}
/** The receipt's or the abandon's attempt: these members answer from the store alone. */
function closeAt(
	source: Pick<IAssetCloseReceipt, 'channelId' | 'peer' | 'attempt'>
): CloseAt {
	if (
		!isId(source?.channelId) ||
		!isId(source.peer, 33) ||
		!Buffer.isBuffer(source.attempt) ||
		source.attempt.length !== 32
	)
		throw Error('Invalid asset close context');
	return {
		channelId: source.channelId,
		attempt: hex(source.attempt),
		peer: source.peer
	};
}
/** The device's state is still the call's, and its role the channel's own. */
function checkClose(store: lightning.LightningStore, call: CloseCall): void {
	if (checkCurrent(store, call.ctx) !== call.owner)
		throw Error("Asset close role differs from the channel's");
}
function sameAttempt(kept: CloseAttempt, call: CloseCall): void {
	const { retained: _retained, ...started } = kept;
	if (JSON.stringify(started) !== JSON.stringify(call.row))
		throw Error('Asset close attempt changed its parent, peer or role');
}

const buffer = (b: Buffer): Buffer => Buffer.from(b);
const copyBitcoin = (b: IAssetCloseBitcoin): IAssetCloseBitcoin => ({
	fundingKeys: [buffer(b.fundingKeys[0]), buffer(b.fundingKeys[1])],
	fundingRoot: buffer(b.fundingRoot),
	fundingSats: b.fundingSats,
	balances: [b.balances[0], b.balances[1]],
	scripts: [buffer(b.scripts[0]), buffer(b.scripts[1])],
	feeratePerKw: b.feeratePerKw
});

/**
 * The BIP 86 key of this wallet's own taproot `script`. The proofs need it
 * to show that output holds no asset, so a script without one is refused
 * before anything is signed. No transaction exists yet: the wallet is asked
 * about one made of this script alone.
 */
export function ownTaprootKey(
	wallet: AssetLightningWallet,
	script: Buffer,
	value: bigint
): Buffer {
	const key = wallet.anchor?.noAssetAllocations?.({
		version: 2,
		txIn: [],
		txOut: [{ value, pkScript: buffer(script) }],
		lockTime: 0
	})[0]?.internalKey;
	if (
		!key ||
		!normalized(proof.taprootOutputKey(key, Buffer.alloc(0)))
			.subarray(1)
			.equals(script.subarray(2))
	)
		throw Error('This close pays a taproot address this wallet has no key for');
	return buffer(key);
}

/** A close this wallet refuses before the engine is asked, in the form of the overlay provider's refusals. */
export const closeRefusal = (
	channelId: string,
	reason: AssetCloseRefusal,
	permanent: boolean,
	text: string,
	cause?: unknown
): TapError =>
	new TapError(BeignetLightningErrorCode.Close, text, {
		...(cause !== undefined && { cause }),
		details: { reason, permanent, channelId }
	});

/** A side's asset signatures, and the internal key of its own taproot output. */
interface CloseAuthorization {
	version: 1;
	signatures: string[];
	plainKey?: string;
}
const encodeAuthorization = (signatures: string[], plainKey?: string): Buffer =>
	pack({
		version: 1,
		signatures,
		...(plainKey !== undefined && { plainKey })
	} satisfies CloseAuthorization);
function readAuthorization(raw: Buffer): {
	signatures: Buffer[];
	plainKey?: Buffer;
} {
	try {
		const a = unpack<CloseAuthorization>(raw);
		if (encodeAuthorization(a.signatures, a.plainKey).equals(raw)) {
			const plainKey =
				a.plainKey === undefined ? undefined : unhex(a.plainKey, 33);
			if (!plainKey || ecc.isPoint(plainKey))
				return {
					signatures: a.signatures.map((s) => unhex(s, 64)),
					...(plainKey && { plainKey })
				};
		}
	} catch {
		// Refused below.
	}
	throw Error('Invalid asset close authorization');
}

/**
 * The cooperative close of an asset channel of the private splice profile,
 * this host's half (#202 TC2): it agrees a close with the peer's host, signs
 * this side's shares of the joint asset funding, and keeps the proofs of
 * this side's outputs before the engine signs. `retainClose` and
 * `abandonClose` answer from the store alone, before a start too. Once the
 * close is deep enough `confirmClose` brings this side's units home (TC3).
 */
export class DualCloseHost {
	private attached: Attached | undefined;
	/** The import under way of each channel. */
	private readonly imports = new Map<
		string,
		{ attached: Attached; close: string; done: Promise<void> }
	>();
	private onImported: ((channelId: string) => void) | undefined;

	constructor(private readonly store: lightning.LightningStore) {}

	attach(
		wallet: AssetLightningWallet,
		verification: ConversionVerification
	): void {
		this.attached = { wallet, verification };
	}
	detach(): void {
		this.attached = undefined;
	}
	/** Who is told of each import, once its row is written. Told nothing it can change. */
	imported(told: (channelId: string) => void): void {
		this.onImported = told;
	}

	/**
	 * Refuses a close this host would always turn down, from the store alone:
	 * the service asks before the engine does, which would otherwise tell the
	 * peer and leave the channel closing with no close to agree.
	 */
	canClose(channelId: string): void {
		this.store.transaction((tx) => {
			// Every read in this one transaction, the shared ones too.
			const store = {
				transaction: <T>(run: (at: typeof tx) => T): T => run(tx)
			};
			if (restoredStore(store)) refuseRestored();
			try {
				spliceEra(store, channelId);
				requireNoImport(tx, channelId);
				requireCloseStart(tx, channelId);
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				// The rest can pass: the engine reconciles a hold, and a row that
				// did not read may read the next time.
				const lasting = [SEED_MISMATCH, CLOSE_IMPORTED, TOO_MANY_CLOSES];
				throw closeRefusal(
					channelId,
					'state',
					lasting.includes(text),
					text,
					error
				);
			}
		});
	}

	/** This side's keys for its asset output. A repeat of an attempt gives the same bytes. */
	async proposeClose(source: IAssetCloseContext): Promise<Buffer> {
		const { store } = this;
		const { wallet } = this.ready();
		const call = closeCall(source);
		checkClose(store, call);
		return wallet.lock('wallet', async () => {
			const keys =
				store.transaction((tx) => readCloseKeys(tx, call.at.channelId)) ??
				(await this.makeKeys(wallet, call.at));
			// No await from here to the write: a session that ended while the
			// keys were made must neither revive its attempt nor sweep the
			// live one.
			checkClose(store, call);
			store.transaction((tx) => {
				requireNoImport(tx, call.at.channelId);
				const kept = readCloseAttempt(tx, call.at.channelId, call.at.attempt);
				if (!kept) return startCloseAttempt(tx, call.at, call.row);
				sameAttempt(kept, call);
				if (kept.retained) throw Error('This asset close is already retained');
			});
			return closeProposal(call.at, call.owner, keys);
		});
	}

	/** The whole payout, from both proposals. Writes nothing. */
	async describeClose(
		source: IAssetCloseContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetCloseBitcoin
	): Promise<IAssetCloseDescription> {
		const { wallet } = this.ready();
		const { description } = await this.layout(
			wallet,
			closeCall(source),
			proposals,
			bitcoin
		);
		return description;
	}

	/** The same layout built again from these arguments, as the core's plan. */
	async prepareClose(
		source: IAssetCloseContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetCloseBitcoin,
		layoutDigest: Buffer
	): Promise<IAssetClosePlan> {
		const { store } = this;
		const { wallet, verification } = this.ready();
		const call = closeCall(source);
		const termsDigest = buffer(layoutDigest);
		const prepared = await this.layout(wallet, call, proposals, bitcoin);
		const { parent } = prepared;
		const { groupProofResolver } = verification;
		const plan = await lightning.prepareChannelClose(
			{
				attemptId: call.ctx.attempt,
				termsDigest,
				initiatorKey: prepared.consentKeys[0],
				acceptorKey: prepared.consentKeys[1],
				...(parent.groupKey && { groupKey: parent.groupKey }),
				parent: {
					outpoint: parent.outpoint,
					root: parent.root,
					initiatorKey: parent.initiatorKey,
					acceptorKey: parent.acceptorKey,
					histories: parent.histories,
					units: parent.units
				},
				outputs: prepared.outputs
			},
			{
				context: wallet.freighter.verifierContext(),
				fetchProvenance: verification.fetchProvenance,
				resolveGroupProof: groupProofResolver
					? async (key): Promise<proof.File> =>
							proof.decodeFile(await groupProofResolver(hex(key)))
					: undefined,
				isAnchorUnspent: wallet.chain.isAnchorUnspent.bind(wallet.chain)
			}
		);
		this.live(call);
		return closePlan({ wallet, store, call, prepared, plan, termsDigest });
	}

	/**
	 * Marks the finalized close retained, on disk before it resolves: from
	 * then on the peer may broadcast it at any time. The same receipt again
	 * writes nothing.
	 */
	async retainClose(receipt: IAssetCloseReceipt): Promise<void> {
		const at = closeAt(receipt);
		const { finalDigest, txid } = receipt;
		if (!isId(finalDigest) || !isId(txid))
			throw Error('Invalid asset close receipt');
		this.store.transaction((tx) =>
			retainCloseAttempt(tx, at, { finalDigest, txid })
		);
	}

	/**
	 * The close is on chain, 6 deep: this side's units come into the wallet
	 * as its own. A close already imported resolves from the store alone,
	 * before a start too. A throw is asked again at the next block, so one
	 * run a channel is enough: the same receipt again joins it, and one a
	 * stopped wallet left waiting for the chain holds up nobody.
	 */
	async confirmClose(
		receipt: IAssetCloseReceipt & { transaction: Buffer }
	): Promise<void> {
		const { store } = this;
		const at = closeAt(receipt);
		const { finalDigest, txid } = receipt;
		if (
			!isId(finalDigest) ||
			!isId(txid) ||
			!Buffer.isBuffer(receipt.transaction)
		)
			throw Error('Invalid asset close receipt');
		const transaction = buffer(receipt.transaction);
		const close: ConfirmedClose = { at, finalDigest, txid, transaction };
		const name = [at.attempt, at.peer, finalDigest, txid, hex(transaction)];
		for (;;) {
			const kept = keptClose(store, close);
			if (!kept) return;
			const attached = this.started();
			const running = this.imports.get(at.channelId);
			if (running?.attached === attached) {
				if (running.close === name.join()) return running.done;
				await running.done.catch(() => undefined);
				continue;
			}
			const run = {
				attached,
				close: name.join(),
				done: importClose({
					wallet: attached.wallet,
					store,
					close,
					kept,
					attached: () => this.attached === attached
				})
					.then((wrote) => {
						if (wrote) this.tellImported(at.channelId);
					})
					.finally(() => {
						if (this.imports.get(at.channelId) === run)
							this.imports.delete(at.channelId);
					})
			};
			this.imports.set(at.channelId, run);
			return run.done;
		}
	}
	private tellImported(channelId: string): void {
		try {
			this.onImported?.(channelId);
		} catch {
			// The import stands whatever its listener does.
		}
	}

	/** Drops an attempt that ended, before the first await. A retained one stays whole. */
	async abandonClose(
		ctx: Pick<IAssetCloseReceipt, 'channelId' | 'peer' | 'attempt'>,
		_reason: string
	): Promise<void> {
		const at = closeAt(ctx);
		this.store.transaction((tx) => abandonCloseAttempt(tx, at));
	}

	/** The started wallet, on regtest. */
	private started(): Attached {
		const { attached } = this;
		if (!attached)
			return refuse(
				BeignetLightningErrorCode.NotReady,
				'asset channels have not started on this wallet'
			);
		if (attached.wallet.network !== 'regtest')
			throw Error('An asset channel closes cooperatively on regtest only');
		return attached;
	}
	/** The started wallet, of a store that is no restored one. */
	private ready(): Attached {
		const attached = this.started();
		if (restoredStore(this.store)) refuseRestored();
		return attached;
	}

	/** Kept as soon as they are made, so attempts that end meanwhile cost no more keys. */
	private async makeKeys(
		wallet: AssetLightningWallet,
		at: CloseAt
	): Promise<CloseKeys> {
		const next = async (): Promise<tapgarden.KeyRecord> =>
			tapgarden.keyRecord(await wallet.keys.deriveNextKey(212));
		const keys: CloseKeys = {
			version: 1,
			peer: at.peer,
			consent: await next(),
			anchor: await next(),
			script: await next()
		};
		this.store.transaction((tx) =>
			tx.put(closeKeysKey(at.channelId), JSON.stringify(keys))
		);
		return keys;
	}

	/** The device's state is still the call's, and the attempt is live. */
	private live(call: CloseCall): void {
		checkClose(this.store, call);
		this.store.transaction((tx) =>
			sameAttempt(requireLiveClose(tx, call.at), call)
		);
	}

	/** Every check of a close and its layout: nothing here writes or signs. */
	private async layout(
		wallet: AssetLightningWallet,
		call: CloseCall,
		proposals: AssetOpenPair<Buffer>,
		facts: IAssetCloseBitcoin
	): Promise<PreparedClose> {
		this.live(call);
		const bitcoin = copyBitcoin(facts);
		const keys = this.store.transaction((tx) =>
			readCloseKeys(tx, call.at.channelId)
		);
		if (!keys) throw Error('Missing asset close keys');
		const pair = closePair(proposals, call.at, call.owner, keys);
		const parent = closeParent(
			await loadWalletSpliceParent(wallet, this.store, call.ctx),
			call.owner
		);
		checkCloseFacts(parent, bitcoin);
		const layout = closeLayout(parent, pair, bitcoin);
		const own = layout.outputs.find(
			(o) => o.role === 'bitcoin' && o.owner === call.owner
		);
		const plainKey =
			own?.role === 'bitcoin' && isTaproot(own.script)
				? ownTaprootKey(wallet, own.script, own.value)
				: undefined;
		this.live(call);
		return {
			...layout,
			keys,
			parent,
			consentKeys: [
				unhex(pair[0].consentKey, 32),
				unhex(pair[1].consentKey, 32)
			],
			...(plainKey && { plainKey })
		};
	}
}

/**
 * The plan's three calls. Each runs once, inside the wallet lock: a stored
 * part answers byte for byte, and the device's state and the attempt are
 * checked before the call's work and again before its write.
 */
function closePlan(input: {
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	call: CloseCall;
	prepared: PreparedClose;
	plan: lightning.DualFundingPlan;
	termsDigest: Buffer;
}): IAssetClosePlan {
	const { wallet, store, call, prepared, plan, termsDigest } = input;
	const { parent } = prepared;
	const { at, owner } = call;
	const once = (
		part: ClosePart,
		action: () => Promise<string>
	): Promise<string> =>
		wallet.lock('wallet', async () => {
			checkClose(store, call);
			const kept = store.transaction((tx) => {
				sameAttempt(requireLiveClose(tx, at), call);
				return tx.get(closePartKey(at.attempt, part));
			});
			if (kept !== undefined) return kept;
			const raw = await action();
			checkClose(store, call);
			return store.transaction((tx) => keepClosePart(tx, at, part, raw));
		});
	const acks = (
		consents: AssetOpenPair<Buffer>
	): lightning.DualFundingConsent => ({
		initiator: buffer(consents[0]),
		acceptor: buffer(consents[1])
	});
	const joint = tapchannel.jointFundingScript(
		parent.initiatorKey,
		parent.acceptorKey
	).scriptKey;
	/** This side's share of a spend, of this parent's joint asset and no other. */
	const sign = async (spend: lightning.DualFundingSpend): Promise<string> => {
		if (
			point(spend.outpoint) !== point(parent.outpoint) ||
			!joint.equals(spend.scriptKey) ||
			!parent.units.some((u) => u.assetId.equals(spend.assetId))
		)
			throw Error('Unexpected asset close signing input');
		return hex(
			await wallet.keys.signVirtualTx({
				key: tapgarden.keyFromRecord(parent.localJointKey),
				sigHash: spend.sigHash
			})
		);
	};
	const finalOf = (raw: string): IAssetCloseFinal => {
		const final = closeFinal(raw)!;
		return {
			layoutDigest: unhex(final.layoutDigest, 32),
			transaction: unbytes(final.transaction),
			proofDigest: unhex(final.proofDigest, 32)
		};
	};
	return {
		digest: buffer(plan.layoutDigest),
		consent: async () =>
			closeBytes(
				await once('consent', async () =>
					bytes(
						await wallet.keys.signVirtualTx({
							key: tapgarden.keyFromRecord(prepared.keys.consent),
							sigHash: plan.layoutDigest
						})
					)
				)
			),
		authorize: async (consents): Promise<Buffer> => {
			const ack = acks(consents);
			return closeBytes(
				await once('auth', async () => {
					const spends = lightning
						.authorizeDualFunding(plan, ack)
						.filter((s) => s.owner === owner);
					if (
						!(await wallet.chain.isAnchorUnspent(
							parent.outpoint,
							parent.output.pkScript
						))
					)
						throw Error('The channel funding this close spends was spent');
					const signatures: string[] = [];
					for (const spend of spends) signatures.push(await sign(spend));
					return bytes(
						encodeAuthorization(
							signatures,
							prepared.plainKey && hex(prepared.plainKey)
						)
					);
				})
			);
		},
		finalize: async (consents, authorizations): Promise<IAssetCloseFinal> => {
			const ack = acks(consents);
			const raws = [buffer(authorizations[0]), buffer(authorizations[1])];
			return finalOf(
				await once('final', async () => {
					const [initiator, acceptor] = raws.map(readAuthorization);
					const lists = {
						initiator: [...initiator.signatures],
						acceptor: [...acceptor.signatures]
					};
					const witnesses = lightning
						.authorizeDualFunding(plan, ack)
						.map((spend) => ({
							...spend,
							signature: lists[spend.owner].shift() ?? Buffer.alloc(0)
						}));
					if (
						witnesses.some((w) => w.signature.length !== 64) ||
						lists.initiator.length ||
						lists.acceptor.length
					)
						throw Error('Invalid asset close authorization');
					const done = lightning.completeChannelClose(plan, ack, witnesses, {
						...(initiator.plainKey && { initiator: initiator.plainKey }),
						...(acceptor.plainKey && { acceptor: acceptor.plainKey })
					});
					const { transaction } = done;
					// The other side's proofs are its own to keep.
					const receipts = done
						.prove()
						.filter((r) => prepared.outputs[r.outputIndex]?.owner === owner)
						.map((r) => ({
							outputIndex: r.outputIndex,
							assetId: hex(r.assetId),
							file: bytes(proof.encodeFile(r.provenance))
						}));
					return JSON.stringify({
						version: 1,
						transaction: bytes(proof.encodeTx(transaction, false)),
						txid: hex(buffer(proof.txid(transaction)).reverse()),
						proofDigest: hex(done.proofDigest),
						layoutDigest: hex(termsDigest),
						receipts
					} satisfies CloseFinal);
				})
			);
		}
	};
}
