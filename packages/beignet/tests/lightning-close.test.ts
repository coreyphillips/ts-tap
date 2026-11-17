import * as bitcoin from 'bitcoinjs-lib';
import { expect } from 'chai';
import {
	keys,
	proof,
	tapchannel,
	tapchannelmsg as cmsg,
	tapsend,
	TapError
} from 'ts-tap';
import * as entry from '../src/lightning';
import {
	AssetChannelProvider,
	decodeAssetFunding,
	encodeAssetFunding,
	p2trKey
} from '../src/lightning-channel';
import { native } from '../src/lightning-engine';
import type { IAuxiliaryCloseContext } from '../src/lightning-engine';
import {
	fakeChannel,
	FUNDED,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	KEY
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const CLOSE = entry.BeignetLightningErrorCode.Close;
const ASSET = FUNDED_ASSET.toString('hex');
const DUST = 354n;
const pub = (n: number): Buffer =>
	Buffer.from(keys.ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
type Destination = ReturnType<typeof decodeAssetFunding>['destination'];
/** Where this wallet is paid when the channel closes, and where the peer is. */
const OURS: Destination = {
	btcInternalKey: pub(21),
	assetInternalKey: pub(22),
	scriptKeys: new Map([[ASSET, pub(23)]])
};
const THEIRS: Destination = {
	btcInternalKey: pub(31),
	assetInternalKey: pub(32),
	scriptKeys: new Map([[ASSET, pub(33)]])
};
const TRUE_LEAF = { leafVersion: 0xc0, script: Buffer.from([0x51]) };
/**
 * The proof of the fakes as the funding of a channel: its asset sits under
 * the script key every channel funding has, which a commitment spends.
 */
const FUNDING: proof.Proof = {
	...FUNDED,
	asset: { ...FUNDED.asset, scriptKey: tapchannel.channelFundingScriptKey() }
};
/** One side's units, as a commitment allocates them. */
const allocation = (
	type: number,
	amount: bigint,
	index: number,
	key: number
): tapsend.Allocation => {
	const tree = tapchannel.createScriptTree(pub(key), [TRUE_LEAF]);
	return {
		type,
		amount,
		outputIndex: index,
		assetVersion: 1,
		internalKey: tree.internalKey,
		genScriptKey: () => ({
			pubKey: Buffer.concat([Buffer.from([2]), tree.taprootKey.subarray(1)])
		}),
		nonAssetLeaves: tree.leaves,
		btcAmount: 1000n + BigInt(index),
		sortTaprootKeyBytes: tree.taprootKey.subarray(1),
		sortCltv: 0
	};
};
/** The last commitment both sides signed: `local` of the channel's units are this wallet's. */
const commitmentOf = (local: bigint): cmsg.Commitment => {
	const { ToLocal, ToRemote } = tapsend.AllocationType;
	const allocations: tapsend.Allocation[] = [];
	if (local > 0n)
		allocations.push({
			...allocation(ToLocal, local, 0, 3),
			...(local < FUNDED_AMOUNT ? { splitRoot: true } : {})
		});
	if (local < FUNDED_AMOUNT)
		allocations.push(
			allocation(ToRemote, FUNDED_AMOUNT - local, allocations.length, 4)
		);
	return tapchannel.buildCommitment({
		fundingProofs: [FUNDING],
		fundingOutpoint: proof.proofOutPoint(FUNDING),
		allocations,
		chainParamsHrp: 'taprt',
		stxo: true,
		spender: true
	}).commitment;
};
const COMMITMENTS = new Map<bigint, Buffer>();
const signed = (local: bigint): Buffer => {
	const known = COMMITMENTS.get(local);
	if (known) return known;
	const made = cmsg.encodeCommitment(commitmentOf(local));
	COMMITMENTS.set(local, made);
	return made;
};

interface Asked {
	/** Units of the channel that are this wallet's. */
	units?: bigint;
	/** What each side is paid: its balance, less the fee for the one that pays it. */
	localAmount?: bigint;
	remoteAmount?: bigint;
	fee?: bigint;
	/** Whether this wallet opened the channel, and so pays the fee. */
	opener?: boolean;
	localDust?: bigint;
	remoteDust?: bigint;
}
interface Closing {
	provider: AssetChannelProvider;
	/** What the host was told. */
	refused: TapError[];
	state: Record<string, unknown> & {
		auxiliaryState: Record<string, unknown>;
	};
	context: IAuxiliaryCloseContext;
	build(
		change?: Partial<IAuxiliaryCloseContext>
	): ReturnType<AssetChannelProvider['buildClose']>;
}
/** A channel both sides sent their shutdown for, and the close the engine asks about. */
const closing = (asked: Asked = {}): Closing => {
	const units = asked.units ?? 50n;
	const fee = asked.fee ?? 1000n;
	const opener = asked.opener ?? true;
	const localAmount = asked.localAmount ?? 89_000n;
	const remoteAmount = asked.remoteAmount ?? 10_000n;
	const refused: TapError[] = [];
	const provider = new AssetChannelProvider('taprt', {
		onCloseRefused: (error): void => {
			refused.push(error);
		}
	});
	const of = (destination: Destination): ReturnType<typeof fakeChannel> => {
		const channel = fakeChannel(1, PEER, 'NORMAL', units, { proof: FUNDING });
		const data = decodeAssetFunding(channel.info.channelData);
		(channel.state.auxiliaryState as { channelData: Buffer }).channelData =
			encodeAssetFunding({ ...data, destination });
		return channel;
	};
	const channel = of(OURS);
	const state = channel.state as Closing['state'];
	const ours = provider.prepareShutdown(state as never);
	const theirs = provider.prepareShutdown(of(THEIRS).state as never);
	Object.assign(state, {
		role: opener
			? native.channel.ChannelRole.OPENER
			: native.channel.ChannelRole.ACCEPTOR,
		localBalanceMsat: (localAmount + (opener ? fee : 0n)) * 1000n,
		remoteBalanceMsat: (remoteAmount + (opener ? 0n : fee)) * 1000n,
		localShutdownScript: ours.scriptPubkey,
		remoteShutdownScript: theirs.scriptPubkey
	});
	Object.assign(state.auxiliaryState, {
		localCommitments: new Map([
			[state.localCommitmentNumber, { customData: signed(units) }]
		]),
		remoteCommitments: new Map(),
		localShutdownRecords: ours.customRecords,
		remoteShutdownRecords: theirs.customRecords
	});
	const transaction = new bitcoin.Transaction();
	transaction.version = 2;
	transaction.addInput(Buffer.alloc(32, 7), 0);
	const context: IAuxiliaryCloseContext = {
		state: state as never,
		transaction,
		feeSatoshis: fee,
		localAmount,
		remoteAmount,
		localDustLimit: asked.localDust ?? DUST,
		remoteDustLimit: asked.remoteDust ?? DUST
	};
	return {
		provider,
		refused,
		state,
		context,
		build: (change = {}) => provider.buildClose({ ...context, ...change })
	};
};
/** The refusal of a call, or nothing when it answered. */
const refusal = (
	call: () => unknown
): { code?: string; reason?: unknown; permanent?: unknown } | undefined => {
	try {
		call();
	} catch (error) {
		const details = (error as TapError).details ?? {};
		return {
			code: (error as TapError).code,
			reason: details.reason,
			permanent: details.permanent
		};
	}
	return undefined;
};
const OUR_SCRIPT = p2trKey(OURS.btcInternalKey);
const THEIR_SCRIPT = p2trKey(THEIRS.btcInternalKey);
/** The outputs of one side as `value:kind`, in the order of the transaction. */
const paid = (
	close: ReturnType<AssetChannelProvider['buildClose']>,
	side: 'local' | 'remote'
): string[] =>
	close
		.outputs!.filter((output) => output.side === side)
		.map((output) => `${output.value}:${output.asset ? 'asset' : 'bitcoin'}`)
		.sort();

describe('the cooperative close the provider lays out', () => {
	it('lays out the whole transaction from the balances and the two shutdowns, every output taproot, and reads nothing of the indexes it is handed', () => {
		const made = closing();
		const close = made.build();
		// The asset output of each side holds upstream's 1000 satoshis, and
		// the rest of its balance is paid to its own key.
		expect(paid(close, 'local')).to.deep.equal(['1000:asset', '88000:bitcoin']);
		expect(paid(close, 'remote')).to.deep.equal(['1000:asset', '9000:bitcoin']);
		for (const output of close.outputs!) {
			expect(output.script).to.have.length(34);
			expect(output.script.subarray(0, 2).toString('hex')).to.equal('5120');
			if (!output.asset)
				expect(
					output.script.equals(
						output.side === 'local' ? OUR_SCRIPT : THEIR_SCRIPT
					)
				).to.equal(true);
		}
		expect(close.outputScripts.size).to.equal(4);
		// The engine's own transaction, with a P2WPKH payout for each side
		// and its indexes the wrong way round, changes nothing: the answer
		// is not made from it.
		const template = made.context.transaction.clone();
		template.addOutput(
			Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 1)]),
			10_000
		);
		template.addOutput(
			Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 2)]),
			89_000
		);
		const swapped = made.build({
			transaction: template,
			localOutputIndex: 0,
			remoteOutputIndex: 1
		});
		expect(swapped.outputs).to.deep.equal(close.outputs);
		expect(swapped.customData.equals(close.customData)).to.equal(true);
		expect(made.refused).to.deep.equal([]);
	});

	it('refuses amounts that are not the balances of the channel less the fee for one side', () => {
		// The two amounts the wrong way round, as an engine that found the
		// outputs by their scripts would hand them when both are the same.
		const swapped = closing();
		expect(
			refusal(() =>
				swapped.build({ localAmount: 10_000n, remoteAmount: 89_000n })
			)
		).to.deep.equal({ code: CLOSE, reason: 'payout', permanent: true });
		// A satoshi short for this wallet, and a fee nobody pays.
		expect(refusal(() => closing().build({ localAmount: 88_999n }))).to.include(
			{ reason: 'payout' }
		);
		expect(refusal(() => closing().build({ localAmount: 90_000n }))).to.include(
			{ reason: 'payout' }
		);
		expect(refusal(() => closing().build({ feeSatoshis: -1n }))).to.include({
			reason: 'payout'
		});
		expect(swapped.refused).to.have.length(1);
		expect(swapped.refused[0].code).to.equal(CLOSE);
		expect(swapped.refused[0].details).to.include({
			reason: 'payout',
			channelId: Buffer.alloc(32, 1).toString('hex')
		});
		// The side that did not open the channel pays the fee where the
		// engine says it does: one side pays, whichever.
		const acceptor = closing({ opener: false, remoteAmount: 9_000n });
		expect(paid(acceptor.build(), 'local')).to.deep.equal([
			'1000:asset',
			'88000:bitcoin'
		]);
		// Units that are not the channel's balances are no close to sign.
		const stale = closing();
		stale.state.auxiliaryState.localBalance = 49n;
		expect(refusal(() => stale.build())).to.include({ reason: 'payout' });
	});

	it('pays this wallet where the channel was opened to pay it, and refuses a state that names another shutdown for it', () => {
		const made = closing();
		// The peer's shutdown in the place of this wallet's own.
		made.state.auxiliaryState.localShutdownRecords =
			made.state.auxiliaryState.remoteShutdownRecords;
		expect(refusal(() => made.build())).to.deep.equal({
			code: CLOSE,
			reason: 'own-shutdown',
			permanent: true
		});
		// The script on record is not the one of the channel's key.
		const scripted = closing();
		scripted.state.localShutdownScript = THEIR_SCRIPT;
		expect(refusal(() => scripted.build())).to.include({
			reason: 'own-shutdown'
		});
	});

	it('refuses a peer whose shutdown names the script or a key of this wallet, when it is sent and when the close is built', () => {
		const made = closing();
		const state = made.state as never;
		const ours = made.provider.prepareShutdown(state);
		const records = (destination: Destination): ReadonlyMap<bigint, Buffer> => {
			const channel = fakeChannel(2, PEER, 'NORMAL', 50n, { proof: FUNDING });
			const data = decodeAssetFunding(channel.info.channelData);
			(channel.state.auxiliaryState as { channelData: Buffer }).channelData =
				encodeAssetFunding({ ...data, destination });
			return made.provider.prepareShutdown(channel.state as never)
				.customRecords;
		};
		// The peer's own is taken.
		expect(
			made.provider.verifyShutdown(state, {
				scriptPubkey: THEIR_SCRIPT,
				customRecords: records(THEIRS)
			})
		).to.equal(true);
		expect(made.refused).to.deep.equal([]);
		// This wallet's whole shutdown, sent back as the peer's.
		expect(made.provider.verifyShutdown(state, ours)).to.equal(false);
		// Its script with the peer's asset keys beside it.
		expect(
			made.provider.verifyShutdown(state, {
				scriptPubkey: OUR_SCRIPT,
				customRecords: records({
					...THEIRS,
					btcInternalKey: OURS.btcInternalKey
				})
			})
		).to.equal(false);
		// The peer's script, and this wallet's key for the units.
		expect(
			made.provider.verifyShutdown(state, {
				scriptPubkey: THEIR_SCRIPT,
				customRecords: records({ ...THEIRS, scriptKeys: OURS.scriptKeys })
			})
		).to.equal(false);
		expect(
			made.provider.verifyShutdown(state, {
				scriptPubkey: THEIR_SCRIPT,
				customRecords: records({
					...THEIRS,
					assetInternalKey: OURS.assetInternalKey
				})
			})
		).to.equal(false);
		// Said to the host once for the channel, with the code and the reason.
		expect(made.refused).to.have.length(1);
		expect(made.refused[0].code).to.equal(CLOSE);
		expect(made.refused[0].details).to.deep.equal({
			reason: 'peer-shutdown',
			permanent: true,
			channelId: Buffer.alloc(32, 1).toString('hex')
		});
		// A P2WPKH script is no close script of an asset channel.
		expect(
			made.provider.verifyShutdown(state, {
				scriptPubkey: Buffer.concat([
					Buffer.from('0014', 'hex'),
					Buffer.alloc(20, 9)
				]),
				customRecords: records(THEIRS)
			})
		).to.equal(false);
		// A state that holds such a shutdown all the same builds no close.
		const held = closing();
		held.state.auxiliaryState.remoteShutdownRecords =
			held.state.auxiliaryState.localShutdownRecords;
		expect(refusal(() => held.build())).to.deep.equal({
			code: CLOSE,
			reason: 'peer-shutdown',
			permanent: true
		});
		const scripted = closing();
		scripted.state.remoteShutdownScript = OUR_SCRIPT;
		expect(refusal(() => scripted.build())).to.include({
			reason: 'peer-shutdown'
		});
	});

	it('gives a side without units its amount at or above the dust limit and nothing under it', () => {
		// This wallet holds no unit: at nothing, under, at and over the limit.
		for (const [amount, expected] of [
			[0n, []],
			[DUST - 1n, []],
			[DUST, [`${DUST}:bitcoin`]],
			[DUST + 1n, [`${DUST + 1n}:bitcoin`]]
		] as const) {
			const local = closing({ units: 0n, localAmount: amount }).build();
			expect(paid(local, 'local'), `local ${amount}`).to.deep.equal(expected);
			expect(paid(local, 'remote')).to.deep.equal([
				'1000:asset',
				'9000:bitcoin'
			]);
			// The peer holds none.
			const remote = closing({
				units: FUNDED_AMOUNT,
				remoteAmount: amount
			}).build();
			expect(paid(remote, 'remote'), `remote ${amount}`).to.deep.equal(
				expected
			);
			expect(paid(remote, 'local')).to.deep.equal([
				'1000:asset',
				'88000:bitcoin'
			]);
		}
		// A limit under what a taproot output must hold to be relayed does
		// not bring a smaller output: the script's own limit stands.
		for (const [amount, expected] of [
			[329n, []],
			[330n, ['330:bitcoin']]
		] as const) {
			expect(
				paid(
					closing({ units: 0n, localAmount: amount, localDust: 100n }).build(),
					'local'
				),
				`local ${amount} at a limit of 100`
			).to.deep.equal(expected);
			expect(
				paid(
					closing({
						units: FUNDED_AMOUNT,
						remoteAmount: amount,
						remoteDust: 100n
					}).build(),
					'remote'
				),
				`remote ${amount} at a limit of 100`
			).to.deep.equal(expected);
		}
	});

	it('keeps the Bitcoin of a side with units on its asset output when the rest would be dust, and refuses when it cannot hold 330 satoshis', () => {
		for (const [amount, expected] of [
			[330n, ['330:asset']],
			[1000n, ['1000:asset']],
			[1000n + DUST, [`${1000n + DUST}:asset`]],
			[1001n + DUST, ['1000:asset', `${DUST + 1n}:bitcoin`]]
		] as const) {
			expect(
				paid(closing({ localAmount: amount }).build(), 'local'),
				`local ${amount}`
			).to.deep.equal(expected);
			expect(
				paid(closing({ remoteAmount: amount }).build(), 'remote'),
				`remote ${amount}`
			).to.deep.equal(expected);
		}
		// Under 330 satoshis there is no output the units could ride.
		const local = closing({ localAmount: 329n });
		expect(refusal(() => local.build())).to.deep.equal({
			code: CLOSE,
			reason: 'anchor-unfunded',
			permanent: true
		});
		expect(local.refused[0].details).to.include({
			side: 'local',
			satoshis: 329n
		});
		const remote = closing({ remoteAmount: 329n });
		expect(refusal(() => remote.build())).to.include({
			reason: 'anchor-unfunded'
		});
		expect(remote.refused[0].details).to.include({ side: 'remote' });
	});

	it('names the same script and records however often it is asked, in another process and whatever script the engine offers', () => {
		const made = closing();
		const first = made.provider.prepareShutdown(made.state as never);
		expect(first.scriptPubkey.equals(OUR_SCRIPT)).to.equal(true);
		// The row of the channel, read back by a process that knows nothing
		// of the first ask.
		const stored = Buffer.from(
			(made.state.auxiliaryState.channelData as Buffer).toString('hex'),
			'hex'
		);
		const restarted = fakeChannel(1, PEER, 'NORMAL', 50n, { proof: FUNDING })
			.state as {
			auxiliaryState: { channelData: Buffer };
		};
		restarted.auxiliaryState.channelData = stored;
		const again = (
			new AssetChannelProvider('taprt') as unknown as {
				prepareShutdown(
					state: unknown,
					destinationScript?: Buffer,
					signer?: unknown
				): typeof first;
			}
		).prepareShutdown(
			restarted,
			Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 5)]),
			{}
		);
		expect(again.scriptPubkey.equals(first.scriptPubkey)).to.equal(true);
		expect([...again.customRecords]).to.deep.equal([...first.customRecords]);
		// And what was sent stands for the close: the state that holds it
		// builds one.
		expect(paid(made.build(), 'local')).to.deep.equal([
			'1000:asset',
			'88000:bitcoin'
		]);
	});

	it('answers a close it cannot build with a refusal that says whether asking again can help, and tells the host once', () => {
		// HTLCs of the last commitment have not ended: this passes.
		const pending = closing();
		const commitment = cmsg.decodeCommitment(signed(50n));
		(
			pending.state.auxiliaryState.localCommitments as Map<
				bigint,
				{ customData: Buffer }
			>
		).set(pending.state.localCommitmentNumber as bigint, {
			customData: cmsg.encodeCommitment({
				...commitment,
				outgoingHtlcAssets: new Map([[0n, commitment.localAssets]]),
				localAssets: []
			})
		});
		pending.state.auxiliaryState.localBalance = 0n;
		expect(refusal(() => pending.build())).to.deep.equal({
			code: CLOSE,
			reason: 'pending-htlcs',
			permanent: false
		});
		// No signed commitment on record: this does not.
		const bare = closing();
		(
			bare.state.auxiliaryState.localCommitments as Map<bigint, unknown>
		).clear();
		for (let i = 0; i < 3; i++)
			expect(refusal(() => bare.build())).to.deep.equal({
				code: CLOSE,
				reason: 'state',
				permanent: true
			});
		expect(bare.refused).to.have.length(1);
		expect(String(bare.refused[0])).to.include(
			'Missing signed asset close state'
		);
		expect(bare.refused[0].cause).to.be.instanceOf(TapError);
		// A host that throws at what it is told changes nothing.
		const loud = new AssetChannelProvider('taprt', {
			onCloseRefused: (): void => {
				throw new Error('the host is not listening');
			}
		});
		expect(refusal(() => loud.buildClose({ ...bare.context }))).to.include({
			reason: 'state'
		});
	});
});
