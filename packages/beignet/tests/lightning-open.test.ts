import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Psbt } from 'bitcoinjs-lib';
import { asset, lightning, proof } from 'ts-tap';
import * as entry from '../src/lightning';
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
const PEER_ID = ID.toString('hex');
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
	/** How the open of `handedOver` ended: `answered`, or the code it refused with. */
	opening?: Promise<string>;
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
		// The controller answers every wait for a phase the flow reached.
		for (const wait of made.waits.filter((item) =>
			item.targets.includes('committed')
		)) {
			made.waits.splice(made.waits.indexOf(wait), 1);
			wait.resolve();
		}
	};
	// As the controller does: only for a flow the peer began, in any phase
	// short of a confirmed funding.
	funding.endUnfunded = async (_id: Buffer, reason: string): Promise<void> => {
		if (made.flow!.initiator || made.flow!.phase === 'active')
			throw coded(
				lightning.FundingErrorCode.InvalidState,
				'the flow is not ended as unfunded'
			);
		if (made.flow!.givenUp) return;
		made.flow!.givenUp = true;
		over('failed', reason);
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
			// As the engine: unknown for an open it does not hold, as after a
			// restart, and irrevocable once the peer's signature is verified.
			if (!made.channel || !started.node.channels.includes(made.channel))
				throw coded('ASSET_OPEN_UNKNOWN', 'no such opening');
			if (made.channel.state.remoteCommitmentSignature)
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
/**
 * An open run until the engine was handed the funding transaction. The
 * peer has not signed, so the open has not answered: `opening` says how it
 * ends.
 */
const handedOver = async (
	options: { abandon?: boolean; psbt?: string | null } = {}
): Promise<Rig> => {
	const made = rig(options);
	made.opening = made.service.openChannel(made.request).then(
		() => 'answered',
		(error) => String((error as { code?: unknown }).code ?? error)
	);
	await settle();
	await advance(made, 'accepted');
	await advance(made, 'negotiated');
	await settle();
	return made;
};
/** `pending` while the open of `handedOver` has not answered. */
const answer = (made: Rig): Promise<string> =>
	Promise.race([made.opening!, settle().then(() => 'pending')]);
/** The engine takes the peer's signature and says the channel is opening. */
const signedByPeer = async (made: Rig): Promise<void> => {
	made.peerSigns();
	made.node.emit('channel:opening', {
		channelId: made.channel!.info.channelId,
		fundingTxid: Buffer.alloc(32, 7)
	});
	await settle();
};

describe('an open of the Lightning entry, while it runs and after', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it('ends a fresh open and releases its selected coin when funding cannot renew the reservation', async () => {
		const made = startedService([
			{ pubkey: PEER, remoteInit: {}, records: lightning.nativeAssetFeatures() }
		]);
		made.service.close();
		const { wallet } = made;
		const fixture = proof.decodeFile(
			Buffer.from(
				readFileSync(
					join(__dirname, '../../../tests/testdata/proof-file.hex'),
					'utf8'
				).trim(),
				'hex'
			)
		);
		const genesis = proof.decodeProof(fixture.proofs[0].proofBytes);
		const id = asset.assetId(genesis.asset),
			point = proof.proofOutPoint(genesis);
		const anchor =
			Buffer.from(point.hash).reverse().toString('hex') + ':' + point.index;
		const record = {
			assetId: id.toString('hex'),
			scriptKey: genesis.asset.scriptKey.toString('hex'),
			amount: genesis.asset.amount.toString(),
			name: genesis.asset.genesis.tag,
			type: genesis.asset.genesis.type,
			asset: asset.encodeAsset(genesis.asset).toString('hex'),
			anchorOutPoint: anchor,
			anchorKeyDescriptor: {
				pubKey: genesis.inclusionProof.internalKey.toString('hex'),
				family: 212,
				index: 0
			},
			scriptKeyDescriptor: {
				pubKey: genesis.asset.scriptKey.toString('hex'),
				family: 212,
				index: 1
			}
		};
		const coins = wallet.stores.assets;
		await coins.putAsset(record);
		await wallet.stores.proofs.putProofFile(
			record.assetId,
			record.scriptKey,
			proof.encodeFile(proof.newFile(0, [genesis])),
			anchor
		);
		wallet.freighter.verifierContext = (): proof.VerifierContext => ({
			headerVerifier: async (header, height): Promise<void> => {
				expect(height).to.equal(genesis.blockHeight);
				expect(header).to.deep.equal(genesis.blockHeader);
			},
			groupVerifier: async (): Promise<void> => {
				throw new Error('ungrouped fixture');
			}
		});
		wallet.chain.isAnchorUnspent = async (outpoint): Promise<boolean> =>
			outpoint.hash.equals(point.hash) && outpoint.index === point.index;
		const reserve = coins.reserveAssets!.bind(coins);
		const attempts: string[] = [];
		coins.reserveAssets = async (owner, selected, at): Promise<boolean> => {
			attempts.push(owner);
			if (attempts.length === 1) return reserve(owner, selected, at);
			expect((await coins.listAssets())[0].reservedBy).to.equal(owner);
			return false;
		};
		const service = made.host.start(wallet, {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('funding was never proposed');
			}
		});
		const request = {
			pendingChannelId: ID,
			peer: KEY,
			assets: [{ assetId: id, amount: genesis.asset.amount }],
			fundingSatoshis: 100_000n,
			feeRate: 1
		};
		expect(await rejection(service.openChannel(request))).to.equal(
			lightning.FundingErrorCode.Conflict
		);
		expect(attempts).to.deep.equal([
			'funding:' + PEER_ID,
			'funding:' + PEER_ID
		]);
		expect((await coins.listAssets())[0].reservedBy).to.equal(undefined);
		expect(service.channels()).to.be.empty;
		const funding = innards(service)
			.fundingWallet as unknown as lightning.FundingWallet;
		expect(funding.get(ID).stage).to.equal('cancelled');
		expect(
			made.backend.rows.get('tap/ln/tap/channel/v1/because/' + PEER_ID)
		).to.equal(JSON.stringify('FUNDING_FAILED'));
		await service.resume();
		expect(attempts).to.have.length(2);
		expect(made.node.channels).to.be.empty;
		service.close();
	});

	describe('a funding the controller holds confirmed and the wallet does not', () => {
		it('is confirmed by the wallet again on resume, once, with nothing published again', async () => {
			const made = await handedOver();
			// As a confirmation left it whose books failed after the controller
			// had taken it: the controller active, the wallet's flow offered.
			Object.assign(made.channel!.state, {
				channelId: made.channel!.info.channelId,
				fundingTxid: proof.proofOutPoint(FUNDED).hash,
				remoteCommitmentSignature: Buffer.alloc(64, 1)
			});
			made.flow!.commitmentState = Buffer.from('state');
			made.flow!.phase = 'active';
			expect(made.held!.stage).to.equal('offered');
			const confirms: Buffer[] = [];
			innards(made.service).fundingWallet.confirm = async (
				id: Buffer
			): Promise<unknown> => {
				confirms.push(id);
				made.held!.stage = 'confirmed';
				return made.held;
			};
			const published = made.published;
			await made.service.resume();
			await settle();
			expect(confirms).to.deep.equal([ID]);
			expect(made.published).to.equal(published);
			// Confirmed in the books: a repeat drives nothing.
			await made.service.resume();
			await settle();
			expect(confirms).to.deep.equal([ID]);
		});
	});

	describe('the point of no return', () => {
		it('is not this wallet signing: the open has not answered, the engine is shown the transaction without a witness, and nothing is binding', async () => {
			const made = await handedOver();
			expect(await answer(made)).to.equal('pending');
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
			await signedByPeer(made);
			expect(await made.opening).to.equal('answered');
			await settle();
			const before = made.channelEvents().length;
			expect(made.waits.map((wait) => wait.targets)).to.deep.equal([
				['active']
			]);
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
	describe('an open that was answered, and a process that stops', () => {
		const reason = 'the engine dropped the channel open before the peer signed';

		it('answers only once the peer signed and the flow says so in the store', async () => {
			const made = await handedOver();
			expect(await answer(made)).to.equal('pending');
			// The engine has the signature, and the flow does not say so yet.
			made.peerSigns();
			expect(await answer(made)).to.equal('pending');
			expect(made.flow!.commitmentState).to.equal(undefined);
			made.node.emit('channel:opening', {
				channelId: made.channel!.info.channelId,
				fundingTxid: Buffer.alloc(32, 7)
			});
			expect(await made.opening).to.equal('answered');
			expect(made.flow).to.deep.include({ phase: 'committed' });
			expect(made.flow!.commitmentState).to.not.equal(undefined);
			await settle();
			expect(made.published).to.equal(1);
			expect(made.errors).to.deep.equal([]);
		});

		it('refuses, with the open ended and its inputs back, when the engine drops it before the peer signs', async () => {
			const made = await handedOver();
			made.engineDrops();
			await made.service.resume();
			expect(await made.opening).to.equal('ERR_BEIGNET_LN_FUNDING_REJECTED');
			expect(made.cancels).to.deep.equal([reason]);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.published).to.equal(0);
		});

		it('says a peer that does not sign in time, and keeps the open for the next look', async () => {
			const made = await handedOver();
			expect(
				made.waits.map((wait) => wait.targets.includes('committed'))
			).to.deep.equal([true]);
			made.waits
				.shift()!
				.reject(
					coded(
						lightning.FundingErrorCode.Expired,
						'timed out waiting for funding phase'
					)
				);
			expect(await made.opening).to.equal('ERR_BEIGNET_LN_TIMEOUT');
			await settle();
			expect(made.cancels).to.deep.equal([]);
			expect(made.held!.stage).to.equal('offered');
			// The peer signs after all: the open goes on.
			await signedByPeer(made);
			expect(made.flow).to.deep.include({ phase: 'committed' });
			expect(made.service.channels()[0]).to.deep.include({
				signed: true,
				engine: 'held'
			});
		});

		type Boundary =
			| 'awaiting-ack'
			| 'accepted'
			| 'negotiated'
			| 'funding-created'
			| 'signed'
			| 'committed';
		/** What a process that stopped left behind: the store, and what the engine keeps. */
		interface Left {
			rows: Map<string, string>;
			flow?: FlowRow;
			held?: Rig['held'];
			channel?: FakeChannel;
			answered: string;
		}
		/** An open run up to the write that begins a phase, and stopped there. */
		const stoppedAt = async (boundary: Boundary): Promise<Left> => {
			const made = rig({ abandon: true });
			made.opening = made.service.openChannel(made.request).then(
				() => 'answered',
				(error) => String((error as { code?: unknown }).code ?? error)
			);
			await settle();
			const steps: Record<
				Exclude<Boundary, 'awaiting-ack'>,
				() => Promise<void>
			> = {
				accepted: () => advance(made, 'accepted'),
				negotiated: async () => {
					// The wallet has not signed yet.
					made.signing = new Promise(() => undefined);
					await advance(made, 'negotiated');
				},
				'funding-created': async () => {
					made.signing = undefined;
					await advance(made, 'negotiated');
				},
				signed: async () => made.peerSigns(),
				committed: async () => {
					made.node.emit('channel:opening', {
						channelId: made.channel!.info.channelId,
						fundingTxid: Buffer.alloc(32, 7)
					});
					await settle();
				}
			};
			const order: Boundary[] = [
				'awaiting-ack',
				'accepted',
				'negotiated',
				'funding-created',
				'signed',
				'committed'
			];
			for (const step of order.slice(1, order.indexOf(boundary) + 1)) {
				// A wallet that signs passes the boundary before it.
				if (step === 'negotiated' && boundary !== 'negotiated') continue;
				await steps[step as Exclude<Boundary, 'awaiting-ack'>]();
			}
			expect(made.flow!.phase).to.equal(
				boundary === 'signed' ? 'funding-created' : boundary
			);
			return {
				rows: new Map(made.backend.rows),
				flow: { ...made.flow! },
				held: { ...made.held! },
				channel: made.channel,
				answered: await answer(made)
			};
		};
		/** A new process over what the stopped one left. */
		const restarted = (left: Left): Rig => {
			const made = rig({ abandon: true });
			for (const [key, value] of left.rows) made.backend.rows.set(key, value);
			made.flow = left.flow && { ...left.flow };
			made.held = left.held && { ...left.held };
			// The engine keeps a channel from the peer's signature on, and
			// nothing of an open before it.
			if (left.channel?.state.remoteCommitmentSignature) {
				made.channel = left.channel;
				made.node.channels.push(left.channel);
			}
			return made;
		};

		for (const [boundary, answered, outcome] of [
			['awaiting-ack', 'pending', 'waits'],
			['accepted', 'pending', 'asked again'],
			['negotiated', 'pending', 'ended'],
			['funding-created', 'pending', 'ended'],
			['signed', 'pending', 'carried on'],
			['committed', 'answered', 'carried on']
		] as const)
			it(`finds an open stopped at ${boundary} again: ${outcome}, and ${answered === 'answered' ? 'it had answered' : 'it had not answered'}`, async () => {
				const left = await stoppedAt(boundary);
				expect(left.answered).to.equal(answered);
				const made = restarted(left);
				await made.service.resume();
				await settle();
				// Never nothing: the open is on the list, going on or ended.
				const views = made.service.channels();
				expect(views).to.have.length(1);
				if (outcome === 'ended') {
					expect(made.cancels).to.deep.equal([reason]);
					expect(made.held!.stage).to.equal('cancelled');
					expect(views[0]).to.deep.include({
						phase: 'failed',
						error: reason,
						signed: false,
						engine: 'absent'
					});
					expect(views[0].fundingReservation).to.equal(undefined);
					expect(
						made
							.channelEvents()
							.filter((event) => 'error' in event && event.error === reason)
					).to.have.length(1);
					expect(made.published).to.equal(0);
					return;
				}
				expect(made.cancels).to.deep.equal([]);
				expect(views[0].fundingReservation).to.be.a('string');
				expect(views[0].phase).to.not.equal('failed');
				if (outcome === 'waits') {
					expect(views[0]).to.deep.include({ phase: 'awaiting-ack' });
					expect(made.opened).to.deep.equal([]);
				} else if (outcome === 'asked again') {
					// The engine is asked for the channel once more.
					expect(made.opened).to.have.length(1);
				} else {
					expect(views[0]).to.deep.include({ signed: true, engine: 'held' });
					expect(made.flow!.commitmentState).to.not.equal(undefined);
					expect(made.published).to.be.greaterThan(0);
				}
			});
	});

	describe('an open the peer began whose funding never confirmed', () => {
		const SCRIPT = Buffer.from('5120' + '0a'.repeat(32), 'hex');
		/** Where the service keeps its rows in the node's storage. */
		const ROWS = 'tap/ln/tap/channel/v1/';
		const TXID = proof.proofOutPoint(FUNDED).hash;
		const gone =
			'the engine no longer holds the channel, and its funding transaction is in neither the mempool nor the chain';
		type Stands = 'confirmed' | 'unconfirmed' | 'absent';
		interface Proposed extends Rig {
			/** What the chain answers, or an error it fails with. */
			stands: Stands | Error;
			asked: Buffer[];
			keys(prefix: string): string[];
		}
		/** A rig whose flow is one the peer began, in the phase given. */
		const proposed = (phase: string, funded = true, chain = true): Proposed => {
			const made = Object.assign(rig(), {
				stands: 'absent' as Stands | Error,
				asked: [] as Buffer[],
				keys: (prefix: string): string[] =>
					[...made.backend.rows.keys()].filter((key) =>
						key.startsWith(ROWS + prefix)
					)
			}) as Proposed;
			made.flow = {
				terms: {
					peer: KEY,
					pendingChannelId: ID,
					assets: [{ assetId: ASSET, amount: 5n }],
					expiresAt: 5_000n,
					stxo: true,
					spender: true
				},
				initiator: false,
				phase,
				proposalPending: false,
				inputProofs: [FUNDED],
				outputs: [],
				fundingOutputs: funded
					? [
							{
								assetId: asset.assetId(FUNDED.asset),
								amount: FUNDED.asset.amount,
								proof: FUNDED
							}
						]
					: [],
				negotiation: {
					fundingInternalKey: KEY,
					fundingScript: SCRIPT,
					channelData: Buffer.alloc(0)
				},
				...(binding.includes(phase)
					? { commitmentState: Buffer.from('state') }
					: {})
			};
			const { funding } = innards(made.service);
			funding.provenance = (): Map<string, unknown> => new Map();
			funding.groupProvenance = (): unknown[] => [];
			Object.assign(made.wallet.chain, {
				// A funding that is followed is not seen to confirm here.
				waitForConfirmation: (): Promise<never> => new Promise(() => undefined),
				...(chain
					? {
							transactionStatus: async (
								txid: Buffer,
								script: Buffer
							): Promise<Stands> => {
								expect(script.equals(SCRIPT)).to.equal(true);
								made.asked.push(txid);
								if (made.stands instanceof Error) throw made.stands;
								return made.stands;
							}
						}
					: {})
			});
			return made;
		};
		/** The engine holds the channel of the flow, in the state given. */
		const engineHolds = (made: Proposed, state: string): void => {
			const channel = made.channel ?? fakeChannel(1, PEER, state);
			channel.info.temporaryChannelId = ID;
			channel.info.state = state as never;
			Object.assign(channel.state, {
				state,
				temporaryChannelId: ID,
				fundingTxid: TXID,
				remoteCommitmentSignature: Buffer.alloc(64, 1)
			});
			if (!made.channel) made.node.channels.push(channel);
			made.channel = channel;
		};
		/** The engine took the funding and the list has seen the channel. */
		const taken = async (phase = 'committed'): Promise<Proposed> => {
			const made = proposed(phase);
			engineHolds(made, 'AWAITING_FUNDING_CONFIRMED');
			made.node.emit('channel:opening', {
				channelId: made.channel!.info.channelId
			});
			await settle();
			expect(made.keys('last/')).to.have.length(1);
			expect(made.service.channels()).to.have.length(1);
			return made;
		};
		const ended = (made: Proposed, reason: string): void => {
			expect(made.flow).to.deep.include({
				phase: 'failed',
				error: reason,
				givenUp: true
			});
			expect(made.service.channels()).to.deep.equal([]);
			expect(made.keys('last/')).to.deep.equal([]);
			expect(
				made
					.channelEvents()
					.filter((event) => 'error' in event && event.error === reason)
			).to.deep.equal([
				{
					type: 'channel',
					pendingChannelId: ID,
					...(made.node.channels.length
						? { channelId: made.channel!.info.channelId }
						: {}),
					phase: 'failed',
					error: reason
				}
			]);
		};

		it('ends when the engine no longer holds the channel and the funding is in neither the mempool nor the chain: said once with the reason, and off the list', async () => {
			const made = await taken();
			made.engineDrops();
			// Before the look, it is no channel this wallet misses.
			expect(made.service.channels()[0]).to.deep.include({
				engine: 'absent',
				initiator: false
			});
			await made.service.resume();
			await settle();
			expect(made.asked.map((txid) => txid.equals(TXID))).to.deep.equal([true]);
			ended(made, gone);
			expect(made.errors).to.deep.equal([]);
			// Looked at again, and after a restart of the service: nothing more.
			await made.service.resume();
			await settle();
			ended(made, gone);
			expect(made.asked).to.have.length(1);
		});

		it('stays while the chain shows its funding: unconfirmed it is no missing channel, confirmed it is one', async () => {
			const made = await taken();
			made.engineDrops();
			made.stands = 'unconfirmed';
			await made.service.resume();
			await settle();
			expect(made.flow).to.deep.include({ phase: 'committed' });
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.service.channels()).to.have.length(1);
			expect(made.service.channels()[0]).to.deep.include({ engine: 'absent' });
			made.stands = 'confirmed';
			await made.service.resume();
			await settle();
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.service.channels()).to.have.length(1);
			expect(made.service.channels()[0]).to.deep.include({
				engine: 'missing',
				signed: true
			});
			// Said once, as a funding with no channel in the engine.
			expect(made.errors).to.have.length(1);
			expect(String(made.errors[0])).to.contain('no channel in the engine');
		});

		it('ends early when the engine holds the channel as failed and the funding is nowhere, and not while the engine only waits for the peer', async () => {
			const made = await taken();
			engineHolds(made, 'AWAITING_REESTABLISH');
			await made.service.resume();
			await settle();
			expect(made.asked).to.deep.equal([]);
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.service.channels()).to.have.length(1);
			// The peer answered that it does not know the channel.
			engineHolds(made, 'ERRORED');
			made.stands = 'unconfirmed';
			await made.service.resume();
			await settle();
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.service.channels()[0]).to.deep.include({
				engine: 'held',
				state: 'ERRORED'
			});
			made.stands = 'absent';
			await made.service.resume();
			await settle();
			// Off the list, though the engine holds what is left of it until
			// it removes it by itself.
			expect(made.node.channels).to.have.length(1);
			ended(
				made,
				'the peer no longer knows the channel, and its funding transaction is in neither the mempool nor the chain'
			);
			// Nothing of it is noted again, and the engine removing it later
			// changes nothing.
			await made.service.resume();
			made.engineDrops();
			made.node.emit('channel:voided', {
				channelId: made.channel!.info.channelId
			});
			await made.service.resume();
			await settle();
			expect(made.service.channels()).to.deep.equal([]);
			expect(made.keys('last/')).to.deep.equal([]);
		});

		it('ends on the word of the engine that it removed the channel, with no look at the chain', async () => {
			const made = await taken();
			made.stands = new Error('offline');
			made.engineDrops();
			made.node.emit('channel:voided', {
				channelId: made.channel!.info.channelId
			});
			await settle();
			expect(made.asked).to.deep.equal([]);
			ended(
				made,
				'the engine removed the channel: its funding transaction never confirmed'
			);
			expect(made.errors).to.deep.equal([]);
			// A word about a channel that is not on record, or none at all.
			made.node.emit('channel:voided', { channelId: Buffer.alloc(32, 9) });
			made.node.emit('channel:voided', {});
			await settle();
			expect(made.errors).to.deep.equal([]);
		});

		it('ends nothing on a chain that cannot be asked, or that has no such answer to give', async () => {
			const made = await taken();
			made.engineDrops();
			made.stands = new Error('offline');
			await made.service.resume();
			await made.service.resume();
			await settle();
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.service.channels()).to.have.length(1);
			// Said once, not on every look.
			expect(made.errors.map(String)).to.deep.equal(['Error: offline']);
			const blind = proposed('committed', true, false);
			await blind.service.resume();
			await settle();
			expect(blind.flow!.givenUp).to.equal(undefined);
			expect(blind.service.channels()).to.have.length(1);
		});

		it('ends an open the engine dropped before the peer named a funding, and one that ran out, and leaves one the peer has yet to open', async () => {
			const dropped = proposed('negotiated', false);
			await dropped.service.resume();
			await settle();
			expect(dropped.asked).to.deep.equal([]);
			ended(
				dropped,
				'the engine dropped the channel open before the peer funded it'
			);
			const ran = proposed('failed', false);
			ran.flow!.error = 'funding session expired';
			await ran.service.resume();
			await settle();
			ended(ran, 'funding session expired');
			for (const phase of ['receiving', 'accepted']) {
				const waits = proposed(phase, false);
				await waits.service.resume();
				await settle();
				expect(waits.flow!.givenUp).to.equal(undefined);
				expect(waits.service.channels()).to.have.length(1);
				expect(waits.service.channels()[0]).to.deep.include({
					engine: 'absent',
					phase
				});
			}
			// One this wallet turned down, and one this wallet began, are not
			// ended this way.
			const declined = proposed('rejected', false);
			await declined.service.resume();
			await settle();
			expect(declined.flow!.givenUp).to.equal(undefined);
		});

		it('finishes an end that was put on record before the process stopped', async () => {
			const made = proposed('committed');
			made.backend.rows.set(ROWS + 'unfunded/' + ID.toString('hex'), gone);
			await made.service.resume();
			await settle();
			expect(made.asked).to.deep.equal([]);
			expect(made.flow).to.deep.include({
				phase: 'failed',
				error: gone,
				givenUp: true
			});
		});

		it('ends the open a peer lost as it proposes the same inputs again, so the two are not listed side by side', async () => {
			for (const [phase, inputs, reason] of [
				[
					'accepted',
					[FUNDED],
					'the peer proposed a channel from the same inputs again'
				],
				[
					'negotiated',
					[],
					'the engine dropped the channel open before the peer funded it'
				]
			] as const) {
				const made = proposed(phase, false);
				const again = (
					innards(made.service).funding as unknown as {
						options: {
							acceptIncoming: (offered: unknown) => Promise<unknown>;
						};
					}
				).options.acceptIncoming;
				await again({
					peer: KEY,
					pendingChannelId: Buffer.alloc(32, 0x43),
					expiresAt: 5_000n,
					assets: [{ assetId: ASSET, amount: 5n }],
					inputProofs: inputs,
					outputs: [FUNDED.asset]
				}).catch(() => undefined);
				await settle();
				ended(made, reason);
			}
			// A proposal of other inputs leaves one the peer may yet open, and
			// a proposal of another peer leaves all of them.
			const made = proposed('accepted', false);
			const other = (
				innards(made.service).funding as unknown as {
					options: { acceptIncoming: (offered: unknown) => Promise<unknown> };
				}
			).options.acceptIncoming;
			await other({
				peer: Buffer.concat([Buffer.from([3]), Buffer.alloc(32, 8)]),
				pendingChannelId: Buffer.alloc(32, 0x43),
				expiresAt: 5_000n,
				assets: [{ assetId: ASSET, amount: 5n }],
				inputProofs: [FUNDED],
				outputs: [FUNDED.asset]
			}).catch(() => undefined);
			await other({
				peer: KEY,
				pendingChannelId: Buffer.alloc(32, 0x43),
				expiresAt: 5_000n,
				assets: [{ assetId: ASSET, amount: 5n }],
				inputProofs: [],
				outputs: [FUNDED.asset]
			}).catch(() => undefined);
			await settle();
			expect(made.flow!.givenUp).to.equal(undefined);
			expect(made.service.channels()).to.have.length(1);
		});
	});
});

