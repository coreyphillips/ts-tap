import { Psbt } from 'bitcoinjs-lib';
import { proof } from 'ts-tap';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/**
 * True for the output script of a native witness program (BIP 141): a
 * version byte, then one push of 2 to 40 bytes, and for version 0 a push of
 * 20 or 32. What spends one carries an empty signature script, so the ID of
 * its transaction is the same before and after it is signed.
 */
export const isWitnessProgram = (script: Uint8Array): boolean => {
	const size = script.length;
	if (size < 4 || size > 42) return false;
	const version = script[0];
	if (version !== 0x00 && (version < 0x51 || version > 0x60)) return false;
	if (script[1] !== size - 2) return false;
	return version !== 0x00 || size === 22 || size === 34;
};

const no = (why: string): never =>
	refuse(
		BeignetLightningErrorCode.FundingInputs,
		`the funding transaction cannot be shown to the node without a witness: ${why}`
	);

/**
 * The script each input of a funding transaction spends, read from the PSBT
 * the wallet funded it with. The node is shown the transaction without a
 * witness, and is told these so it can see that every input is a witness
 * spend. Refuses, with `ERR_BEIGNET_LN_FUNDING_INPUTS`, a PSBT that cannot
 * be read, one that does not spend exactly `inputs` in their order, and any
 * input that does not name a native witness output as what it spends: a
 * legacy coin, or one wrapped in a script hash.
 *
 * There is no other form. A funding that fails here is not handed to the
 * node at all.
 */
export const fundingPrevoutScripts = (
	psbt: string | undefined,
	inputs: readonly { prevOut: { hash: Buffer; index: number } }[]
): Buffer[] => {
	if (typeof psbt !== 'string' || !psbt)
		return no('the wallet gave no PSBT for it');
	let parsed: Psbt;
	try {
		parsed = Psbt.fromBase64(psbt);
	} catch {
		return no("the wallet's PSBT cannot be read");
	}
	if (!inputs.length || parsed.txInputs.length !== inputs.length)
		return no('the PSBT does not spend exactly the inputs of the transaction');
	return inputs.map((input, i) => {
		const spent = parsed.txInputs[i];
		if (
			spent.index !== input.prevOut.index ||
			!Buffer.from(spent.hash).equals(input.prevOut.hash)
		)
			return no(
				'the PSBT does not spend exactly the inputs of the transaction'
			);
		const script = parsed.data.inputs[i].witnessUtxo?.script;
		if (!script) return no(`input ${i} names no witness output that it spends`);
		if (!isWitnessProgram(script))
			return no(`input ${i} does not spend a native witness output`);
		return Buffer.from(script);
	});
};

/**
 * The signed funding transaction without its witnesses, and the script each
 * of its inputs spends. Refuses as `fundingPrevoutScripts` does, and a
 * transaction with a signature script on an input.
 */
export const unsignedFunding = (
	signed: proof.MsgTx,
	psbt: string | undefined
): { transaction: Buffer; prevoutScripts: Buffer[] } => {
	const prevoutScripts = fundingPrevoutScripts(psbt, signed.txIn);
	const scripted = signed.txIn.findIndex(
		(input) => input.signatureScript.length > 0
	);
	if (scripted >= 0) return no(`input ${scripted} carries a signature script`);
	return {
		transaction: proof.encodeTx({
			...signed,
			txIn: signed.txIn.map((input) => ({ ...input, witness: [] }))
		}),
		prevoutScripts
	};
};
