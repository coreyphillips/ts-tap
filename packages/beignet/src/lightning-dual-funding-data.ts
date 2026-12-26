import { Transaction } from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	encoding,
	keychain,
	lightning,
	proof,
	tapgarden,
	type tappsbt
} from 'ts-tap';
import type { AssetOpenPair, IAssetOpenContext } from './lightning-engine';
// Both holders use one input and a single new P2TR wallet output. The longer
// delayed leaf plus its revoke and asset siblings bounds either witness.
function payoutVbytes(leafSize: number): number {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(Buffer.alloc(32), 0, 1);
	tx.addOutput(Buffer.alloc(34), 0);
	tx.setWitness(0, [
		Buffer.alloc(64),
		Buffer.alloc(leafSize),
		Buffer.alloc(97)
	]);
	return tx.virtualSize();
}
const delayedPayoutVbytes = payoutVbytes(42);
const revokedPayoutVbytes = payoutVbytes(68);
export function payoutValue(
	inputSats: number,
	feeRate: number,
	revoked = false
): number | null {
	if (
		!Number.isSafeInteger(inputSats) ||
		!Number.isFinite(feeRate) ||
		feeRate <= 0
	)
		throw Error('Invalid payout value or fee rate');
	const value =
		inputSats -
		Math.ceil(feeRate * (revoked ? revokedPayoutVbytes : delayedPayoutVbytes));
	return Number.isSafeInteger(value) && value >= 330 ? value : null;
}
/**
 * The least `inputSats` that `payoutValue` accepts at `feeRate` sat/vB: the
 * 330 sats a payout keeps and its recovery's fee (#2151 T3a). A carrier
 * below it cannot pay its own recovery, so a round over it is refused.
 */
export const payoutFloorSats = (feeRate: number, revoked: boolean): number =>
	330 +
	Math.ceil(feeRate * (revoked ? revokedPayoutVbytes : delayedPayoutVbytes));
export type Side = 'initiator' | 'acceptor';
/** The conversion splice's policy (#2151): later versions add theirs beside it. */
export interface AssetConversionPolicy {
	/**
	 * How far below this node's own fee estimate a conversion's feerate may
	 * be, in sat/kw: an integer from 0 to 100,000, 250 (1 sat/vB) when left
	 * out. Read once, when the host is made.
	 */
	feerateMarginPerKw?: number;
}
export interface DualFundingPolicy {
	assetSpliceRecovery?: boolean;
	/**
	 * Declares routed asset payments on the private splice profile to an
	 * engine whose surfaces list `assetSplicePayments:v1`, and judges each
	 * update round with `checkAssetUpdate`. Needs `assetSpliceRecovery`.
	 * Off when left out.
	 */
	assetSplicePayments?: boolean;
	/**
	 * Declares the conversion surface to an engine whose surfaces list
	 * `assetConversion:v1`, answers `abandonConversion` from the store,
	 * before a start too, and hands the engine all fifteen conversion
	 * members, so a node whose wallet is of generation 6 (regtest only)
	 * converts channels for this host. Needs `assetSpliceRecovery`; payments
	 * over a converted channel need `assetSplicePayments` too. Off when left
	 * out or `false`; any other value but an object is refused. Apps may
	 * turn it on, on regtest: docs/lightning-limits.md says what it does not
	 * cover.
	 */
	assetConversion?: AssetConversionPolicy | false;
	/**
	 * Closes channels of the private splice profile cooperatively, with an
	 * engine that names `assetClose:v1`: each side's units go to its own
	 * taproot output. The service's `closeChannel` then closes these
	 * channels, and the peer can start a close too. Needs
	 * `assetSpliceRecovery`, refused without it, and `assetSplicePayments`,
	 * without which the service neither lists nor closes these channels.
	 * Regtest only, and must stay on until every close is imported. Off when
	 * left out.
	 */
	assetClose?: boolean;
	selectSplice?: import('./lightning-dual-splice').SelectWalletSplice;
	contribution(
		peer: string,
		isInitiator: boolean,
		openerSats: bigint
	): bigint | undefined;
	selectContribution(terms: {
		role: Side;
		peerPubkey: string;
		attemptId: Buffer;
		bitcoinContributionSats: bigint;
	}): Promise<{
		assets: readonly { assetId: Buffer; amount: bigint }[];
		maximumFeeSats: bigint;
		groupKey?: Buffer;
	}>;
}
export interface Proposal {
	version: 1;
	attempt: string;
	owner: Side;
	jointKey: string;
	payoutKey: string;
	group?: string;
	assets: { id: string; units: string }[];
	inputs: {
		prevTx: string;
		vout: number;
		serial: string;
		bip86?: string;
		assets: { proof: string; history: string }[];
	}[];
	outputs: {
		serial: string;
		sats: string;
		role: 'asset-change' | 'bitcoin';
		key?: string;
		script: string;
	}[];
}
export interface LocalPlan {
	walletGeneration?: 4 | 5;
	peer: string;
	owner: Side;
	channelId: string;
	proposal: Proposal;
	psbt: string;
	maxFee: string;
	selected: tapgarden.OwnedAssetRecord[];
	joint: tapgarden.KeyRecord;
	payout: tapgarden.KeyRecord;
	changeScript: tapgarden.KeyRecord;
	changeAnchor: tapgarden.KeyRecord;
}
/**
 * A funding proof bundle: the files of the funding transaction's outputs,
 * base64. Version 1 holds every output's file, as `prove()` gives them.
 * Version 2 is a splice's alone (#245): its funding output's files, one per
 * issuance, in `prove()` order, since a Taproot Assets file carries the
 * whole file of every input, so each other output's file repeats the
 * funding's history.
 */
