import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Psbt } from 'bitcoinjs-lib';
import { asset, lightning, proof } from 'ts-tap';
import type { AssetLightningEvent } from '../src/lightning';
import {
	isWitnessProgram,
	unsignedFunding
} from '../src/lightning-funding-form';
import {
	codeOf,
	fakeChannel,
	innards,
	KEY,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const ID = Buffer.alloc(32, 0x42);
const ASSET = Buffer.alloc(32, 0x11);
/** Any transaction: what matters is that the wallet flow holds a signed one. */
const SIGNED: proof.MsgTx = {
	version: 2,
	txIn: [
		{
			prevOut: { hash: Buffer.alloc(32, 9), index: 1 },
			signatureScript: Buffer.alloc(0),
			witness: [Buffer.alloc(64, 1)],
			sequence: 0
		}
	],
	txOut: [
		{ value: 100_000n, pkScript: Buffer.from('5120' + '07'.repeat(32), 'hex') }
	],
	lockTime: 0
};
/** What the input of SIGNED spends: a native witness output. */
const SPENT = Buffer.from('5120' + '09'.repeat(32), 'hex');
/** A PSBT of the wallet for SIGNED, whose input spends `script`. */
const psbtOf = (
	script: Buffer,
	hash: Buffer = SIGNED.txIn[0].prevOut.hash
): string => {
	const psbt = new Psbt();
	psbt.addInput({
		hash: Buffer.from(hash),
		index: SIGNED.txIn[0].prevOut.index,
		sequence: SIGNED.txIn[0].sequence,
		witnessUtxo: { script, value: 200_000 }
	});
	psbt.addOutput({
		script: SIGNED.txOut[0].pkScript,
		value: Number(SIGNED.txOut[0].value)
	});
	return psbt.toBase64();
};
const FUNDED_PSBT = psbtOf(SPENT);
/** SIGNED as the engine is shown it: without a witness. */
const UNSIGNED = proof
	.encodeTx({
		...SIGNED,
		txIn: SIGNED.txIn.map((input) => ({ ...input, witness: [] }))
	})
	.toString('hex');
/** A real proof, for a flow that holds the proofs of what it funded. */
const FUNDED = proof.decodeProof(
	Buffer.from(
		readFileSync(
			join(__dirname, '../../../tests/testdata/proof.hex'),
			'utf8'
		).trim(),
		'hex'
	)
);
const coded = (code: string, message: string): Error =>
	Object.assign(new Error(message), { code });
const rejected = (message: string): Error =>
	coded(lightning.FundingErrorCode.Rejected, message);
const expired = (): Error =>
	coded(lightning.FundingErrorCode.Expired, 'funding session expired');

interface Wait {
	targets: readonly string[];
	resolve: () => void;
	reject: (error: Error) => void;
}
type FlowRow = Record<string, unknown> & {
	phase: string;
	error?: string;
	givenUp?: boolean;
	commitmentState?: Buffer;
};
/**
 * The funding controller and wallet of a service, stood in for: each keeps
 * one flow, moved by the test as a peer and a chain would move it. The
 * engine is the fake node, which holds an open as the engine does: without
 * the peer's signature until `peerSigns`, and dropped on request only when
 * `abandon` says it can be.
 */
interface Rig extends Started {
	flow?: FlowRow;
	held?: Record<string, unknown> & {
		stage: string;
		signedAnchor?: proof.MsgTx;
	};
	waits: Wait[];
	cancels: string[];
	funds: number;
	opened: unknown[][];
	/** Every transaction the engine was handed, as it was handed it. */
	handed: string[];
	/** The options each hand-over came with. */
	handedOptions: ({ prevoutScripts?: Buffer[] } | undefined)[];
	/** The PSBT the wallet says the funding was signed from, when it gives one. */
	psbt?: string;
	/** Every time the funding was published from here. */
	published: number;
	channel?: FakeChannel;
	/** Held while the wallet signs, as its flow lock holds a cancel back. */
	signing?: Promise<void>;
	request: {
		pendingChannelId: Buffer;
		peer: Buffer;
		assets: { assetId: Buffer; amount: bigint }[];
		fundingSatoshis: bigint;
		feeRate: number;
	};
	channelEvents(): AssetLightningEvent[];
	/** The engine takes the peer's `funding_signed`. */
	peerSigns(): void;
	/** The engine drops the open by itself, as when the peer disconnects. */
	engineDrops(): void;
}

const binding = ['committed', 'broadcasting', 'broadcast', 'active'];

const rig = (
	options: { abandon?: boolean; psbt?: string | null } = {}
): Rig => {
	const started = startedService([
		{ pubkey: PEER, remoteInit: {}, records: lightning.nativeAssetFeatures() }
	]);
	const { funding, fundingWallet } = innards(started.service);
	const made: Rig = {
		...started,
		waits: [],
		cancels: [],
		funds: 0,
		opened: [],
		handed: [],
		handedOptions: [],
		published: 0,
		request: {
			pendingChannelId: ID,
			peer: KEY,
			assets: [{ assetId: ASSET, amount: 5n }],
			fundingSatoshis: 100_000n,
			feeRate: 2
		},
		channelEvents: () =>
			started.events.filter((event) => event.type === 'channel'),
		peerSigns: (): void => {
			Object.assign(made.channel!.state, {
				remoteCommitmentSignature: Buffer.alloc(64, 1)
			});
		},
		engineDrops: (): void => {
			started.node.channels.splice(
				started.node.channels.indexOf(made.channel!),
				1
			);
		}
	};
	const committed = (): boolean =>
		!!made.flow?.commitmentState || binding.includes(made.flow?.phase ?? '');
	const over = (phase: string, reason: string): void => {
		if (!['rejected', 'failed'].includes(made.flow!.phase)) {
			made.flow!.phase = phase;
			made.flow!.error = reason;
		}
		// The controller fails every wait on a flow that ends.
		for (const wait of made.waits.splice(0))
			wait.reject(rejected(made.flow!.error ?? reason));
	};
	funding.list = (): unknown[] => (made.flow ? [made.flow] : []);
	funding.get = (): unknown => made.flow;
	funding.committed = committed;
	funding.waitForPhase = (
		_id: Buffer,
		targets: readonly string[]
	): Promise<void> =>
		new Promise<void>((resolve, reject) =>
			made.waits.push({ targets, resolve, reject })
		);
	funding.reject = async (_id: Buffer, reason: string): Promise<void> =>
		over('rejected', reason);
	funding.giveUp = async (_id: Buffer, reason: string): Promise<void> => {
		if (made.flow!.givenUp) return;
		if (committed())
			throw coded(
				lightning.FundingErrorCode.InvalidState,
				'the peer committed to this funding: it can no longer be given up'
			);
		made.flow!.givenUp = true;
		over('failed', reason);
	};
	funding.markPeerCommitted = async (): Promise<void> => {
		if (made.flow!.givenUp) throw new Error('the funding was given up');
		made.flow!.commitmentState = Buffer.from('state');
		made.flow!.phase = 'committed';
		made.flow!.error = undefined;
	};
	// As the controller does: nothing is published before the peer committed.
	funding.broadcast = async (): Promise<void> => {
		if (!committed() || made.flow!.givenUp)
			throw coded(
				lightning.FundingErrorCode.InvalidState,
				'funding cannot broadcast before peer commitment persistence'
			);
		made.published++;
	};
	funding.resume = async (): Promise<void> => undefined;
	fundingWallet.list = (): unknown[] => (made.held ? [made.held] : []);
	// What the wallet gives a backup to rebuild the funding's change from.
	fundingWallet.changeRecord = (): unknown =>
		made.held?.signedAnchor
			? {
					version: 1,
					pendingChannelId: ID.toString('hex'),
					fundingTxid: Buffer.from(proof.txid(SIGNED))
						.reverse()
						.toString('hex'),
					stxo: true,
					template: '{}',
					packets: []
				}
			: undefined;
	fundingWallet.prepare = async (request: {
		terms: Record<string, unknown>;
	}): Promise<unknown> => {
		made.held = {
			...request,
			stage: 'proposed',
			inputs: [{ assetId: ASSET.toString('hex'), amount: '5' }],
			packets: []
		};
		made.flow = {
			terms: request.terms,
			initiator: true,
			phase: 'awaiting-ack',
			fundingRoot: Buffer.alloc(32, 5),
			fundingOutputs: []
		};
		return made.held;
	};
	// As the wallet does: under the flow's lock, and allowed until the peer's
	// commitment is on record, whatever was signed here.
	fundingWallet.cancel = async (
		_id: Buffer,
		reason = 'cancelled'
	): Promise<unknown> => {
		made.cancels.push(reason);
		await made.signing;
		if (made.held!.stage === 'cancelled') return made.held;
		if (made.flow ? committed() : !!made.held!.signedAnchor)
			throw coded(
				lightning.FundingErrorCode.InvalidState,
				'its inputs must remain reserved until chain resolution'
			);
		if (made.flow)
			await (funding.giveUp as (...a: unknown[]) => unknown)(ID, reason);
		made.held!.stage = 'cancelled';
		return made.held;
	};
	// A funding that confirms is not followed further here.
	fundingWallet.confirm = (): Promise<never> => new Promise(() => undefined);
	fundingWallet.fund = async (): Promise<unknown> => {
		made.funds++;
		await made.signing;
		made.held!.signedAnchor = SIGNED;
		// The wallet's PSBT of it, unless the test takes it away.
		if (options.psbt !== null) made.held!.psbt = options.psbt ?? FUNDED_PSBT;
		made.held!.stage = 'offered';
		made.flow!.phase = 'funding-created';
		made.flow!.fundingOutputs = [
			{
				assetId: asset.assetId(FUNDED.asset),
				amount: FUNDED.asset.amount,
				proof: FUNDED
			}
		];
		return made.held;
	};
	started.node.openAuxiliaryChannel = (...args: unknown[]): void => {
		made.opened.push(args);
		const channel = fakeChannel(1, PEER, 'SENT_OPEN');
		channel.info.temporaryChannelId = ID;
		// Nothing funds it yet, and the peer has signed nothing.
		Object.assign(channel.state, {
			temporaryChannelId: ID,
			fundingTxid: undefined,
			remoteCommitmentSignature: undefined
		});
		made.channel = channel;
		started.node.channels.push(channel);
	};
	started.node.fundAuxiliaryChannel = (
		_peer: string,
		_id: Buffer,
		txHex: string,
		_index?: number,
		_data?: Buffer,
		given?: { prevoutScripts?: Buffer[] }
	): Buffer => {
		made.handed.push(txHex);
		made.handedOptions.push(given);
		Object.assign(made.channel!.state, {
			state: 'SENT_FUNDING_CREATED',
			fundingTxid: Buffer.alloc(32, 7)
		});
		return made.channel!.info.channelId;
	};
	if (options.abandon)
		started.node.abandonAuxiliaryOpen = (): void => {
			// As the engine: irrevocable once the peer's signature is verified.
			if (made.channel!.state.remoteCommitmentSignature)
				throw coded('ASSET_OPEN_IRREVOCABLE', 'the peer has signed');
			made.engineDrops();
		};
	return made;
};
/** Lets the open run up to its next wait. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
/** The peer answers: the wait at the front resolves in the phase given. */
const advance = async (made: Rig, phase: string): Promise<void> => {
	made.flow!.phase = phase;
	made.waits.shift()!.resolve();
	await settle();
};
/** An open run until the engine was handed the funding transaction. */
const handedOver = async (
	options: { abandon?: boolean; psbt?: string | null } = {}
): Promise<Rig> => {
	const made = rig(options);
	const opening = made.service.openChannel(made.request);
	await settle();
	await advance(made, 'accepted');
	await advance(made, 'negotiated');
	await opening;
	await settle();
	return made;
};

describe('an open of the Lightning entry, while it runs and after', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	describe('the point of no return', () => {
		it('is not this wallet signing: the open resolves, the engine is shown the transaction without a witness, and nothing is binding', async () => {
			const made = await handedOver();
			expect(made.handed).to.deep.equal([UNSIGNED]);
			expect(made.handedOptions).to.deep.equal([{ prevoutScripts: [SPENT] }]);
			const [view, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({
				phase: 'funding-created',
				engine: 'held',
				signed: false,
				committed: false,
				confirmed: false
			});
			expect(view.fundingTxid).to.be.a('string');
			// Nothing is published from here before the peer signs.
			await made.service.resume();
			await settle();
			expect(made.published).to.equal(0);
			expect(made.flow!.commitmentState).to.equal(undefined);
			expect(await rejection(made.service.rebroadcastFunding(ID))).to.be.a(
				'string'
			);
			expect(made.published).to.equal(0);
		});

		it('shows the engine the transaction without a witness, with the script each input spends, and publishes it from here once the engine says the peer signed', async () => {
			const made = await handedOver();
			// No witness of the funding transaction is with the engine.
			const unsigned = {
				...SIGNED,
				txIn: SIGNED.txIn.map((input) => ({ ...input, witness: [] }))
			};
			expect(made.handed).to.deep.equal([
				proof.encodeTx(unsigned).toString('hex')
			]);
			expect(made.handedOptions).to.deep.equal([{ prevoutScripts: [SPENT] }]);
			expect(proof.txid(unsigned).equals(proof.txid(SIGNED))).to.equal(true);
			// Before the engine says so, nothing is published.
			await made.service.resume();
			await settle();
			expect(made.published).to.equal(0);
			made.peerSigns();
			const said = {
				channelId: made.channel!.info.channelId,
				temporaryChannelId: ID,
				peerPubkey: PEER,
				fundingTxid: Buffer.alloc(32, 7),
				fundingOutputIndex: 0
			};
			made.node.hooks!.onFundingSigned!(said);
			await settle();
			// On record, and published by this wallet: the engine keeps and
			// publishes nothing of a transaction it was shown unsigned.
			expect(made.flow!.commitmentState).to.not.equal(undefined);
			expect(made.published).to.equal(1);
			expect(made.service.channels()[0]).to.deep.include({ signed: true });
			// Said again, as after a restart: nothing is done twice.
			made.flow!.phase = 'broadcast';
			made.node.hooks!.onFundingSigned!(said);
			await settle();
			expect(made.published).to.equal(1);
			expect(made.errors).to.deep.equal([]);
		});

		it('refuses an open whose funding has an input that is no native witness spend: the engine is handed nothing, and what was set aside is released', async () => {
			const legacy = Buffer.from('76a914' + '09'.repeat(20) + '88ac', 'hex');
			const wrapped = Buffer.from('a914' + '09'.repeat(20) + '87', 'hex');
			for (const psbt of [
				// No PSBT, one that cannot be read, one of other inputs.
				null,
				'not a psbt',
				psbtOf(SPENT, Buffer.alloc(32, 0x44)),
				// A legacy coin, and a witness program wrapped in a script hash.
				psbtOf(legacy),
				psbtOf(wrapped)
			]) {
				const made = rig({ psbt });
				const opening = rejection(made.service.openChannel(made.request));
				await settle();
				await advance(made, 'accepted');
				await advance(made, 'negotiated');
				expect(await opening).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
				await settle();
				// Never the signed transaction, in no form.
				expect(made.handed).to.deep.equal([]);
				expect(made.published).to.equal(0);
				expect(made.cancels).to.have.length(1);
				expect(made.held!.stage).to.equal('cancelled');
				expect(made.service.channels()[0].fundingReservation).to.equal(
					undefined
				);
			}
		});

		it('has the funding wallet refuse such a funding before it is signed or offered to the peer', () => {
			const made = rig();
			const check = (
				innards(made.service).fundingWallet as unknown as {
					cfg: { checkFunded: (funded: unknown) => void };
				}
			).cfg.checkFunded;
			const template = { tx: SIGNED };
			expect(() => check({ psbt: FUNDED_PSBT, template })).to.not.throw();
			for (const psbt of [
				undefined,
				'not a psbt',
				psbtOf(Buffer.from('76a914' + '09'.repeat(20) + '88ac', 'hex')),
				psbtOf(Buffer.from('a914' + '09'.repeat(20) + '87', 'hex'))
			])
				expect(codeOf(() => check({ psbt, template }))).to.equal(
					'ERR_BEIGNET_LN_FUNDING_INPUTS'
				);
		});

		it('takes only a native witness program as what a funding input spends, and no signature script on an input', () => {
			const script = (text: string): Buffer => Buffer.from(text, 'hex');
			for (const yes of [
				'0014' + '09'.repeat(20),
				'0020' + '09'.repeat(32),
				'5120' + '09'.repeat(32)
			])
				expect(isWitnessProgram(script(yes)), yes).to.equal(true);
			for (const no of [
				'',
				'00',
				'76a914' + '09'.repeat(20) + '88ac',
				'a914' + '09'.repeat(20) + '87',
				// Version 0 takes 20 or 32 bytes only.
				'0015' + '09'.repeat(21),
				// A push that is not the whole of the rest.
				'5120' + '09'.repeat(31),
				'6a20' + '09'.repeat(32)
			])
				expect(isWitnessProgram(script(no)), no).to.equal(false);
			const shown = unsignedFunding(SIGNED, FUNDED_PSBT);
			expect(shown.transaction.toString('hex')).to.equal(UNSIGNED);
			expect(shown.prevoutScripts).to.deep.equal([SPENT]);
			expect(
				codeOf(() =>
					unsignedFunding(
						{
							...SIGNED,
							txIn: [{ ...SIGNED.txIn[0], signatureScript: script('00') }]
						},
						FUNDED_PSBT
					)
				)
			).to.equal('ERR_BEIGNET_LN_FUNDING_INPUTS');
		});

		it('is the engine holding the signature of the peer: from then on the open is signed and stays', async () => {
			const made = await handedOver({ abandon: true });
			made.peerSigns();
			// Before the next look puts it on record with the flow.
			expect(made.flow!.commitmentState).to.equal(undefined);
			expect(made.service.channels()[0]).to.deep.include({
				signed: true,
				committed: true
			});
			expect(await made.service.cancelChannel(ID)).to.equal(false);
			expect(made.cancels).to.deep.equal([]);
			expect(made.node.channels).to.have.length(1);
			expect(made.held!.stage).to.equal('offered');
			expect(
				made
					.channelEvents()
					.some((event) => 'phase' in event && event.phase === 'cancelled')
			).to.equal(false);
			// The ID is not spent: the open is carried on.
			await made.service.resume();
			await settle();
			expect(made.service.channels()[0]).to.deep.include({ signed: true });
		});

		it('is put on record with the flow as the engine says the channel is opening, so an engine that then loses the channel releases nothing', async () => {
			const made = await handedOver({ abandon: true });
			made.peerSigns();
			made.node.emit('channel:opening', {
				channelId: made.channel!.info.channelId,
				fundingTxid: Buffer.alloc(32, 7)
			});
			await settle();
			expect(made.flow!.commitmentState).to.not.equal(undefined);
			expect(made.flow!.phase).to.equal('committed');
			// The engine loses the channel before any look of the service.
			made.engineDrops();
			await made.service.resume();
			await settle();
			expect(made.cancels).to.deep.equal([]);
			expect(made.held!.stage).to.equal('offered');
			expect(await made.service.cancelChannel(ID)).to.equal(false);
			const [view, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({ signed: true, engine: 'missing' });
			expect(view.fundingReservation).to.be.a('string');
			// A service that was stopped no longer listens.
			made.service.close();
			made.node.emit('channel:opening', {
				channelId: made.channel!.info.channelId
			});
		});

		it('keeps a flow that ended by itself after the peer signed listed as it stands', async () => {
			const made = await handedOver();
			made.peerSigns();
			made.flow!.phase = 'failed';
			made.flow!.error = 'funding session expired';
			await made.service.resume();
			await settle();
			expect(made.cancels).to.deep.equal([]);
			expect(made.held!.stage).to.equal('offered');
			const [view] = made.service.channels();
			expect(view.signed).to.equal(true);
			expect(view.phase).to.not.equal('failed');
			expect(view.fundingReservation).to.be.a('string');
		});
	});

	describe('a cancel before the peer signed', () => {
		it('stops an open the peer has not answered, before the channel is asked for', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			expect(made.waits).to.have.length(1);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			await settle();
			expect(made.cancels).to.deep.equal(['cancelled']);
			expect(made.opened).to.deep.equal([]);
			expect(made.funds).to.equal(0);
			expect(made.flow).to.deep.include({ phase: 'failed', givenUp: true });
			// Said once, by the cancel.
			expect(made.channelEvents()).to.have.length(1);
			expect(made.channelEvents()[0]).to.deep.include({ phase: 'cancelled' });
			// The ID is spent.
			expect(await rejection(made.service.openChannel(made.request))).to.equal(
				'ERR_BEIGNET_LN_CANCELLED'
			);
			expect(made.funds).to.equal(0);
		});

		it('stops an open the engine has sent, before anything is signed', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			await advance(made, 'accepted');
			expect(made.opened).to.have.length(1);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			expect(made.flow).to.deep.include({ phase: 'failed', givenUp: true });
			expect(made.funds).to.equal(0);
			expect(made.held!.stage).to.equal('cancelled');
			// It is listed as given up, not as an open under way.
			const [view] = made.service.channels();
			expect(view).to.deep.include({
				phase: 'cancelled',
				signed: false,
				reserved: 0n
			});
			expect(view.fundingReservation).to.equal(undefined);
		});

		it('stops an open at the step before signing when the cancel lands on a negotiated channel', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			await advance(made, 'accepted');
			made.flow!.phase = 'negotiated';
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			made.waits.shift()?.resolve();
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			expect(made.funds).to.equal(0);
			expect(made.service.channels()[0].phase).to.equal('cancelled');
			// A later look does not sign it either.
			await made.service.resume();
			await settle();
			expect(made.funds).to.equal(0);
			expect(made.handed).to.deep.equal([]);
		});

		it('lets an open that ended be dropped from the list by its pending ID, and not one under way', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			expect(made.service.channels()).to.have.length(1);
			expect(made.service.forgetChannel(ID)).to.equal(false);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			await opening;
			// Listed as cancelled, whatever phase the cancel found it in.
			const [ended, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(ended).to.deep.include({ phase: 'cancelled', signed: false });
			expect(made.service.forgetChannel(Buffer.alloc(32, 1))).to.equal(false);
			expect(made.service.forgetChannel(ID)).to.equal(true);
			expect(made.service.channels()).to.deep.equal([]);
			expect(made.service.forgetChannel(ID)).to.equal(false);
		});

		it('lets an open that ended be dropped from the list by nothing but its end, and lists the cancel as one', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			await opening;
			const [ended, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			// Whatever phase the cancel found it in, the list says cancelled.
			expect(ended).to.deep.include({ phase: 'cancelled', signed: false });
			// And it still does after a restart, from the flow's own record.
			expect(made.flow).to.deep.include({ givenUp: true, error: 'cancelled' });
		});

		it('wins over a signature of this wallet: signing binds nothing, and the engine is never handed the transaction', async () => {
			const made = rig();
			let signed!: () => void;
			made.signing = new Promise((resolve) => {
				signed = resolve;
			});
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			await advance(made, 'accepted');
			await advance(made, 'negotiated');
			// The wallet is signing. The cancel waits for it, as the flow lock
			// makes it, and finds the funding signed and offered.
			expect(made.funds).to.equal(1);
			const cancelling = made.service.cancelChannel(ID);
			await settle();
			signed();
			expect(await cancelling).to.equal(true);
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			await settle();
			expect(made.held!.signedAnchor).to.equal(SIGNED);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.flow).to.deep.include({ phase: 'failed', givenUp: true });
			expect(made.handed).to.deep.equal([]);
			const [view] = made.service.channels();
			expect(view).to.deep.include({ phase: 'cancelled', signed: false });
			expect(view.fundingReservation).to.equal(undefined);
			expect(
				made
					.channelEvents()
					.filter((event) => 'phase' in event && event.phase === 'cancelled')
			).to.have.length(1);
			// Nothing carries it on.
			await made.service.resume();
			await settle();
			expect(made.handed).to.deep.equal([]);
			expect(made.published).to.equal(0);
		});

		it('makes the engine drop an open it holds the transaction for, then releases', async () => {
			const made = await handedOver({ abandon: true });
			expect(made.node.channels).to.have.length(1);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			// Dropped in the same step, before anything was released.
			expect(made.node.channels).to.deep.equal([]);
			expect(made.cancels).to.deep.equal(['cancelled']);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.flow).to.deep.include({ phase: 'failed', givenUp: true });
			const [view] = made.service.channels();
			expect(view).to.deep.include({
				phase: 'cancelled',
				signed: false,
				engine: 'absent'
			});
			expect(view.fundingReservation).to.equal(undefined);
			// Nothing of it comes back in a later look, and nothing is published.
			await made.service.resume();
			await settle();
			expect(made.published).to.equal(0);
			expect(made.service.channels()).to.have.length(1);
		});

		it('refuses while the engine holds the transaction and cannot be made to drop the open, and releases once it has', async () => {
			const made = await handedOver();
			const before = made.channelEvents().length;
			expect(await made.service.cancelChannel(ID)).to.equal(false);
			// Nothing was released: the engine would publish as the peer signs.
			expect(made.cancels).to.deep.equal([]);
			expect(made.held!.stage).to.equal('offered');
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.channelEvents()).to.have.length(before);
			expect(made.service.channels()[0]).to.deep.include({
				phase: 'funding-created',
				signed: false
			});
			// The engine drops it by itself, as when the peer disconnects.
			made.engineDrops();
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.service.channels()[0]).to.deep.include({
				phase: 'cancelled',
				signed: false
			});
		});

		it('loses to a signature of the peer that is put on record while it waits', async () => {
			const made = await handedOver({ abandon: true });
			// The engine reports the drop, and the flow is committed meanwhile:
			// the wallet refuses, and the open stays.
			made.node.abandonAuxiliaryOpen = (): void => undefined;
			let release!: () => void;
			made.signing = new Promise((resolve) => {
				release = resolve;
			});
			const cancelling = made.service.cancelChannel(ID);
			await settle();
			made.flow!.commitmentState = Buffer.from('state');
			made.flow!.phase = 'committed';
			release();
			expect(await cancelling).to.equal(false);
			expect(made.held!.stage).to.equal('offered');
			expect(made.service.channels()[0]).to.deep.include({ signed: true });
			// The ID is not spent.
			expect(await made.service.cancelChannel(ID)).to.equal(false);
		});
	});

	describe('an open the engine no longer holds', () => {
		it('is ended and released by the next look when the peer never signed', async () => {
			const made = await handedOver();
			const before = made.channelEvents().length;
			made.engineDrops();
			await made.service.resume();
			await settle();
			const reason =
				'the engine dropped the channel open before the peer signed';
			expect(made.cancels).to.deep.equal([reason]);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.flow).to.deep.include({
				phase: 'failed',
				error: reason,
				givenUp: true
			});
			expect(made.channelEvents().slice(before)).to.deep.equal([
				{
					type: 'channel',
					pendingChannelId: ID,
					phase: 'failed',
					error: reason
				}
			]);
			expect(made.published).to.equal(0);
			const [view] = made.service.channels();
			expect(view).to.deep.include({
				phase: 'failed',
				signed: false,
				engine: 'absent',
				error: reason
			});
			expect(view.fundingReservation).to.equal(undefined);
			// Said once.
			await made.service.resume();
			await settle();
			expect(made.channelEvents().slice(before)).to.have.length(1);
			expect(made.errors).to.deep.equal([]);
		});

		it('is never published from here once the peer committed, and stays reserved', async () => {
			const made = await handedOver();
			made.peerSigns();
			await made.service.resume();
			await settle();
			// On record with the flow, and published while the engine holds it.
			expect(made.flow!.commitmentState).to.not.equal(undefined);
			const published = made.published;
			made.flow!.phase = 'broadcast';
			made.engineDrops();
			await made.service.resume();
			await settle();
			await made.service.resume();
			await settle();
			expect(made.published).to.equal(published);
			expect(made.cancels).to.deep.equal([]);
			expect(made.held!.stage).to.equal('offered');
			const [view, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({ signed: true, engine: 'missing' });
			expect(view.fundingReservation).to.be.a('string');
			// Said once, not on every look.
			expect(made.errors.map(String)).to.have.length(1);
			expect(String(made.errors[0])).to.contain('has no channel in the engine');
			expect(await rejection(made.service.rebroadcastFunding(ID))).to.equal(
				'ERR_BEIGNET_LN_FUNDING'
			);
			expect(made.published).to.equal(published);
			expect(await made.service.cancelChannel(ID)).to.equal(false);
		});
	});

	describe('the watcher that follows an open nobody waits on', () => {
		it('says a refusal that comes after the open timed out, and gives the inputs back', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			made.waits.shift()!.reject(expired());
			expect(await opening).to.equal('ERR_BEIGNET_LN_TIMEOUT');
			await settle();
			// Nothing was given up: the peer may still answer.
			expect(made.cancels).to.deep.equal([]);
			expect(made.channelEvents()).to.deep.equal([]);
			expect(made.waits.map((wait) => wait.targets)).to.deep.equal([
				['active']
			]);
			made.flow!.phase = 'rejected';
			made.flow!.error = 'peer said no';
			made.waits.shift()!.reject(rejected('peer said no'));
			await settle();
			expect(made.cancels).to.deep.equal(['peer said no']);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.channelEvents()).to.have.length(1);
			expect(made.channelEvents()[0]).to.deep.include({
				type: 'channel',
				phase: 'rejected',
				error: 'peer said no'
			});
			const [view] = made.service.channels();
			expect(view).to.deep.include({ phase: 'rejected', signed: false });
			expect(view.fundingReservation).to.equal(undefined);
			// A later look says nothing more.
			await made.service.resume();
			await settle();
			expect(made.channelEvents()).to.have.length(1);
			expect(made.cancels).to.have.length(1);
		});

		it('gives nothing up when its own wait only runs out', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			made.waits.shift()!.reject(expired());
			expect(await opening).to.equal('ERR_BEIGNET_LN_TIMEOUT');
			await settle();
			made.waits.shift()!.reject(expired());
			await settle();
			expect(made.cancels).to.deep.equal([]);
			expect(made.channelEvents()).to.deep.equal([]);
			expect(made.errors).to.deep.equal([]);
		});

		it('says when an open becomes a channel', async () => {
			const made = await handedOver();
			const before = made.channelEvents().length;
			expect(made.waits.map((wait) => wait.targets)).to.deep.equal([
				['active']
			]);
			made.peerSigns();
			await advance(made, 'active');
			const events = made.channelEvents();
			expect(events).to.have.length(before + 1);
			expect(events[before]).to.deep.include({ phase: 'active' });
			expect(made.cancels).to.deep.equal([]);
		});

		it('is made up for by the next look when the process was not running', async () => {
			const made = rig();
			// As found after a restart: turned down, with inputs still set aside.
			made.held = {
				terms: { ...made.request, pendingChannelId: ID },
				stage: 'proposed',
				inputs: [],
				packets: []
			};
			made.flow = {
				terms: made.held.terms,
				initiator: true,
				phase: 'rejected',
				error: 'peer said no',
				fundingOutputs: []
			};
			await made.service.resume();
			await settle();
			expect(made.cancels).to.deep.equal(['peer said no']);
			expect(made.channelEvents()).to.have.length(1);
			expect(made.channelEvents()[0]).to.deep.include({
				phase: 'rejected',
				error: 'peer said no'
			});
			await made.service.resume();
			await settle();
			expect(made.channelEvents()).to.have.length(1);
		});
	});

	describe('a funding this wallet signed, in the list', () => {
		const terms = {
			peer: KEY,
			pendingChannelId: ID,
			assets: [{ assetId: ASSET, amount: 5n }],
			decimalDisplay: 2
		};
		const input = (amount: string): object => ({
			assetId: ASSET.toString('hex'),
			amount
		});

		it('is listed from the wallet flow, as past its point of no return, when the flow record is gone', async () => {
			const made = rig();
			made.held = {
				terms,
				stage: 'offered',
				feeRate: 2,
				fundingSatoshis: 100_000n,
				inputs: [input('4'), input('3')],
				packets: [],
				signedAnchor: SIGNED
			};
			const [view, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({
				signed: true,
				phase: 'funding-created',
				engine: 'missing',
				initiator: true,
				committed: false,
				confirmed: false,
				fundingSatoshis: 100_000n,
				localAssetBalance: 5n,
				remoteAssetBalance: 0n,
				decimalDisplay: 2,
				recovery: 'none',
				fundingReservation: 'funding:' + ID.toString('hex'),
				fundingTxid: Buffer.from(proof.txid(SIGNED)).reverse().toString('hex')
			});
			expect(view.pendingChannelId.equals(ID)).to.equal(true);
			expect(view.channelId).to.equal(undefined);
			// What it still holds in the on-chain records, which is more than
			// the channel takes.
			expect(view.fundingInputs).to.deep.equal([
				{ assetId: ASSET, amount: 7n }
			]);
			// Nothing on record says the peer did not commit: it stays.
			expect(made.service.forgetChannel(ID)).to.equal(false);
			expect(await made.service.cancelChannel(ID)).to.equal(false);
			expect(made.cancels).to.deep.equal([]);
		});

		it('is not listed once given up, and with a flow is past the point only when the peer committed', () => {
			const made = rig();
			made.held = { terms, stage: 'cancelled', inputs: [], packets: [] };
			expect(made.service.channels()).to.deep.equal([]);
			made.held = {
				terms,
				stage: 'offered',
				fundingSatoshis: 100_000n,
				inputs: [input('5')],
				packets: [],
				signedAnchor: SIGNED
			};
			for (const phase of ['failed', 'rejected'])
				for (const commitmentState of [undefined, Buffer.alloc(1)]) {
					made.flow = {
						terms,
						initiator: true,
						phase,
						error: 'funding session expired',
						fundingOutputs: [],
						signedAnchor: SIGNED,
						commitmentState
					};
					const [view, ...rest] = made.service.channels();
					expect(rest).to.deep.equal([]);
					// Signing alone is not the point of no return.
					expect(view.signed).to.equal(!!commitmentState);
					expect(view.phase).to.equal(commitmentState ? 'committed' : phase);
					expect(view.engine).to.equal(commitmentState ? 'missing' : 'absent');
					// Reserved in both cases, until the open is released.
					expect(view.fundingReservation).to.be.a('string');
				}
		});
	});
});
