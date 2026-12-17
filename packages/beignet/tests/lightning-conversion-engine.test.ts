import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { lightning } from 'ts-tap';
import { createAssetLightningHost } from '../src/lightning';
import { internals, type Features } from './lightning-engine-internals';

// As in lightning-profile-engine.test.ts: run alone on an engine resolved
// outside the checkout, nothing else gives this bitcoinjs-lib its curve.
initEccLib(ecc);

type Host = Parameters<typeof createAssetLightningHost>[0];
const named = (surface: string): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;
const policy = (extra: Record<string, unknown>): Host['dualFunding'] =>
	({
		contribution: (): undefined => undefined,
		selectContribution: async (): Promise<never> => {
			throw Error('No fixture opening');
		},
		selectSplice: async (): Promise<never> => {
			throw Error('No fixture splice');
		},
		assetSpliceRecovery: true,
		...extra
	}) as Host['dualFunding'];
/** Every feature bit a node sets, below 1024. */
const bits = (features: Features): number[] =>
	Array.from({ length: 1024 }, (_, bit) => bit).filter((bit) =>
		features.hasBit(bit)
	);
const naming = (log: unknown[], pattern: RegExp): unknown[] =>
	log.filter((entry) => pattern.test(JSON.stringify(entry)));

describe('the wallet host and an engine that converts asset channels (#2151 T1a)', function () {
	this.timeout(60000);

	for (const payments of [false, true])
		it(`I1: over the real attachment, with payments ${payments ? 'on' : 'off'}, the conversion opt-in declares the version and changes nothing the engine does`, function () {
			const engine = internals();
			if (!engine?.completeAssetConversionHost || !named('assetConversion:v1'))
				return this.skip();
			const channels = (
				optIn: boolean
			): ReturnType<
				typeof createAssetLightningHost
			>['attachment']['auxiliaryChannels'] =>
				createAssetLightningHost({
					store: new lightning.MemoryLightningStore(),
					hrp: 'taprt',
					fixedOutputFees: {},
					dualFunding: policy({
						...(payments && { assetSplicePayments: true }),
						...(optIn && { assetConversion: {} })
					})
				}).attachment.auxiliaryChannels;
			const off = channels(false);
			const on = channels(true);
			expect(on.dualFunding?.assetConversionVersion).to.equal(1);
			expect(off.dualFunding).not.to.have.property('assetConversionVersion');
			for (const hook of [off.dualFunding, on.dualFunding]) {
				expect(engine.completeAssetConversionHost(hook)).to.equal(false);
				expect(engine.completeAssetSpliceRecoveryHost(hook)).to.equal(true);
			}

			// The capture's positive control: a host that declares payments
			// without their check is logged, so an empty capture means
			// nothing was said.
			const control = engine.node(
				{
					...off,
					dualFunding: {
						...off.dualFunding,
						assetSplicePaymentsVersion: 1,
						checkAssetUpdate: undefined
					}
				},
				6
			);
			expect(
				naming(control.log, /asset_payments_not_advertised/)
			).to.have.length(1);

			const [gen6Off, gen6On] = [off, on].map((c) => engine.node(c, 6));
			const [gen5Off, gen5On] = [off, on].map((c) => engine.node(c, 5));
			expect(bits(gen6On.features)).to.deep.equal(bits(gen6Off.features));
			for (const node of [gen6Off, gen6On]) {
				expect(node.features.hasBit(461), 'bit 461').to.equal(true);
				expect(node.features.hasBit(462), 'bit 462').to.equal(false);
				expect(node.features.hasBit(463), 'bit 463').to.equal(false);
			}
			expect(bits(gen5On.features)).to.deep.equal(bits(gen5Off.features));
			for (const node of [gen6Off, gen6On, gen5Off, gen5On])
				expect(naming(node.log, /conversion/i)).to.deep.equal([]);
		});
});