export interface FundingEvidence {
	version: 1 | 2;
	purpose?: 'splice';
	attempt: string;
	files: string[];
}
export const hex = (value: Buffer): string => value.toString('hex');
export function unhex(value: string, len?: number): Buffer {
	if (
		typeof value !== 'string' ||
		value.length % 2 ||
		!/^[0-9a-f]*$/.test(value) ||
		(len !== undefined && value.length !== len * 2)
	)
		throw Error('Invalid opening hex field');
	return Buffer.from(value, 'hex');
}
export const bytes = (b: Buffer): string => b.toString('base64');
export function unbytes(b: string): Buffer {
	if (typeof b !== 'string') throw Error('Invalid opening bytes');
	const raw = Buffer.from(b, 'base64');
	if (bytes(raw) !== b) throw Error('Noncanonical opening bytes');
	return raw;
}
export function pack(value: unknown): Buffer {
	const raw = Buffer.from(JSON.stringify(value));
	if (raw.length > 4 * 1024 * 1024)
		throw Error('Asset opening object exceeds limit');
	return raw;
}
export function unpack<T>(raw: Buffer): T {
	if (raw.length > 4 * 1024 * 1024)
		throw Error('Asset opening object exceeds limit');
	const item = JSON.parse(raw.toString('utf8')) as T;
	if (!pack(item).equals(raw)) throw Error('Noncanonical asset opening object');
	return item;
}
export const role = (ctx: IAssetOpenContext): Side =>
	ctx.isInitiator ? 'initiator' : 'acceptor';
export const normalized = (key: Buffer): Buffer =>
	Buffer.concat([Buffer.of(2), key.subarray(-32)]);
export const ownedScript = (k: tapgarden.KeyRecord): Buffer =>
	normalized(
		proof.taprootOutputKey(tapgarden.keyFromRecord(k).pubKey, Buffer.alloc(0))
	);
export const point = (op: { hash: Buffer; index: number }): string =>
	Buffer.from(op.hash).reverse().toString('hex') + ':' + op.index;
/** A P2WPKH output script: version 0 and a 20-byte key hash. */
export const isP2wpkh = (script: Buffer): boolean =>
	script.length === 22 && script[0] === 0x00 && script[1] === 0x14;