describe('why an open ended, by a reason code of a closed set', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const refusedByThePeer =
		'Remote error: open_channel refused: no asset funding was negotiated for this channel';
	/** The engine's word that the peer answered the channel with an error. */
	const peerError = (made: Rig, channelId: Buffer = ID): void =>
		made.node.emit('node:error', {
			code: 'CHANNEL_ERROR',
			channelId,
			message: refusedByThePeer,
			timestamp: 0
		});

	it('is one of a frozen list the entry exports, and every open that ended carries one, from its words or what was put on record beside them', () => {
		expect(entry.ASSET_OPEN_ENDED_REASONS).to.deep.equal([
			'CANCELLED',
			'PEER_REFUSED',
			'POLICY_REFUSED',
			'PEER_ENDED',
			'TERMS_EXPIRED',
			'INTERRUPTED_BEFORE_SIGNED',
			'ENGINE_DROPPED',
			'NEVER_FUNDED',
			'FUNDING_INVALID',
			'FUNDING_FAILED',
			'FUNDING_CONFLICT'
		]);
		expect(Object.isFrozen(entry.ASSET_OPEN_ENDED_REASONS)).to.equal(true);
		const cases: [boolean, string, string, boolean, string | undefined][] = [
			[true, 'rejected', 'peer rejected asset funding', false, 'PEER_REFUSED'],
			[
				false,
				'rejected',
				'incoming funding policy rejected the proposal',
				false,
				'POLICY_REFUSED'
			],
			[true, 'failed', 'funding session expired', false, 'TERMS_EXPIRED'],
			[false, 'failed', 'funding session expired', false, 'TERMS_EXPIRED'],
			[
				true,
				'failed',
				'the engine dropped the channel open before the peer signed',
				true,
				'INTERRUPTED_BEFORE_SIGNED'
			],
			[
				false,
				'failed',
				'the engine dropped the channel open before the peer funded it',
				true,
				'ENGINE_DROPPED'
			],
			[
				false,
				'failed',
				'the engine removed the channel: its funding transaction never confirmed',
				true,
				'NEVER_FUNDED'
			],
			[
				false,
				'failed',
				'the engine no longer holds the channel, and its funding transaction is in neither the mempool nor the chain',
				true,
				'NEVER_FUNDED'
			],
			[
				false,
				'failed',
				'the peer proposed a channel from the same inputs again',
				true,
				'PEER_ENDED'
			],
			[
				false,
				'failed',
				'input proof does not verify',
				false,
				'FUNDING_INVALID'
			],
			[true, 'failed', 'the wallet has too few coins', true, 'FUNDING_FAILED'],
			[true, 'failed', 'cancelled', true, 'CANCELLED'],
			[true, 'rejected', 'cancelled', false, 'CANCELLED'],
			[true, 'accepted', '', false, undefined],
			[false, 'negotiated', '', false, undefined]
		];
		for (const [initiator, phase, error, givenUp, code] of cases) {
			const made = rig();
			made.flow = {
				terms: { ...made.request, expiresAt: 0n, stxo: true, spender: true },
				initiator,
				phase,
				...(error ? { error } : {}),
				...(givenUp ? { givenUp } : {}),
				fundingOutputs: []
			};
			const [view] = made.service.channels();
			expect(view.reasonCode, `${phase}: ${error}`).to.equal(code);
			if (code)
				expect(entry.ASSET_OPEN_ENDED_REASONS).to.include(view.reasonCode);
		}
		// What was put on record beside other words.
		const made = rig();
		made.flow = {
			terms: { ...made.request, expiresAt: 0n, stxo: true, spender: true },
			initiator: true,
			phase: 'failed',
			error: 'words of the peer',
			givenUp: true,
			fundingOutputs: []
		};
		made.store.transaction((tx) =>
			tx.put('tap/channel/v1/because/' + PEER_ID, JSON.stringify('PEER_ENDED'))
		);
		expect(made.service.channels()[0].reasonCode).to.equal('PEER_ENDED');
	});

	it('names a cancel, a refusal of the peer, a step of this wallet that failed, and an open the engine dropped before the peer signed', async () => {
		const cancelled = rig();
		const opening = rejection(cancelled.service.openChannel(cancelled.request));
		await settle();
		expect(await cancelled.service.cancelChannel(ID)).to.equal(true);
		expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
		expect(cancelled.service.channels()[0]).to.deep.include({
			phase: 'cancelled',
			reasonCode: 'CANCELLED'
		});

		const refused = rig();
		const asked = rejection(refused.service.openChannel(refused.request));
		await settle();
		refused.flow!.phase = 'rejected';
		refused.flow!.error = 'peer rejected asset funding';
		refused.waits.shift()!.reject(rejected('peer rejected asset funding'));
		expect(await asked).to.equal('ERR_BEIGNET_LN_FUNDING_REJECTED');
		expect(refused.service.channels()[0]).to.deep.include({
			phase: 'rejected',
			reasonCode: 'PEER_REFUSED'
		});

		const over = rig();
		innards(over.service).fundingWallet.fund = async (): Promise<never> => {
			throw coded('ERR_WALLET_FEE_ABOVE_LIMIT', 'the fee is above the bound');
		};
		const funding = rejection(over.service.openChannel(over.request));
		await settle();
		await advance(over, 'accepted');
		await advance(over, 'negotiated');
		expect(await funding).to.equal('ERR_BEIGNET_LN_FEE_BOUND');
		expect(over.service.channels()[0]).to.deep.include({
			phase: 'failed',
			error: 'the fee is above the bound',
			reasonCode: 'FUNDING_FAILED'
		});
		expect(
			over.backend.rows.get('tap/ln/tap/channel/v1/because/' + PEER_ID)
		).to.equal(JSON.stringify('FUNDING_FAILED'));

		const dropped = await handedOver();
		dropped.engineDrops();
		await dropped.service.resume();
		expect(await dropped.opening).to.equal('ERR_BEIGNET_LN_FUNDING_REJECTED');
		expect(dropped.service.channels()[0]).to.deep.include({
			phase: 'failed',
			reasonCode: 'INTERRUPTED_BEFORE_SIGNED'
		});
	});

	describe('an open this wallet began whose peer ended its side', () => {
		it('ends as the peer answers the open with an error, before it signed: released, said once, and not asked of the peer again', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			await advance(made, 'accepted');
			expect(made.opened).to.have.length(1);
			// The peer's node refuses the open: the engine forgets it and says why.
			made.engineDrops();
			const before = made.channelEvents().length;
			peerError(made);
			expect(
				await Promise.race([opening, settle().then(() => 'pending')])
			).to.equal('ERR_BEIGNET_LN_FUNDING_REJECTED');
			await settle();
			const reason = `the peer ended its side of the channel open: ${refusedByThePeer}`;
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
			const [view] = made.service.channels();
			expect(view).to.deep.include({
				phase: 'failed',
				signed: false,
				error: reason,
				reasonCode: 'PEER_ENDED'
			});
			expect(view.fundingReservation).to.equal(undefined);
			// The next look does not open the channel with the peer again,
			// and a second error says nothing more.
			await made.service.resume();
			peerError(made);
			await settle();
			expect(made.opened).to.have.length(1);
			expect(made.channelEvents().slice(before)).to.have.length(1);
			expect(made.errors).to.deep.equal([]);
		});

		it('ends on the next look when the engine holds the channel as failed and nobody heard the error, and by the ID the engine gave the channel', async () => {
			const made = await handedOver({ abandon: true });
			// Failed by the peer's error while nothing listened.
			made.channel!.state.state = 'ERRORED';
			await made.service.resume();
			expect(await answer(made)).to.equal('ERR_BEIGNET_LN_FUNDING_REJECTED');
			expect(made.cancels).to.deep.equal([
				'the peer ended its side of the channel open: the engine holds the channel as failed'
			]);
			expect(made.service.channels()[0]).to.deep.include({
				phase: 'failed',
				reasonCode: 'PEER_ENDED'
			});
			expect(made.published).to.equal(0);

			const named = await handedOver({ abandon: true });
			peerError(named, named.channel!.info.channelId);
			expect(await answer(named)).to.equal('ERR_BEIGNET_LN_FUNDING_REJECTED');
			expect(named.service.channels()[0]).to.deep.include({
				reasonCode: 'PEER_ENDED'
			});
		});

		it('ends nothing once the peer signed, nor for an error of this node, an open the peer began or a channel it does not know', async () => {
			const made = await handedOver({ abandon: true });
			made.peerSigns();
			peerError(made);
			made.node.emit('node:error', {
				code: 'CHANNEL_ERROR',
				channelId: ID,
				message: 'Channel state write threw: disk full'
			});
			made.node.emit('node:error', { code: 'CHANNEL_ERROR', message: 'no ID' });
			peerError(made, Buffer.alloc(32, 0x77));
			await settle();
			expect(made.cancels).to.deep.equal([]);
			expect(made.service.channels()[0]).to.not.have.property('reasonCode');

			const theirs = rig();
			theirs.flow = {
				terms: { ...theirs.request, expiresAt: 0n, stxo: true, spender: true },
				initiator: false,
				phase: 'accepted',
				fundingOutputs: []
			};
			peerError(theirs);
			await settle();
			expect(theirs.flow.phase).to.equal('accepted');
		});
	});
});

