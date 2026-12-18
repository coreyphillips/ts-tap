import * as ecc from '@bitcoinerlab/secp256k1';
import { payments, Psbt, script, Transaction } from 'bitcoinjs-lib';
import { lightning, proof, tapgarden } from 'ts-tap';
import {
	bytes,
	hex,
	point,
	pack,
	unbytes,
	unhex,
	unpack
} from './lightning-dual-funding-data';
import {
	loadWalletSpliceExits,
	checkWalletSpliceExitBinding
} from './lightning-dual-splice-exits';
import { checkLiveSpliceExits } from './lightning-dual-splice-live-exits';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import {
	checkCurrent,
	localSplice,
	spliceContext,
	type SpliceProposal,
	type WalletSpliceContext
} from './lightning-dual-splice-proposal';
import {
	readSpliceRecord,
	retainSplice,
	spliceEvidence,
	spliceKey
} from './lightning-dual-splice-store';
import type { AssetLightningWallet } from './lightning-service';

export interface SplicePrevouts {
	scripts: readonly Buffer[];
	values: readonly bigint[];
}
/**
 * Throws unless `stack` spends input `index` of `tx`: a 64-byte key-path
 * Schnorr signature for a P2TR prevout, or a P2WPKH signature with its key
 * at `SIGHASH_ALL`. `lowS` (#2151 T4a1, the conversion's funding) also
 * refuses a high-S P2WPKH signature, as the engine's own funding witness
 * check does; the splice passes none.
 */
