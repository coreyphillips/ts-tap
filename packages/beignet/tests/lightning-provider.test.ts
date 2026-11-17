import { commitmentView } from '../src/lightning-recovery';
import { expect } from 'chai';
import { lightning } from 'ts-tap';
import * as entry from '../src/lightning';
import {
	AssetChannelProvider,
	decodeAssetFunding,
	encodeAssetFunding,
	p2trKey
} from '../src/lightning-channel';
import { confirmAssetFunding } from '../src/lightning-funding-proof';
import {
	codeOf,
	fakeChannel,
	FUNDED,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	GROUP,
	KEY,
	rejection
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const CHANNEL = entry.BeignetLightningErrorCode.Channel;
const QUOTE = Buffer.alloc(32, 0x51);

type Destination = ReturnType<typeof decodeAssetFunding>['destination'];
/** The state of a channel funded with the asset, as the engine hands it to the provider. */
const stateOf = (
	local = 50n,
	change: (data: ReturnType<typeof decodeAssetFunding>) => void = () =>
		undefined
): never => {
	const channel = fakeChannel(1, PEER, 'NORMAL', local);
	const data = decodeAssetFunding(channel.info.channelData);
	change(data);
	(channel.state.auxiliaryState as { channelData: Buffer }).channelData =
		encodeAssetFunding(data);
	return channel.state as never;
};
const entryOf = (records?: Map<bigint, Buffer>): never =>
	({ htlcId: 0n, customRecords: records }) as never;
const carrying = (
	assetId: Buffer,
	amount: bigint,
	rfqId: Buffer | undefined = QUOTE
): Map<bigint, Buffer> =>
	lightning.htlcToCustomRecords({ balances: [{ assetId, amount }], rfqId });

describe('the provider the engine asks about an asset channel', () => {
	const provider = new AssetChannelProvider('taprt');

	it('is made for one of the three networks of Taproot Assets, and for no other', () => {
		for (const hrp of ['tapbc', 'taptb', 'taprt'])
			expect(new AssetChannelProvider(hrp).chainParamsHrp).to.equal(hrp);
		for (const hrp of ['tapsb', 'bcrt', ''])
			expect(codeOf(() => new AssetChannelProvider(hrp))).to.equal(CHANNEL);
	});

	describe('the units an HTLC carries', () => {
		it('are none for an HTLC with no asset record, which is a Bitcoin HTLC of the channel', () => {
			expect(provider.getHtlcAmount(stateOf(), entryOf())).to.equal(0n);
			expect(provider.getHtlcAmount(stateOf(), entryOf(new Map()))).to.equal(
				0n
			);
		});

		it('are what its records say, of the asset the channel was funded with', () => {
			expect(
				provider.getHtlcAmount(stateOf(), entryOf(carrying(FUNDED_ASSET, 7n)))
			).to.equal(7n);
			// With or without a quote: what a peer forwards names none.
			expect(
				provider.getHtlcAmount(
					stateOf(),
					entryOf(carrying(FUNDED_ASSET, FUNDED_AMOUNT, undefined))
				)
			).to.equal(FUNDED_AMOUNT);
		});

		it('are refused for an asset the channel does not hold, for no units, and for a quote with no amount', () => {
			const refused = (records: Map<bigint, Buffer>): string | undefined =>
				codeOf(() => provider.validateHtlc(stateOf(), entryOf(records)));
			expect(refused(carrying(Buffer.alloc(32, 0x77), 7n))).to.equal(CHANNEL);
			expect(refused(carrying(FUNDED_ASSET, 0n))).to.equal(CHANNEL);
			expect(
				refused(lightning.htlcToCustomRecords({ balances: [], rfqId: QUOTE }))
			).to.equal(CHANNEL);
			// Its units are read all the same: the engine admits a peer's HTLC
			// that was refused with the units its records say, and fails it
			// back. A throw here would be one that never passes.
			expect(
				provider.getHtlcAmount(
					stateOf(),
					entryOf(carrying(Buffer.alloc(32, 0x77), 7n))
				)
			).to.equal(7n);
			expect(
				provider.getHtlcAmount(
					stateOf(),
					entryOf(lightning.htlcToCustomRecords({ balances: [], rfqId: QUOTE }))
				)
			).to.equal(0n);
			// Records that cannot be read carry none.
			expect(
				provider.getHtlcAmount(
					stateOf(),
					entryOf(new Map([[65536n, Buffer.from('ff', 'hex')]]))
				)
			).to.equal(0n);
		});

		it('are refused under a group key on a channel that has none, and a channel whose assets are not of the group it declares answers nothing', () => {
			// Units named by a key are taken only on a channel of that group.
			expect(
				codeOf(() =>
					provider.validateHtlc(
						stateOf(),
						entryOf(carrying(KEY.subarray(1), 9n))
					)
				)
			).to.equal(CHANNEL);
			// The funded asset is of no group: channel data that declares one
			// is not believed, whatever is asked of it.
			const misdeclared = (): never => {
				const channel = fakeChannel(1, PEER, 'NORMAL', 50n);
				const data = decodeAssetFunding(channel.info.channelData);
				data.channel.groupKey = KEY;
				(channel.state.auxiliaryState as { channelData: Buffer }).channelData =
					Buffer.from(
						encodeAssetFunding({ ...data, channel: { ...data.channel } })
					);
				return channel.state as never;
			};
			expect(
				codeOf(() =>
					provider.validateHtlc(
						misdeclared(),
						entryOf(carrying(KEY.subarray(1), 9n))
					)
				)
			).to.equal(CHANNEL);
			expect(codeOf(() => provider.prepareShutdown(misdeclared()))).to.equal(
				CHANNEL
			);
		});

		it('are refused on a channel with no asset state, while its Bitcoin HTLCs pass', () => {
			const bare = fakeChannel(1, PEER, 'NORMAL', 50n).state;
			delete bare.auxiliaryState;
			expect(provider.getHtlcAmount(bare as never, entryOf())).to.equal(0n);
			expect(
				codeOf(() =>
					provider.validateHtlc(
						bare as never,
						entryOf(carrying(FUNDED_ASSET, 7n))
					)
				)
			).to.equal(CHANNEL);
		});
	});

	describe('a cooperative close', () => {
		const keyed = (destination?: (d: Destination) => void): never =>
			stateOf(50n, (data) => {
				data.destination.scriptKeys = new Map([
					[FUNDED_ASSET.toString('hex'), KEY]
				]);
				destination?.(data.destination);
			});

		it('pays the Bitcoin to the taproot key the channel was opened with, and says where the assets go', () => {
			const shutdown = provider.prepareShutdown(keyed());
			expect(shutdown.scriptPubkey.equals(p2trKey(KEY))).to.equal(true);
			expect(shutdown.scriptPubkey).to.have.length(34);
			expect(shutdown.scriptPubkey.subarray(0, 2).toString('hex')).to.equal(
				'5120'
			);
			expect(shutdown.customRecords.size).to.be.greaterThan(0);
		});

		it('takes the shutdown of a peer that names a key for every asset of the channel and pays to its own key', () => {
			const state = keyed();
			// The peer's keys are its own: none of them is this wallet's.
			const peer = (destination: Destination): void => {
				destination.btcInternalKey = GROUP;
				destination.assetInternalKey = GROUP;
			};
			const shutdown = provider.prepareShutdown(
				keyed((destination) => {
					peer(destination);
					destination.scriptKeys = new Map([
						[FUNDED_ASSET.toString('hex'), GROUP]
					]);
				})
			);
			expect(provider.verifyShutdown(state, shutdown)).to.equal(true);
			// Another script than the one its records give a key for.
			expect(
				provider.verifyShutdown(state, {
					...shutdown,
					scriptPubkey: Buffer.concat([
						Buffer.from('5120', 'hex'),
						Buffer.alloc(32, 9)
					])
				})
			).to.equal(false);
			// No key for the asset the channel holds.
			expect(
				provider.verifyShutdown(
					state,
					provider.prepareShutdown(
						stateOf(50n, (data) => peer(data.destination))
					)
				)
			).to.equal(false);
			// Records that are no shutdown at all.
			expect(
				provider.verifyShutdown(state, {
					scriptPubkey: shutdown.scriptPubkey,
					customRecords: new Map([[65536n, Buffer.from('00', 'hex')]])
				})
			).to.equal(false);
			expect(
				provider.verifyShutdown(state, {
					scriptPubkey: shutdown.scriptPubkey,
					customRecords: new Map()
				})
			).to.equal(false);
		});

		it('adds one asset output for each side that holds units, and refuses a channel with no asset state', () => {
			expect(
				provider.extraCloseOutputScriptLengths(stateOf(50n))
			).to.deep.equal([34, 34]);
			expect(provider.extraCloseOutputScriptLengths(stateOf(0n))).to.deep.equal(
				[34]
			);
			expect(
				provider.extraCloseOutputScriptLengths(stateOf(FUNDED_AMOUNT))
			).to.deep.equal([34]);
			const bare = fakeChannel(1, PEER, 'NORMAL', 50n).state;
			delete bare.auxiliaryState;
			expect(
				codeOf(() => provider.extraCloseOutputScriptLengths(bare as never))
			).to.equal(CHANNEL);
		});
	});
});

describe('confirming the funding of an asset channel', () => {
	/** What the call is given, with every step it may take counted. */
	const rig = (
		snapshot: Record<string, unknown>,
		chain: Record<string, unknown> = {}
	): {
		steps: string[];
		run: () => Promise<unknown>;
	} => {
		const steps: string[] = [];
		const options = {
			controller: {
				get: (): unknown => snapshot,
				confirm: async (): Promise<void> => {
					steps.push('confirm');
				}
			},
			pendingChannelId: Buffer.alloc(32, 1),
			channelId: Buffer.alloc(32, 2),
			freighter: {
				importProof: async (): Promise<void> => {
					steps.push('import');
				}
			},
			recovery: {
				registerFunding: async (): Promise<void> => {
					steps.push('register');
				}
			},
			chain,
			fetchProvenance: async (): Promise<never> => {
				steps.push('provenance');
				throw new Error('not reached');
			}
		};
		return { steps, run: () => confirmAssetFunding(options as never) };
	};
	const output = {
		assetId: FUNDED_ASSET,
		amount: FUNDED_AMOUNT,
		proof: FUNDED
	};

	it('refuses a funding with no negotiation or no proof on record, and does nothing', async () => {
		for (const snapshot of [
			{ fundingOutputs: [output] },
			{ negotiation: {}, fundingOutputs: [] }
		]) {
			const made = rig(snapshot);
			expect(await rejection(made.run())).to.equal(
				entry.BeignetLightningErrorCode.Funding
			);
			expect(made.steps).to.deep.equal([]);
		}
	});

	it('refuses proofs that are not all of one transaction, before the chain is asked', async () => {
		const other = {
			...output,
			proof: {
				...FUNDED,
				anchorTx: {
					...FUNDED.anchorTx,
					lockTime: FUNDED.anchorTx.lockTime + 1
				}
			}
		};
		let asked = 0;
		const made = rig(
			{ negotiation: {}, fundingOutputs: [output, other] },
			{
				waitForConfirmation: async (): Promise<never> => {
					asked++;
					throw new Error('not reached');
				}
			}
		);
		expect(await rejection(made.run())).to.equal(
			entry.BeignetLightningErrorCode.Funding
		);
		expect(asked).to.equal(0);
		expect(made.steps).to.deep.equal([]);
	});

	it('confirms, imports and registers nothing for a block whose header the chain does not vouch for', async () => {
		const waited: unknown[] = [];
		const made = rig(
			{ negotiation: {}, fundingOutputs: [output] },
			{
				waitForConfirmation: async (transaction: unknown): Promise<unknown> => {
					waited.push(transaction);
					return { header: Buffer.alloc(80), height: 101 };
				},
				verifyHeader: async (): Promise<never> => {
					throw Object.assign(new Error('no such header'), {
						code: 'ERR_TEST_HEADER'
					});
				}
			}
		);
		expect(await rejection(made.run())).to.equal('ERR_TEST_HEADER');
		// The peer that did not fund waits on the transaction of the proofs:
		// it holds no signed one.
		expect(waited).to.deep.equal([FUNDED.anchorTx]);
		expect(made.steps).to.deep.equal([]);
	});
});

describe('the asset view of a commitment', () => {
	const views = {
		localCommitments: new Map([[5n, 'ours 5']]),
		remoteCommitments: new Map([[5n, 'theirs 5']]),
		revokedCommitments: new Map([
			[3n, 'theirs 3, revoked'],
			[5n, 'never read']
		])
	};

	it("finds a revoked commitment of the peer among the engine's revoked views", () => {
		// What the engine holds for the revoked commitment it saw on the
		// chain: without it nothing of that commitment can be punished.
		expect(commitmentView(views, 'remote', 3n)).to.equal('theirs 3, revoked');
	});

	it('reads a signed view first, and never a revoked view for a commitment of ours', () => {
		expect(commitmentView(views, 'remote', 5n)).to.equal('theirs 5');
		expect(commitmentView(views, 'local', 5n)).to.equal('ours 5');
		expect(commitmentView(views, 'local', 3n)).to.equal(undefined);
	});

	it('answers nothing for a commitment no view is held of', () => {
		expect(commitmentView(views, 'remote', 4n)).to.equal(undefined);
		expect(
			commitmentView(
				{ localCommitments: new Map(), remoteCommitments: new Map() },
				'remote',
				3n
			)
		).to.equal(undefined);
		expect(commitmentView(undefined, 'remote', 3n)).to.equal(undefined);
	});
});