describe('what the opens with a peer owe it, sent by the service', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it('tells the controller of each new connection of a peer and asks it on every look, so that nothing goes out twice on one connection', async () => {
		const made = await handedOver();
		const calls: string[] = [];
		const { funding } = innards(made.service);
		funding.resume = async (peer: Buffer): Promise<void> => {
			calls.push(`resume ${peer.toString('hex')}`);
		};
		funding.connected = (peer: Buffer): void => {
			calls.push(`connected ${peer.toString('hex')}`);
		};
		// Every look asks the controller, which sends again only what went
		// out on another connection: tapd takes a second copy of a funding
		// message on one connection as an error, and fails the funding.
		await made.service.resume();
		await made.service.resume();
		expect(calls).to.deep.equal([`resume ${PEER}`, `resume ${PEER}`]);
		// A new connection is named to the controller before the peer can be
		// sent anything on it, and what is owed goes out on it.
		made.node.emit('peer:connect', PEER);
		await settle();
		expect(calls.slice(2)).to.deep.equal([
			`connected ${PEER}`,
			`resume ${PEER}`
		]);
		// A peer with no open is named and sent nothing; a word that is not a
		// key changes nothing.
		const other = '02' + 'ab'.repeat(32);
		made.node.emit('peer:connect', other);
		made.node.emit('peer:connect', 'not a key');
		await settle();
		expect(calls.slice(4)).to.deep.equal([`connected ${other}`]);
		// A service that stopped listens no more.
		made.service.close();
		made.node.emit('peer:connect', PEER);
		await settle();
		expect(calls).to.have.length(5);
	});
});
