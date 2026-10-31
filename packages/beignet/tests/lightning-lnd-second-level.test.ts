import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { proof, tapchannel, tapchannelmsg } from 'ts-tap';
import fixture from './fixtures/lnd-asymmetric-asset-delay.json';

describe('Pinned LND asset second-level signature', () => {
	it('rejects a peer signature bound to its own CSV delay instead of the commitment owner delay', () => {
		const fromHex = (value: string): Buffer => Buffer.from(value, 'hex');
		const keys = fixture.keys;
		const commitment = tapchannelmsg.decodeCommitment(
			fromHex(fixture.commitment)
		);
		const htlcIndex = BigInt(fixture.htlc.htlcId);
		const assets = commitment.outgoingHtlcAssets.get(htlcIndex)!;
		const script = native.script.buildTaprootOfferedHtlcOutput(
			fromHex(keys.revocationPubkey),
			fromHex(keys.localHtlcPubkey),
			fromHex(keys.remoteHtlcPubkey),
			fromHex(fixture.htlc.paymentHash)
		).timeout;
		const requestForDelay = (
			delay: number
		): tapchannel.VirtualSigningRequest => {
			const output = native.script.buildTaprootSecondLevelOutput(
				fromHex(keys.revocationPubkey),
				fromHex(keys.localDelayedPubkey),
				delay
			);
			const second = tapchannel.prepareSecondLevelHtlc({
				assets,
				htlcIndex,
				commitTx: proof.decodeTx(fromHex(fixture.transaction)),
				tree: tapchannel.createScriptTree(fromHex(keys.revocationPubkey), [
					output.delay
				]),
				bitcoinValue: BigInt(fixture.htlc.amount),
				sequence: 1,
				lockTime: fixture.htlc.cltvExpiry,
				chainParamsHrp: 'taprt',
				stxo: !!commitment.stxo,
				spender: !!commitment.spender
			});
			expect(second.packets).to.have.length(1);
			return tapchannel.virtualSigningRequest(
				second.packets[0],
				0,
				fromHex(keys.remoteHtlcPubkey),
				0x83,
				script.script,
				script.leafVersion
			);
		};
		const signatures = tapchannelmsg.decodeHtlcPartialSigs(
			fromHex(fixture.signatures)
		);
		expect(signatures).to.have.length(1);
		expect(signatures[0]).to.have.length(1);
		const owner = requestForDelay(fixture.ownerDelay);
		expect(owner.sigHash.toString('hex')).to.equal(fixture.ownerDigest);
		expect(() =>
			tapchannel.verifyAssetSignature(owner, signatures[0][0])
		).to.throw('invalid virtual Schnorr signature');
		const peer = requestForDelay(fixture.signingPeerDelay);
		expect(peer.sigHash.toString('hex')).to.equal(fixture.peerDigest);
		expect(() =>
			tapchannel.verifyAssetSignature(peer, signatures[0][0])
		).not.to.throw();
	});
});
