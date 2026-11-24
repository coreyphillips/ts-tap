import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { encoding, proof, tapchannelmsg } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { hex, normalized, unhex } from '../src/lightning-dual-funding-data';
import { openingScripts, scripts, type AssetOpenPair, type IAssetOpenExit } from '../src/lightning-engine';
import { loadWalletSpliceExits, loadWalletSpliceDepth, type SpliceHolderView, type WalletSpliceExitViews } from '../src/lightning-dual-splice-exits';
import { openingFixture } from './lightning-dual-splice-fixture';

const tuple=<T>(v:T[]):AssetOpenPair<T>=>[v[0],v[1]];
const payments:AssetOpenPair<Buffer>=[pub(35),pub(36)];
const oldKeys=[41,42],newKeys=[45,46];
function trees(holder:number){
	const port=openingScripts(), delayed=pub(51+holder),revocation=pub(53+holder);
	const local=port.buildTaprootToLocalOutput(revocation,delayed,12,undefined,'final');
	const remote=port.buildTaprootToRemoteOutput(payments[1-holder],undefined,'final');
	return {local,remote,delayed,revocation};
}
function fundingInternal(ids:number[]):Buffer{
	return normalized(scripts().createTaprootFundingScript(pub(ids[0]),pub(ids[1]),undefined,Buffer.alloc(32)).internalKey);
}
// The fixture controls both private keys. Derive the BIP327 test aggregate and apply the BIP341 asset root tweak.
function fundingPrivateKey(ids:number[],root:Buffer):Buffer{
	const order=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
	const scalar=(b:Buffer)=>BigInt('0x'+hex(b));
	const raw=(n:bigint)=>Buffer.from(n.toString(16).padStart(64,'0'),'hex');
	const sorted=[...ids].sort((a,b)=>Buffer.compare(pub(a),pub(b)));
	const list=encoding.taggedHash('KeyAgg list',Buffer.concat(sorted.map(pub)));
	const coefficient=scalar(encoding.taggedHash('KeyAgg coefficient',Buffer.concat([list,pub(sorted[0])])));
	let base=(coefficient*scalar(secret(sorted[0]))+scalar(secret(sorted[1])))%order;
	if(ecc.pointFromScalar(raw(base),true)![0]===3)base=order-base;
	const key=fundingInternal(ids).subarray(1);
	assert.equal(hex(Buffer.from(ecc.pointFromScalar(raw(base),true)!).subarray(1)),hex(key));
	return raw((base+scalar(encoding.taggedHash('TapTweak',Buffer.concat([key,root]))))%order);
}
function holderView(holder:number,funding:Transaction,index:number,amount:number,balance:number):SpliceHolderView{
	const t=trees(holder),tx=new Transaction();
	tx.version=2;tx.locktime=0x2000000a;
	tx.addInput(funding.getHash(),index,0x80000000);
	tx.addOutput(t.local.output,amount);tx.addOutput(t.remote.output,amount);
	return {tx,point:pub(61+holder),localBalanceMsat:BigInt(balance)*1000n,remoteBalanceMsat:BigInt(balance)*1000n,
		htlcs:[],outputMap:{toLocal:0,toRemote:1},keys:{revocationPubkey:t.revocation,localDelayedPubkey:t.delayed},toSelfDelay:12};
}
function exact(view:SpliceHolderView,output:IAssetOpenExit,funding:Transaction,index:number,key:Buffer,local:boolean):Transaction {
	const tx=Transaction.fromHex(view.tx.toHex());
	const c=tapchannelmsg.decodeCommitment(unhex(output.proofs));
	const source=(c.localAssets[0]??c.remoteAssets[0]).proof.anchorTx;
	tx.outs=source.txOut.map(o=>({value:Number(o.value),script:Buffer.from(o.pkScript)}));
	if(local){
		const prev=funding.outs[index];
		const digest=tx.hashForWitnessV1(0,[prev.script],[prev.value],0);
		tx.setWitness(0,[Buffer.from(ecc.signSchnorr(digest,key,Buffer.alloc(32)))]);
	}
	return tx;
}

