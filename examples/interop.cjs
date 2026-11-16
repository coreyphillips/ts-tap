/*
 * Live protocol interoperability against the isolated pinned tapd regtest.
 * It requires ./helpers.ts, so run it with scripts/register-ts.cjs as scripts/regtest.sh does.
 */
const assert = require('assert/strict');
const { randomBytes } = require('crypto');
const { asset, address, proof, tapgarden, tapfreighter } = require('ts-tap');
const { unwrap } = require('@ts-tap/beignet');
const {
	makeWallet,
	connectAdapter,
	mine,
	tapd,
	COURIER_URI,
	MAILBOX_URI
} = require('./helpers.ts');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bytes = (value) => Buffer.from(value, 'hex');
const until = async (label, read, timeout = 90000) => {
	const start = Date.now();
	let last;
	while (Date.now() - start < timeout) {
		try {
			const value = await read();
			if (value) return value;
		} catch (error) {
			if (
				error.code &&
				![
					'ERR_COURIER_PROOF_NOT_FOUND',
					'ERR_COURIER_HTTP',
					'ERR_MAILBOX_TIMEOUT'
				].includes(error.code)
			)
				throw error;
			if (String(last) !== String(error))
				console.error(label + ': ' + String(error));
			last = error;
		}
		await delay(500);
	}
	throw new Error(`${label} timed out${last ? ': ' + String(last) : ''}`);
};
const tapProof = async (rpcAsset) => {
	const response = await tapd('/v1/taproot-assets/proofs/export', {
		asset_id: rpcAsset.asset_genesis.asset_id,
		script_key: rpcAsset.script_key
	});
	return bytes(response.raw_proof_file);
};
const tapReceived = async (encoded) =>
	until('tapd receive completion', async () => {
		const result = await tapd('/v1/taproot-assets/addrs/receives', {
			filter_addr: encoded
		});
		return (result.events ?? []).find(
			(event) =>
				event.status === 'ADDR_EVENT_STATUS_COMPLETED' || event.status === 4
		);
	});

