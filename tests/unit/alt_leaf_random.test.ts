import { expect } from 'chai';
import { AssetType } from '../../src/asset';
import { newAddress, TapHrp } from '../../src/address';
import { ecc } from '../../src/crypto/keys';
import { isTapError } from '../../src/errors';
import { toPsbtKeyDescriptor, type KeyRing } from '../../src/keychain';
import { decodeFile, fileLastProof } from '../../src/proof';
import { bip86ScriptKey, keyFromRecord } from '../../src/tapgarden';
import { fromAddresses } from '../../src/tappsbt';
import {
	createFundedPacketWithInputs,
	randomAltLeafKey,
	TapsendErrorCode
} from '../../src/tapsend';
import { newEnv } from './tapgarden_fixtures';

describe('V2 alt leaf keys', () => {
	it('draws again until the random bytes are a valid scalar', async () => {
		const draws = [
			Buffer.alloc(32),
			Buffer.alloc(32, 0xff),
			Buffer.alloc(32, 1)
		];
		const key = await randomAltLeafKey(() => draws.shift()!);
		expect(draws).to.have.length(0);
		expect(
			key.equals(Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 1), true)!))
		).to.equal(true);
	});

	it('fails when the random source never yields a scalar', async () => {
		try {
			await randomAltLeafKey(() => Buffer.alloc(32));
			expect.fail('accepted a zero scalar');
		} catch (error) {
			expect(isTapError(error, TapsendErrorCode.InvalidAltLeaves)).to.equal(
				true
			);
		}
	});

	it('funds a V2 send without deriving a wallet key for the alt leaf', async () => {
		const env = newEnv({ activationHeight: 1 });
		await env.minter.queue({
			name: 'alt-leaf',
			type: AssetType.Normal,
			amount: 100n
		});
		const batch = await env.minter.finalize({ feeRate: 1 });
		await env.minter.waitForConfirmation(batch.batchId);
		const [owned] = await env.minter.listAssets();
		const p = fileLastProof(
			decodeFile(
				await env.minter.exportProof(
					Buffer.from(owned.assetId, 'hex'),
					Buffer.from(owned.scriptKey, 'hex')
				)
			)
		);
		const input = {
			proof: p,
			scriptKey: {
				rawKey: toPsbtKeyDescriptor(keyFromRecord(owned.scriptKeyDescriptor!)),
				tweak: Buffer.alloc(0)
			},
			anchorKey: keyFromRecord(owned.anchorKeyDescriptor!)
		};
		const receiver = await env.keys.deriveNextKey(212);
		const internal = await env.keys.deriveNextKey(212);
		const derive = async (version: 1 | 2): Promise<number> => {
			const addr = newAddress({
				version,
				assetVersion: p.asset.version,
				genesis: p.asset.genesis,
				amount: 40n,
				scriptKey:
					version === 2 ? receiver.pubKey : bip86ScriptKey(receiver.pubKey),
				internalKey: internal.pubKey,
				proofCourierAddr:
					version === 2
						? 'authmailbox+universerpc://localhost:10029'
						: 'universerpc://localhost:10029',
				hrp: TapHrp.regtest
			});
			let derivations = 0;
			const ring: KeyRing = {
				isLocalKey: env.keys.isLocalKey.bind(env.keys),
				deriveNextKey: (family: number) => {
					derivations++;
					return env.keys.deriveNextKey(family);
				}
			};
			const scalar = Buffer.alloc(32, 7);
			const [packet] = await createFundedPacketWithInputs(
				fromAddresses([addr], 1),
				[input],
				ring,
				() => scalar
			);
			const leaves = packet.outputs.flatMap((o) => o.altLeaves);
			expect(leaves).to.have.length(version === 2 ? 1 : 0);
			if (version === 2)
				expect(
					leaves[0].scriptKey.equals(
						Buffer.from(ecc.pointFromScalar(scalar, true)!)
					)
				).to.equal(true);
			return derivations;
		};
		expect(await derive(2)).to.equal(await derive(1));
	});
});
