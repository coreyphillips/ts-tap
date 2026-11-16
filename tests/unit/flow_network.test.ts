import { expect } from 'chai';
import { isTapNetwork, TapHrp, type TapNetwork } from '../../src/address';
import { AssetType } from '../../src/asset/types';
import { isTapError } from '../../src/errors';
import { ACTIVATION_HEIGHTS } from '../../src/proof/activation';
import {
	Freighter,
	memoryFreighterStores,
	type FreighterConfig
} from '../../src/tapfreighter';
import {
	checkNetwork,
	defaultMinConfirmations,
	Minter,
	TapgardenErrorCode,
	type MinterConfig
} from '../../src/tapgarden';
import { newEnv } from './tapgarden_fixtures';

const NETWORKS: {
	network: TapNetwork;
	hrp: string;
	activationHeight: number | undefined;
	confirmations: number;
}[] = [
	{
		network: 'mainnet',
		hrp: 'tapbc',
		activationHeight: 971_750,
		confirmations: 6
	},
	{
		network: 'testnet3',
		hrp: 'taptb',
		activationHeight: 5_183_000,
		confirmations: 6
	},
	{
		network: 'testnet4',
		hrp: 'taptb',
		activationHeight: 157_000,
		confirmations: 6
	},
	{
		network: 'signet',
		hrp: 'taptb',
		activationHeight: 326_200,
		confirmations: 6
	},
	{
		network: 'regtest',
		hrp: 'taprt',
		activationHeight: undefined,
		confirmations: 1
	},
	{
		network: 'simnet',
		hrp: 'tapsb',
		activationHeight: undefined,
		confirmations: 1
	}
];

const freighterConfig = (
	extra: Partial<FreighterConfig> = {}
): FreighterConfig => {
	const { config } = newEnv();
	return {
		...config,
		// These tests never fund, sign or read the chain.
		wallet: config.wallet as unknown as FreighterConfig['wallet'],
		chain: config.chain as unknown as FreighterConfig['chain'],
		stores: memoryFreighterStores(),
		...extra
	};
};
const address = (f: Freighter): Promise<{ hrp: string }> =>
	f.createAddress({
		genesis: {
			firstPrevOut: { hash: Buffer.alloc(32, 1), index: 0 },
			tag: 'network',
			metaHash: Buffer.alloc(32),
			outputIndex: 0,
			type: AssetType.Normal
		},
		amount: 10n,
		version: 1,
		proofCourierAddr: 'universerpc://localhost:10029'
	});
const refused = (build: () => unknown): void => {
	try {
		build();
	} catch (error) {
		expect(isTapError(error, TapgardenErrorCode.UnknownNetwork)).to.equal(true);
		return;
	}
	expect.fail('built without a network');
};

describe('flow network', () => {
	it('names every network with an address prefix, and only those', () => {
		expect(NETWORKS.map((n) => n.network).sort()).to.deep.equal(
			Object.keys(TapHrp).sort()
		);
		for (const { network, hrp } of NETWORKS) {
			expect(isTapNetwork(network)).to.equal(true);
			expect(TapHrp[network]).to.equal(hrp);
			expect(checkNetwork(network)).to.equal(network);
		}
		// Beignet's and bitcoinjs-lib's names are not Taproot Assets names.
		for (const name of ['bitcoin', 'testnet', 'Mainnet', '', 'toString'])
			expect(isTapNetwork(name), name).to.equal(false);
		for (const value of [undefined, null, 1, {}])
			expect(isTapNetwork(value)).to.equal(false);
	});

	it('every network with an activation height is a named network', () => {
		for (const network of Object.keys(ACTIVATION_HEIGHTS))
			expect(isTapNetwork(network), network).to.equal(true);
	});

	it('refuses to build a Minter or Freighter with no network or an unknown one', () => {
		const { config } = newEnv();
		for (const network of [undefined, 'testnet', 'bitcoin', '', 'REGTEST']) {
			const untyped = network as unknown as TapNetwork;
			refused(() => new Minter({ ...config, network: untyped }));
			refused(() => new Freighter(freighterConfig({ network: untyped })));
			// An explicit depth, prefix or height does not stand in for it.
			refused(
				() =>
					new Minter({
						...config,
						network: untyped,
						minConfirmations: 1,
						activationHeight: 1
					})
			);
			refused(
				() =>
					new Freighter(
						freighterConfig({
							network: untyped,
							minConfirmations: 1,
							activationHeight: 1,
							hrp: 'taprt'
						})
					)
			);
		}
		const { network: _network, ...rest } = config;
		refused(() => new Minter(rest as MinterConfig));
		try {
			checkNetwork(undefined);
			expect.fail('accepted');
		} catch (error) {
			expect((error as Error).message).to.include('not undefined');
		}
	});

	for (const c of NETWORKS)
		it(`takes the prefix, activation height and depth of ${c.network} from the network`, async () => {
			const { config } = newEnv();
			const minter = new Minter({ ...config, network: c.network });
			const freighter = new Freighter(freighterConfig({ network: c.network }));
			expect(minter.verifierContext().activationHeight).to.equal(
				c.activationHeight
			);
			expect(freighter.verifierContext().activationHeight).to.equal(
				c.activationHeight
			);
			expect((await address(freighter)).hrp).to.equal(c.hrp);
			expect(defaultMinConfirmations(c.network)).to.equal(c.confirmations);
		});

	it('keeps an explicit prefix and activation height over the network', async () => {
		const { config } = newEnv();
		const minter = new Minter({
			...config,
			network: 'mainnet',
			activationHeight: 5
		});
		const freighter = new Freighter(
			freighterConfig({ network: 'mainnet', activationHeight: 5, hrp: 'taptb' })
		);
		expect(minter.verifierContext().activationHeight).to.equal(5);
		expect(freighter.verifierContext().activationHeight).to.equal(5);
		expect((await address(freighter)).hrp).to.equal('taptb');
	});
});