async function runInterop() {
	const wallet = await makeWallet('interop-wallet');
	const adapter = connectAdapter(wallet);
	try {
		// Mint through the real Beignet PSBT funding/signing path, then make tapd
		// validate every byte of the resulting provenance file.
		await adapter.minter.queue({
			name: `ts-interop-${Date.now()}`,
			type: asset.AssetType.Normal,
			amount: 1000n
		});
		const batch = await adapter.minter.finalize({ feeRate: 1 });
		await mine();
		assert.equal(
			(await adapter.minter.waitForConfirmation(batch.batchId)).state,
			tapgarden.BatchState.Finalized
		);
		const minted = (await adapter.minter.listAssets()).find(
			(a) => a.batchId === batch.batchId
		);
		assert.ok(minted);
		const mintFile = await adapter.freighter.exportProof(
			Buffer.from(minted.assetId, 'hex'),
			Buffer.from(minted.scriptKey, 'hex'),
			minted.anchorOutPoint
		);
		assert.equal(
			(
				await tapd('/v1/taproot-assets/proofs/verify', {
					raw_proof_file: mintFile.toString('hex')
				})
			).valid,
			true
		);
		console.log('Interop: tapd verified a Beignet/ts-tap mint.');

		// Mint a separate asset in tapd. Export its native proof and run the
		// TypeScript verifier against Electrum's live headers and merkle branches.
		const tag = `tapd-interop-${Date.now()}`;
		await tapd('/v1/taproot-assets/assets', {
			asset: {
				asset_version: 'ASSET_VERSION_V0',
				asset_type: 'NORMAL',
				name: tag,
				amount: '1000'
			}
		});
		// tapd's fee_rate is sat/kw (500 is 2 sat/vB); ts-tap's feeRate is sat/vB.
		await tapd('/v1/taproot-assets/assets/mint/finalize', { fee_rate: 500 });
		await mine(6);
		const native = await until('tapd mint', async () => {
			const response = await tapd('/v1/taproot-assets/assets');
			return (response.assets ?? []).find(
				(a) => a.asset_genesis.name === tag || a.asset_genesis.tag === tag
			);
		});
		const nativeFile = await tapProof(native);
		await proof.verifyFile(
			proof.decodeFile(nativeFile),
			adapter.freighter.verifierContext()
		);
		const nativeGenesis = proof.fileLastProof(proof.decodeFile(nativeFile))
			.asset.genesis;
		const nativeId = asset.genesisId(nativeGenesis).toString('hex');
		console.log('Interop: ts-tap verified a tapd mint.');

		// A wallet is usually told no more than an asset ID. It asks tapd's
		// universe for the issuance and verifies it against the chain, and what
		// it learns is all an address for the asset needs.
		const known = await until('ts-tap asset lookup', () =>
			adapter.freighter.lookupAsset({
				assetId: bytes(native.asset_genesis.asset_id),
				proofCourierAddr: COURIER_URI
			})
		);
		assert.equal(known.source, 'universe');
		assert.equal(known.assetId.toString('hex'), nativeId);
		assert.deepEqual(known.genesis, nativeGenesis);
		assert.equal(known.name, tag);
		assert.equal(known.issued, 1000n);
		assert.equal(known.groupKey, undefined);
		console.log(
			'Interop: Beignet/ts-tap learned a tapd asset from its asset ID alone.'
		);

		// Ownership proofs in both directions, each bound to a fresh challenge
		// and rejected under another.
		const challenge = randomBytes(32);
		const otherChallenge = randomBytes(32);
		const owned = await adapter.freighter.proveOwnership({
			assetId: bytes(minted.assetId),
			scriptKey: bytes(minted.scriptKey),
			anchorOutPoint: minted.anchorOutPoint,
			challenge
		});
		const verdict = await tapd('/v1/taproot-assets/wallet/ownership/verify', {
			proof_with_witness: owned.toString('hex'),
			challenge: challenge.toString('hex')
		});
		assert.equal(verdict.valid_proof, true);
		assert.equal(verdict.outpoint_str, minted.anchorOutPoint);
		await assert.rejects(
			tapd('/v1/taproot-assets/wallet/ownership/verify', {
				proof_with_witness: owned.toString('hex'),
				challenge: otherChallenge.toString('hex')
			})
		);
		console.log('Interop: tapd verified a ts-tap ownership proof.');
		const tapdOwned = await tapd('/v1/taproot-assets/wallet/ownership/prove', {
			asset_id: native.asset_genesis.asset_id,
			script_key: native.script_key,
			challenge: challenge.toString('hex')
		});
		const ownedBytes = bytes(tapdOwned.proof_with_witness);
		const ownedSnapshot = await proof.verifyOwnership(ownedBytes, {
			...adapter.freighter.verifierContext(),
			challenge
		});
		assert.equal(
			asset.genesisId(ownedSnapshot.asset.genesis).toString('hex'),
			nativeId
		);
		await assert.rejects(
			proof.verifyOwnership(ownedBytes, {
				...adapter.freighter.verifierContext(),
				challenge: otherChallenge
			})
		);
		console.log('Interop: ts-tap verified a tapd ownership proof.');

		// V1 and V2 in both directions. V2 uses the real authenticated mailbox,
		// including XChaCha20Poly1305 fragments and the WebSocket handshake.
		for (const version of [1, 2]) {
			const uri = version === 2 ? MAILBOX_URI : COURIER_URI;
			const target = await tapd('/v1/taproot-assets/addrs', {
				asset_id: Buffer.from(minted.assetId, 'hex').toString('hex'),
				amt: '100',
				asset_version: 'ASSET_VERSION_V0',
				address_version: version === 2 ? 'ADDR_VERSION_V2' : 'ADDR_VERSION_V1',
				proof_courier_addr: uri
			});
			unwrap(await wallet.refreshWallet({}));
			const outgoing = await adapter.freighter.send({
				addresses: [address.decodeAddress(target.encoded)],
				feeRate: 1
			});
			await mine(6);
			const completed = await adapter.freighter.advance(outgoing.id);
			assert.equal(completed.state, tapfreighter.SendState.Complete);
			await tapReceived(target.encoded);
			if (version === 2) {
				const delivered = completed.proofs.filter(
					(item) => item.address === target.encoded
				);
				await adapter.courier(uri).deliverProofs(
					delivered.map((item) => ({
						locator: item.locator,
						file: Buffer.from(item.file, 'hex')
					})),
					address.decodeAddress(target.encoded)
				);
				console.log(
					'Interop: V2 delivery retry after recipient removal remained idempotent.'
				);
			}
			console.log(
				`Interop: Beignet/ts-tap sent to tapd V${version}, receive completed.`
			);

			const incoming = await adapter.freighter.createAddress({
				genesis: known.genesis,
				amount: 100n,
				version,
				proofCourierAddr: uri
			});
			await tapd('/v1/taproot-assets/send', {
				tap_addrs: [address.encodeAddress(incoming)],
				// sat/kw, as above.
				fee_rate: 500
			});
			await mine(6);
			const received = await until(`ts-tap V${version} receive`, () =>
				adapter.freighter.receive(incoming)
			);
			assert.equal(received.state, tapfreighter.ReceiveState.Complete);
			const balances = await adapter.freighter.listBalances();
			assert.equal(
				balances.find((b) => b.assetId === nativeId)?.balance,
				BigInt(version * 100)
			);
			console.log(
				`Interop: tapd sent to Beignet/ts-tap V${version}, proof verified and imported.`
			);
		}

		// Grouped assets. The ts-tap mint and send upload under both the asset
		// ID and the group key.
		const groupTag = `ts-group-${Date.now()}`;
		await adapter.minter.queue({
			name: groupTag,
			type: asset.AssetType.Normal,
			amount: 1000n,
			newGroup: true
		});
		const groupBatch = await adapter.minter.finalize({ feeRate: 1 });
		await mine();
		assert.equal(
			(await adapter.minter.waitForConfirmation(groupBatch.batchId)).state,
			tapgarden.BatchState.Finalized
		);
		const groupMint = (await adapter.minter.listAssets()).find(
			(a) => a.batchId === groupBatch.batchId
		);
		assert.ok(groupMint?.groupKey);
		const groupTarget = await tapd('/v1/taproot-assets/addrs', {
			asset_id: groupMint.assetId,
			amt: '100',
			asset_version: 'ASSET_VERSION_V0',
			address_version: 'ADDR_VERSION_V1',
			proof_courier_addr: COURIER_URI
		});
		unwrap(await wallet.refreshWallet({}));
		const groupSend = await adapter.freighter.send({
			addresses: [address.decodeAddress(groupTarget.encoded)],
			feeRate: 1
		});
		await mine(6);
		assert.equal(
			(await adapter.freighter.advance(groupSend.id)).state,
			tapfreighter.SendState.Complete
		);
		await tapReceived(groupTarget.encoded);
		console.log(
			'Interop: Beignet/ts-tap sent a grouped asset to tapd, receive completed.'
		);

		// tapd sends a reissued tranche of a group the wallet has never seen, so
		// the receive must fetch the group anchor with receiveGroupProof.
		const tapdMint = async (label, fields) => {
			const name = `${label}-${Date.now()}`;
			await tapd('/v1/taproot-assets/assets', {
				asset: {
					asset_version: 'ASSET_VERSION_V0',
					asset_type: 'NORMAL',
					name,
					amount: '1000',
					...fields
				}
			});
			// sat/kw, as above.
			await tapd('/v1/taproot-assets/assets/mint/finalize', { fee_rate: 500 });
			await mine(6);
			return until(`tapd ${label} mint`, async () => {
				const response = await tapd('/v1/taproot-assets/assets');
				return (response.assets ?? []).find(
					(a) => a.asset_genesis.name === name
				);
			});
		};
		const groupAnchor = await tapdMint('tapd-group', {
			new_grouped_asset: true
		});
		const tapdGroupKey = groupAnchor.asset_group.tweaked_group_key;
		const reissued = await tapdMint('tapd-reissue', {
			grouped_asset: true,
			group_key: tapdGroupKey
		});
		const reissuedGenesis = proof.fileLastProof(
			proof.decodeFile(await tapProof(reissued))
		).asset.genesis;
		// The reissued asset reveals no group key. The lookup fetches the
		// group's own issuance from the universe to verify the group with.
		const knownReissue = await until('ts-tap grouped asset lookup', () =>
			adapter.freighter.lookupAsset({
				assetId: bytes(reissued.asset_genesis.asset_id),
				proofCourierAddr: COURIER_URI
			})
		);
		assert.deepEqual(knownReissue.genesis, reissuedGenesis);
		assert.deepEqual(knownReissue.groupKey, bytes(tapdGroupKey));
		const knownGroup = await adapter.freighter.lookupAsset({
			groupKey: bytes(tapdGroupKey),
			proofCourierAddr: COURIER_URI
		});
		assert.equal(
			knownGroup.assetId.toString('hex'),
			groupAnchor.asset_genesis.asset_id
		);
		console.log(
			'Interop: Beignet/ts-tap learned a tapd group and an asset reissued into it.'
		);
		const groupIncoming = await adapter.freighter.createAddress({
			genesis: knownReissue.genesis,
			groupKey: knownReissue.groupKey,
			amount: 100n,
			version: 1,
			proofCourierAddr: COURIER_URI
		});
		await tapd('/v1/taproot-assets/send', {
			tap_addrs: [address.encodeAddress(groupIncoming)],
			fee_rate: 500
		});
		await mine(6);
		const groupReceived = await until('ts-tap grouped receive', () =>
			adapter.freighter.receive(groupIncoming)
		);
		assert.equal(groupReceived.state, tapfreighter.ReceiveState.Complete);
		assert.deepEqual(
			(groupReceived.groupProofs ?? []).map((file) =>
				asset
					.genesisId(
						proof.fileLastProof(proof.decodeFile(bytes(file))).asset.genesis
					)
					.toString('hex')
			),
			[groupAnchor.asset_genesis.asset_id]
		);
		console.log(
			'Interop: tapd sent a reissued grouped asset to Beignet/ts-tap, group anchor fetched and imported.'
		);
	} finally {
		await wallet.stop();
	}
}

if (require.main === module)
	runInterop()
		.then(() => process.exit(0))
		.catch((error) => {
			console.error(error);
			process.exit(1);
		});
module.exports = { runInterop };