export const reservation = (attempt: string): string => 'dual-open/' + attempt;
export function stored<T>(
	store: lightning.LightningStore,
	key: string,
	namespace = 'dual-opening/v1/'
): T | undefined {
	const s = store.transaction((tx) => tx.get(namespace + key));
	return s === undefined ? undefined : (JSON.parse(s) as T);
}
export function save(
	store: lightning.LightningStore,
	key: string,
	value: unknown
): void {
	store.transaction((tx) =>
		tx.put('dual-opening/v1/' + key, JSON.stringify(value))
	);
}
export function keep(
	store: lightning.LightningStore,
	key: string,
	value: Buffer,
	namespace = 'dual-opening/v1/'
): void {
	store.transaction((tx) => {
		const k = namespace + key;
		const s = tx.get(k);
		const encoded = JSON.stringify(bytes(value));
		if (s !== undefined && s !== encoded)
			throw Error('Previously approved opening transcript changed');
		tx.put(k, encoded);
	});
}
export function checkedPair(
	ctx: Pick<
		IAssetOpenContext,
		'attempt' | 'channelId' | 'peer' | 'isInitiator'
	>,
	raws: AssetOpenPair<Buffer>,
	local: LocalPlan
): AssetOpenPair<Proposal> {
	const pair = raws.map((raw, i) => {
		const p = unpack<Proposal>(raw);
		if (
			p.version !== 1 ||
			p.attempt !== hex(ctx.attempt) ||
			p.owner !== (i === 0 ? 'initiator' : 'acceptor') ||
			!Array.isArray(p.assets) ||
			!p.assets.length ||
			p.assets.length > 3 ||
			!Array.isArray(p.inputs) ||
			!Array.isArray(p.outputs) ||
			p.inputs.length > 252 ||
			p.outputs.length > 2
		)
			throw Error('Unexpected peer opening proposal');
		const jointKey = unhex(p.jointKey, 32),
			payoutKey = unhex(p.payoutKey, 33);
		if (
			!ecc.isXOnlyPoint(jointKey) ||
			payoutKey[0] !== 2 ||
			!ecc.isPoint(payoutKey)
		)
			throw Error('Invalid participant funding or payout key');
		if (p.group) unhex(p.group, 33);
		if (
			p.assets.some(
				(a) =>
					unhex(a.id, 32).length !== 32 || !/^([1-9][0-9]{0,19})$/.test(a.units)
			) ||
			new Set(p.assets.map((a) => a.id)).size !== p.assets.length
		)
			throw Error('Invalid proposed allocation');
		return p;
	});
	if (
		!pack(local.proposal).equals(raws[ctx.isInitiator ? 0 : 1]) ||
		local.peer !== ctx.peer ||
		local.channelId !== hex(ctx.channelId) ||
		pair[0].group !== pair[1].group ||
		pair[0].jointKey === pair[1].jointKey ||
		pair[0].payoutKey === pair[1].payoutKey
	)
		throw Error('Opening proposals disagree with local terms');
	return [pair[0], pair[1]];
}
export function publicRequest(
	ctx: IAssetOpenContext,
	pair: AssetOpenPair<Proposal>,
	fundingKey: Buffer,
	termsDigest: Buffer
): lightning.DualFundingRequest {
	const balances = new Map<
		string,
		{ assetId: Buffer; initiator: bigint; acceptor: bigint }
	>();
	const inputs: lightning.DualFundingInput[] = [];
	const outputs: lightning.DualFundingOutput[] = [
		{
			role: 'funding',
			serialId: 0n,
			value: ctx.open.fundingSatoshis + ctx.accept.fundingSatoshis,
			internalKey: fundingKey
		}
	];
	for (const p of pair) {
		for (const a of p.assets) {
			const row = balances.get(a.id) ?? {
				assetId: unhex(a.id, 32),
				initiator: 0n,
				acceptor: 0n
			};
			row[p.owner] = BigInt(a.units);
			balances.set(a.id, row);
		}
		for (const i of p.inputs) {
			inputs.push({
				owner: p.owner,
				serialId: BigInt(i.serial),
				prevTx: proof.decodeTx(unbytes(i.prevTx)),
				outputIndex: i.vout,
				sequence: 0xfffffffd,
				bip86InternalKey: i.bip86 ? unhex(i.bip86, 33) : undefined,
				assets: i.assets.map((a) => ({
					ownership: proof.decodeProof(unbytes(a.proof)),
					provenance: proof.decodeFile(unbytes(a.history))
				}))
			});
		}
		for (const o of p.outputs) {
			const common = {
				owner: p.owner,
				value: BigInt(o.sats),
				serialId: BigInt(o.serial)
			};
			if (o.role === 'asset-change')
				outputs.push({
					...common,
					role: 'asset-change',
					internalKey: unhex(o.key!, 33),
					scriptKey: unhex(o.script, 33)
				});
			else if (o.role === 'bitcoin')
				outputs.push({
					...common,
					role: 'bitcoin',
					script: unhex(o.script),
					bip86InternalKey: o.key ? unhex(o.key, 33) : undefined
				});
			else throw Error('Unsupported proposed output');
		}
	}
	return {
		chainParamsHrp: 'taprt',
		version: 2,
		lockTime: ctx.open.locktime,
		attemptId: ctx.attempt,
		termsDigest,
		stxo: true,
		spender: true,
		groupKey: pair[0].group ? unhex(pair[0].group, 33) : undefined,
		initiatorKey: unhex(pair[0].jointKey, 32),
		acceptorKey: unhex(pair[1].jointKey, 32),
		inputs,
		outputs,
		balances: [...balances.values()]
	};
}
export function encodeFundingEvidence(
	id: string,
	files: proof.File[],
	purpose?: 'splice'
): Buffer {
	return pack({
		version: 1,
		...(purpose ? { purpose } : {}),
		attempt: id,
		files: files.map((f) => bytes(proof.encodeFile(f)))
	} satisfies FundingEvidence);
}
/** A splice's version 2 bundle (#245): its funding output's files alone, in `prove()` order. */
export const encodeSpliceFundingEvidence = (
	id: string,
	files: proof.File[]
): Buffer =>
	pack({
		version: 2,
		purpose: 'splice',
		attempt: id,
		files: files.map((f) => bytes(proof.encodeFile(f)))
	} satisfies FundingEvidence);
