import { expect } from 'chai';
import { assetId, type Asset } from '../../src/asset';
import { ecc } from '../../src/crypto';
import {
	jointFundingScript,
	jointFundingWitness
} from '../../src/tapchannel/joint-funding';
import {
	inputScriptSpendSigHash,
	newInputSet,
	virtualTx
} from '../../src/tapscript';
import { Engine } from '../../src/vm';

const secret = (byte: number): Buffer => Buffer.alloc(32, byte);
const publicKey = (byte: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(secret(byte), true)!);
const alice = publicKey(1).subarray(1);
const bob = publicKey(2).subarray(1);
const leafHex =
	'201b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078fac' +
	'204d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766ba529c';
const controlHex =
	'c1dca094751109d0bd055d03565874e8276dd53e926b44e3bd1bb6bf4bc130a279';
const outputKeyHex =
	'0272facd3765efc0031d504608e0ab86cf52c95703265dee89fb17bc664b85eec4';

function transition(inputIndex = 0, recipient = 3) {
	const { scriptKey, leafScript } = jointFundingScript(alice, bob);
	const input: Asset = {
		version: 1,
		genesis: {
			firstPrevOut: { hash: Buffer.alloc(32, 9), index: 0 },
			tag: 'joint channel',
			metaHash: Buffer.alloc(32),
			outputIndex: 0,
			type: 0
		},
		amount: 74n,
		lockTime: 0n,
		relativeLockTime: 0n,
		prevWitnesses: [],
		scriptVersion: 0,
		scriptKey,
		unknownOddTypes: []
	};
	const prevId = {
		outPoint: { hash: Buffer.alloc(32, 7), index: inputIndex },
		id: assetId(input),
		scriptKey
	};
	const inputs = newInputSet([{ prevId, asset: input }]);
	const output: Asset = {
		...input,
		scriptKey: publicKey(recipient),
		prevWitnesses: [{ prevId, txWitness: [] }]
	};
	const { tx } = virtualTx(output, inputs);
	const digest = inputScriptSpendSigHash(tx, input, output, 0, 0, leafScript);
	const sign = (who: number): Buffer =>
		Buffer.from(ecc.signSchnorr(digest, secret(who), Buffer.alloc(32)));
	const verify = (txWitness: Buffer[]): void => {
		const spend = { ...output, prevWitnesses: [{ prevId, txWitness }] };
		new Engine(spend, [], inputs, {
			requireSignedOutput: true
		}).validateWitnesses();
	};
	return { sign, verify };
}

describe('joint asset funding script', () => {
	it('pins the same one-leaf NUMS script for both opening roles', () => {
		for (const [first, second] of [
			[alice, bob],
			[bob, alice]
		]) {
			const script = jointFundingScript(first, second);
			expect(script.leafScript.toString('hex')).equal(leafHex);
			expect(script.controlBlock.toString('hex')).equal(controlHex);
			expect(script.scriptKey.toString('hex')).equal(outputKeyHex);
		}
	});

	it('requires two distinct valid x-only keys', () => {
		for (const bad of [
			alice,
			Buffer.alloc(31),
			Buffer.alloc(32, 0xff),
			publicKey(2)
		]) {
			expect(() => jointFundingScript(alice, bad)).to.throw();
			expect(() => jointFundingScript(bad, alice)).to.throw();
		}
	});

	it('spends the virtual funding input with the two signatures in reverse key order', () => {
		const { sign, verify } = transition();
		const sigA = sign(1);
		const sigB = sign(2);
		const witness = jointFundingWitness(alice, sigA, bob, sigB);
		expect(witness).deep.equal([
			sigB,
			sigA,
			Buffer.from(leafHex, 'hex'),
			Buffer.from(controlHex, 'hex')
		]);
		expect(jointFundingWitness(bob, sigB, alice, sigA)).deep.equal(witness);
		verify(witness);
	});

	it('rejects missing or misplaced signatures and different virtual inputs or recipients', () => {
		const { sign, verify } = transition();
		const sigA = sign(1);
		const sigB = sign(2);
		const witness = jointFundingWitness(alice, sigA, bob, sigB);
		const tail = witness.slice(2);
		for (const stack of [
			[sigA, ...tail],
			[Buffer.alloc(0), sigA, ...tail],
			[sigB, Buffer.alloc(0), ...tail],
			[sigA, sigB, ...tail],
			[sign(3), sigA, ...tail],
			[sigB, sigB, ...tail]
		])
			expect(() => verify(stack)).to.throw();
		expect(() => transition(1).verify(witness)).to.throw();
		expect(() => transition(0, 4).verify(witness)).to.throw();
	});
});