export function verifyWitness(
	tx: Transaction,
	scripts: Buffer[],
	values: number[],
	index: number,
	stack: Buffer[],
	options: { lowS?: boolean } = {}
): void {
	const prev = scripts[index];
	if (prev.length === 34 && prev[0] === 0x51 && prev[1] === 32) {
		if (
			stack.length === 1 &&
			stack[0].length === 64 &&
			ecc.verifySchnorr(
				tx.hashForWitnessV1(index, scripts, values, 0),
				prev.subarray(2),
				stack[0]
			)
		)
			return;
	} else if (
		prev.length === 22 &&
		prev[0] === 0 &&
		prev[1] === 20 &&
		stack.length === 2 &&
		stack[1].length === 33
	) {
		const key = stack[1],
			p2pkh = payments.p2pkh({ pubkey: key }).output!;
		const sig = script.signature.decode(stack[0]);
		if (
			sig.hashType === Transaction.SIGHASH_ALL &&
			payments.p2wpkh({ pubkey: key }).output!.equals(prev) &&
			ecc.verify(
				tx.hashForWitnessV0(index, p2pkh, values[index], sig.hashType),
				key,
				sig.signature,
				options.lowS
			)
		)
			return;
	}
	throw Error('Wallet produced an invalid owned Bitcoin splice witness');
}
export async function signWalletSpliceFunding(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceContext,
	finalDigest: Buffer,
	candidate: Transaction,
	indices: readonly number[],
	prevouts: SplicePrevouts
): Promise<Buffer[][]> {
	const ctx = spliceContext(source),
		digest = hex(finalDigest),
		tx = Transaction.fromBuffer(candidate.toBuffer());
	const scripts = prevouts.scripts.map((s) => Buffer.from(s)),
		values = [...prevouts.values],
		wanted = [...indices];
	const receipt = loadWalletSpliceExits(store, ctx.channelId, digest);
	const prefix = spliceKey(ctx.attempt),
		local = localSplice(store, ctx);
	if (
		!local ||
		tx.toHex() !== receipt.candidate.funding.fundingTxHex ||
		tx.hasWitnesses() ||
		receipt.stateNumber !== String(ctx.stateNumber) ||
		receipt.priorDigest !== (ctx.priorDigest && hex(ctx.priorDigest)) ||
		receipt.parent.fundingTxid + ':' + receipt.parent.outputIndex !==
			point(ctx.oldOutpoint) ||
		spliceEvidence(store, 'exits/' + ctx.channelId + '/' + digest) !==
			bytes(ctx.attempt) ||
		tx.ins.length !== scripts.length ||
		tx.ins.length !== values.length
	)
		throw Error(
			'Bitcoin splice signing differs from the retained four-exit candidate'
		);
	const pair = readSpliceRecord<{ pair: SpliceProposal[] }>(
		store,
		prefix + 'binding'
	).pair;
	if (
		pair.length !== 2 ||
		!pack(pair[local.proposal.owner === 'initiator' ? 0 : 1]).equals(
			pack(local.proposal)
		)
	)
		throw Error('Unrecognized local splice funding inputs');
	const inputs = new Map(
		pair.flatMap((p) =>
			p.inputs.map((i) => {
				const prev = proof.decodeTx(unbytes(i.prevTx));
				return [
					point({ hash: proof.txid(prev), index: i.vout }),
					{ i, prev, owner: p.owner }
				] as const;
			})
		)
	);
	const indicesOwned: number[] = [],
		plain: number[] = [],
		assetInputs: number[] = [];
	const psbt = new Psbt();
	psbt.setVersion(tx.version);
	psbt.setLocktime(tx.locktime);
	const base = local.bitcoinPsbt
		? Psbt.fromBase64(local.bitcoinPsbt)
		: undefined;
	for (const k of base?.data.globalMap.unknownKeyVals ?? [])
		psbt.addUnknownKeyValToGlobal(k);
	const walletInputs = new Map(
		base?.txInputs.map((v, i) => [point(v), i]) ?? []
	);
	for (const [n, vin] of tx.ins.entries()) {
		const location = point(vin),
			input = inputs.get(location);
		const shared = location === point(ctx.oldOutpoint);
		if (shared === !!input)
			throw Error('Splice contains an unexpected wallet or shared input');
		const prev = shared
			? Transaction.fromHex(receipt.parent.funding.fundingTxHex).outs[vin.index]
			: {
					script: input!.prev.txOut[vin.index].pkScript,
					value: Number(input!.prev.txOut[vin.index].value)
				};
		if (
			!prev ||
			!prev.script.equals(scripts[n]) ||
			BigInt(prev.value) !== values[n]
		)
			throw Error('Bitcoin splice prevout differs from the authorized input');
		let sourceIndex: number | undefined;
		if (input?.owner === local.proposal.owner) {
			indicesOwned.push(n);
			if (input.i.assets.length) assetInputs.push(n);
			else {
				sourceIndex = walletInputs.get(location);
				if (sourceIndex === undefined)
					throw Error('Missing wallet-owned Bitcoin reservation');
				plain.push(n);
			}
		}
		psbt.addInput({
			hash: vin.hash,
			index: vin.index,
			sequence: vin.sequence,
			...(sourceIndex === undefined
				? { witnessUtxo: prev }
				: base!.data.inputs[sourceIndex])
		});
	}
	if (ctx.stateNumber === 0n)
		checkWalletSpliceExitBinding(store, ctx.attempt, receipt);
	else checkLiveSpliceExits(store, ctx.attempt, receipt);
	if (
		plain.length !== walletInputs.size ||
		indicesOwned.length !== wanted.length ||
		wanted.some((n, i) => n !== indicesOwned[i])
	)
		throw Error('Splice signing indices differ from locally approved inputs');
	for (const out of tx.outs) psbt.addOutput(out);
	const check = async (): Promise<void> => {
		checkCurrent(store, ctx);
		await loadWalletSpliceParent(wallet, store, ctx);
		if (plain.length) {
			if (!local.bitcoinPsbt || !wallet.anchor.checkReservedSpliceBitcoin)
				throw Error('Cannot verify the local Bitcoin funding reservation');
			wallet.anchor.checkReservedSpliceBitcoin(local.bitcoinPsbt);
		}
		const records = local.selected.length
			? await wallet.stores.assets.listAssets()
			: [];
		for (const r of local.selected)
			if (
				!records.some(
					(l) =>
						l.asset === r.asset &&
						l.anchorOutPoint === r.anchorOutPoint &&
						l.assetId === r.assetId &&
						l.scriptKey === r.scriptKey &&
						l.reservedBy === prefix &&
						!l.spent &&
						!l.spentExternally &&
						!l.watchOnly
				)
			)
				throw Error('Lost asset anchor reservation');
		for (const [i, input] of tx.ins.entries())
			if (!(await wallet.chain.isAnchorUnspent(input, scripts[i])))
				throw Error('A splice Bitcoin input was spent');
		checkCurrent(store, ctx);
	};
	return wallet.lock('wallet', async () => {
		await check();
		retainSplice(
			store,
			prefix + 'bitcoin-signing',
			pack([digest, tx.toHex(), wanted, scripts.map(hex), values.map(String)])
		);
		const saved = spliceEvidence(store, prefix + 'bitcoin-witnesses');
		const amounts = values.map(Number);
		if (saved) {
			const stacks = unpack<string[][]>(unbytes(saved)).map((stack) =>
				stack.map((w) => unhex(w))
			);
			if (stacks.length !== wanted.length)
				throw Error('Unexpected saved splice witness count');
			stacks.forEach((s, i) =>
				verifyWitness(tx, scripts, amounts, wanted[i], s)
			);
			return stacks;
		}
		const signed = new Map<number, Buffer[]>();
		if (plain.length) {
			if (!wallet.anchor.signTransferInputs)
				throw Error('Wallet cannot sign sparse Bitcoin splice inputs');
			const witnesses = await wallet.anchor.signTransferInputs(
				psbt.toBase64(),
				plain
			);
			if (witnesses.size !== plain.length)
				throw Error('Wallet signed unexpected Bitcoin inputs');
			for (const n of plain) {
				const stack = witnesses.get(n);
				if (!stack) throw Error('Wallet omitted a Bitcoin input');
				signed.set(
					n,
					stack.map((w) => Buffer.from(w))
				);
			}
		}
		for (const n of assetInputs) {
			const vin = tx.ins[n],
				location = point(vin);
			const record = local.selected.find((r) => r.anchorOutPoint === location);
			const input = inputs.get(location)!.i;
			const file = input.assets.find(
				(a) =>
					record &&
					hex(
						proof.fileLastProof(proof.decodeFile(unbytes(a.history))).asset
							.scriptKey
					) === record.scriptKey
			);
			if (!record?.anchorKeyDescriptor || !file)
				throw Error('Missing locally approved asset anchor key');
			const pub = tapgarden.keyFromRecord(record.anchorKeyDescriptor);
			const snap = await proof.verifyFile(
				proof.decodeFile(unbytes(file.history)),
				wallet.freighter.verifierContext()
			);
			if (
				point(snap.outPoint) !== location ||
				!snap.internalKey.subarray(1).equals(pub.pubKey.subarray(1)) ||
				snap.tapscriptSibling ||
				!(await wallet.keys.isLocalKey(pub))
			)
				throw Error('Splice asset anchor differs from its authenticated key');
			const sig = await wallet.keys.signVirtualTx({
				key: pub,
				sigHash: tx.hashForWitnessV1(n, scripts, amounts, 0),
				tapscriptRoot: snap.scriptRoot.tapscriptRoot()
			});
			signed.set(n, [sig]);
		}
		const result = wanted.map((n) => {
			const stack = signed.get(n)!;
			verifyWitness(tx, scripts, amounts, n, stack);
			return stack;
		});
		await check();
		retainSplice(
			store,
			prefix + 'bitcoin-witnesses',
			pack(result.map((stack) => stack.map(hex)))
		);
		return result;
	});
}