describe('splice commitment proof retention',function(){
	this.timeout(30000);
	it('exposes the virtual signature exchange and exact Bitcoin commitment retention gate',()=>{
		for(const method of ['signSpliceExits','verifySpliceExits','retainSpliceExits'] as const)
			assert.equal(typeof DualFundingWallet.prototype[method],'function');
	});
	it('matches all four reconstructed Bitcoin commitments, both real funding signatures, asset owners and stored recovery data on each device',async function(){
		if(!('buildTaprootToLocalOutput' in native.script))return this.skip();
		const opened=await openingFixture({fundingInternalKey:fundingInternal(oldKeys),trees:(holder,index)=>{
			const t=trees(holder);
			const leaves=index===0?[t.local.delay,t.local.revoke]:[t.remote.spend];
			return {internalKey:normalized(leaves[0].controlBlock.subarray(1,33)),nonAssetLeaves:leaves.map(l=>({script:l.script,leafVersion:l.leafVersion}))};
		}});
		const devices=await Promise.all([opened.device(0,4),opened.device(1,4)]);
		await Promise.all(devices.map(d=>d.importConfirmed()));
		const ctx=devices.map(d=>({...d.query,attempt:Buffer.alloc(32,82),walletGeneration:4 as const,
			currentParent:()=>({...d.query,walletGeneration:4 as const})}));
		const wallet=devices.map((d,i)=>new DualFundingWallet(d.wallet,d.store,{
			contribution:()=>undefined,selectContribution:async()=>{throw Error('unexpected opening');},
			selectSplice:async()=>({assets:[],relativeSatoshis:i===0?-50n:0n,maximumFeeSats:50n})
		},{fetchProvenance:async()=>{throw Error('missing group history');},groupProofResolver:async()=>proof.encodeFile(opened.verification.groupProofs![0])}));
		const raw=tuple(await Promise.all(wallet.map((w,i)=>w.proposeSplice(ctx[i]))));
		const layout=Buffer.alloc(32,84),finalDigest=Buffer.alloc(32,85);
		const plans=await Promise.all(wallet.map((w,i)=>w.prepareSplice(ctx[i],raw,{fundingKeys:tuple(newKeys.map(pub)),lockTime:0,minimumDepth:2},layout)));
		const consent=tuple(await Promise.all(plans.map(p=>p.consent())));
		const auth=tuple(await Promise.all(plans.map(p=>p.authorize(consent))));
		const funded=await Promise.all(plans.map(p=>p.finalize(consent,auth)));
		const old=Transaction.fromBuffer(proof.encodeTx(opened.result.transaction)), candidate=Transaction.fromBuffer(funded[0].transaction);
		const views=devices.map((_,i):WalletSpliceExitViews=>{
			const branch=(tx:Transaction,nums:number[],amount:number,balance:number)=>({
				funding:{fundingTxHex:tx.toHex(),fundingOutputIndex:0,localFundingPubkey:hex(pub(nums[i])),remoteFundingPubkey:hex(pub(nums[1-i])),localFundingKeyIndex:11+i},
				local:holderView(i,tx,0,amount,balance),remote:holderView(1-i,tx,0,amount,balance)
			});
			return {layoutDigest:layout,finalDigest,paymentBasepoints:payments,fundingFeeratePerkw:250,
				parent:branch(old,oldKeys,550,600),candidate:branch(candidate,newKeys,525,575)};
		});
		const signatures=tuple(await Promise.all(wallet.map((w,i)=>w.signSpliceExits(ctx[i],views[i]))));
		const bad=Buffer.from(signatures[1]);bad[bad.length-7]^=1;
		await assert.rejects(wallet[0].verifySpliceExits(ctx[0],views[0],[signatures[0],bad]));
		const verified=await Promise.all(wallet.map((w,i)=>w.verifySpliceExits(ctx[i],views[i],signatures)));
		for(let i=0;i<2;i++){
			for(const b of ['parent','candidate'] as const)assert.deepEqual(verified[i][b].local,verified[1-i][b].remote);
			const branch=(b:'parent'|'candidate')=>{
				const funding=b==='parent'?old:candidate;
				const key=b==='parent'?fundingPrivateKey(oldKeys,opened.result.fundingRoot):fundingPrivateKey(newKeys,funded[i].fundingRoot);
				return {local:exact(views[i][b].local,verified[i][b].local,funding,0,key,true),remote:exact(views[i][b].remote,verified[i][b].remote,funding,0,key,false)};
			};
			const txs={parent:branch('parent'),candidate:branch('candidate')};
			for(const b of ['parent','candidate'] as const)for(const side of ['local','remote'] as const){
				const changed=Transaction.fromHex(txs[b][side].toHex());changed.ins[0].sequence++;
				await assert.rejects(wallet[i].retainSpliceExits(ctx[i],views[i],{...txs,[b]:{...txs[b],[side]:changed}}));
			}
			const badWitness=Transaction.fromHex(txs.candidate.local.toHex());badWitness.ins[0].witness[0][0]^=1;
			await assert.rejects(wallet[i].retainSpliceExits(ctx[i],views[i],{...txs,candidate:{...txs.candidate,local:badWitness}}));
			const receipt=await wallet[i].retainSpliceExits(ctx[i],views[i],txs);
			assert.deepEqual(loadWalletSpliceExits(devices[i].store,ctx[i].channelId,hex(finalDigest)),receipt);
			assert.equal(loadWalletSpliceDepth(devices[i].store,ctx[i].channelId,hex(finalDigest),'candidate'),2);
			assert.equal(loadWalletSpliceDepth(devices[i].store,ctx[i].channelId,hex(finalDigest),'parent'),3);
			for(const b of ['parent','candidate'] as const){
				assert.equal(receipt[b].localCommitment,txs[b].local.toHex());assert.equal(receipt[b].remoteCommitment,txs[b].remote.toHex());
				assert.equal(receipt[b].localRecovery.ownedOutputIndex,0);assert.equal(receipt[b].remoteRecovery.ownedOutputIndex,1);
				assert.deepEqual(receipt[b].remoteRecovery.toRemote,verified[i][b].remote.toRemote);
			}
		}
	});
});