/**
 * A bundle's attempt, version and files, and each file's bytes as the
 * bundle holds them. Version 2 is read only as a splice's, with one to
 * three files (one per issuance); version 1 as always, up to 15 files for a
 * splice and 9 otherwise.
 */
export function fundingFiles(raw: Buffer): {
	id: string;
	version: 1 | 2;
	files: proof.File[];
	fileBytes: Buffer[];
} {
	const o = unpack<FundingEvidence>(raw);
	unhex(o.attempt, 32);
	if (
		(o.version !== 1 && !(o.version === 2 && o.purpose === 'splice')) ||
		!Array.isArray(o.files) ||
		!o.files.length ||
		(o.purpose !== undefined && o.purpose !== 'splice') ||
		o.files.length > (o.version === 2 ? 3 : o.purpose === 'splice' ? 15 : 9)
	)
		throw Error('Invalid funding proof bundle');
	// One file at a time, as before, so a bundle bad in two files refuses
	// with the first file's error.
	const files: proof.File[] = [],
		fileBytes: Buffer[] = [];
	for (const f of o.files) {
		const b = unbytes(f);
		fileBytes.push(b);
		files.push(proof.decodeFile(b));
	}
	return { id: o.attempt, version: o.version, files, fileBytes };
}
export const descriptorHash = (o: lightning.DualFundingOutput): Buffer => {
	if (o.role === 'withdrawal')
		throw Error('An opening cannot contain a splice withdrawal');
	return encoding.taggedHash(
		'TaprootAssets/DualFunding/Output/v1',
		o.role === 'funding'
			? Buffer.concat([Buffer.of(0), o.internalKey])
			: o.role === 'asset-change'
				? Buffer.concat([Buffer.of(1), o.internalKey, o.scriptKey])
				: Buffer.concat([
						Buffer.of(2),
						o.script,
						o.bip86InternalKey ?? Buffer.alloc(0)
					])
	);
};
export const derivation = (
	record: tapgarden.OwnedAssetRecord
): tappsbt.TweakedScriptKey => ({
	rawKey: keychain.toPsbtKeyDescriptor(
		tapgarden.keyFromRecord(record.scriptKeyDescriptor!)
	),
	tweak: unhex(record.scriptKeyTweak ?? '')
});
