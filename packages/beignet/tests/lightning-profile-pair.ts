import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import path from 'path';
import { rfq } from 'ts-tap';
import type {
	UpdateChange,
	UpdateHtlc
} from '../src/lightning-dual-update-types';
import type {
	IAssetUpdateAmount,
	IAuxiliaryChannelConfig,
	IProfileChannelHtlc,
	IProfileChannelInfo
} from '../src/lightning-engine';
import {
	AssetPayments,
	carrierMsat,
	userNodePrice
} from '../src/lightning-payments';
import {
	profileChannelView,
	type AssetProfileChannelView
} from '../src/lightning-profile-view';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import {
	openUpdateWorld,
	PAYMENTS_OPT_IN,
	runRound,
	type UpdateWorld
} from './lightning-dual-update-world';

/**
 * The engine's own form check of the asset side of a payment, from the
 * engine resolved for this run, or undefined on an engine without it.
 */
export const assetPaymentForm = ():
	((payment: unknown, profile: boolean) => unknown) | undefined => {
	try {
		const load = createRequire(__filename);
		const lib = path.dirname(load.resolve('beignet/lightning'));
		const { LightningNode } = load(path.join(lib, 'node/lightning-node.js'));
		const form = LightningNode?.prototype?.assetPaymentForm;
		return typeof form === 'function'
			? (payment, profile): unknown => form.call({}, payment, profile)
			: undefined;
	} catch {
		return undefined;
	}
};

/** The channel a pair stands in for: its carrier, dust limit, terms and opt-in. */
interface PairShape {
	carrierMsat: bigint;
	dustLimitSatoshis: bigint;
	terms?: Partial<UpdateRound['terms']>;
	optIn: Partial<typeof PAYMENTS_OPT_IN>;
}
/**
 * The carrier of a profile HTLC: one satoshi above the world's dust limit
 * of 546, enough for the output's own recovery fee and dust, so the rounds
 * pass hosts without the payments opt-in.
 */
const STAND_IN: PairShape = {
	carrierMsat: 547_000n,
	dustLimitSatoshis: 546n,
	optIn: {}
};
/**
 * The engine's own shape of the profile (#2187 H1b v1.2): both dust limits
 * 354, so the engine's carrier of 355 sat, which pays no claim of its own,
 * rounds at 1,000 sat/kw, and both wallets opted in, so a wallet coin pays
 * each claim.
 */
const ENGINE: PairShape = {
	carrierMsat: carrierMsat(354n),
	dustLimitSatoshis: 354n,
	terms: {
		commitmentFeeratePerKw: 1000,
		localDustLimitSatoshis: 354,
		remoteDustLimitSatoshis: 354
	},
	optIn: PAYMENTS_OPT_IN
};
const { OUTGOING } = native.node.PaymentDirection;
const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;

/** An HTLC as the stand-in keeps it, in the initiator's terms. */
interface PairHtlc {
	id: bigint;
	/** The side that offered it: 0 the initiator, 1 the acceptor. */
	by: 0 | 1;
	paymentHash: Buffer;
	cltvExpiry: number;
	allocations: IAssetUpdateAmount[];
	hostRecord: Buffer;
	onion: Buffer;
	/** For the payee: what its onion declares the HTLC delivers. */
	declaredMsat: bigint;
	bolt11?: string;
}

/** One host of the pair: its payments, over its device's store, and its stand-in node. */
export interface PairHost {
	key: Buffer;
	payments: AssetPayments;
	node: Record<string, unknown>;
	/** The payments this node sent, by payment hash. */
	sent: Map<string, { status: unknown; preimage?: Buffer }>;
}

export interface ProfilePair {
	world: UpdateWorld;
	channelId: Buffer;
	group: Buffer;
	hosts: [PairHost, PairHost];
	/** Each side's view of the channel, as `profileChannel` reads it. */
	views(): [AssetProfileChannelView, AssetProfileChannelView];
	/**
	 * A receive quote of `payer` for `payee`'s invoice of `amount` units of
	 * the group, priced by the payer's `userNodePrice` and kept on both
	 * sides as the RFQ exchange keeps it.
	 */
	quote(payer: 0 | 1, amount: bigint): Buffer;
	/**
	 * Runs the rounds the stand-in owes, each through both hosts' members:
	 * the outbox's adds, then each delivered add's fulfil or fail.
	 * `afterRetain` runs once a side has secured a round, before the stand-in
	 * acknowledges it.
	 */
	flush(afterRetain?: (side: number, round: number) => void): Promise<void>;
	/**
	 * Closes each add of `side` in the outbox before any round carries it,
	 * as the engine closes an add never offered: the add leaves the info,
	 * its id is held, and its payment's record fails. The host is told
	 * 'never-sent' after the close (the engine's setImmediate), and the id
	 * is let go once that call has returned.
	 */
	closeAdds(side: 0 | 1): Promise<void>;
	/**
	 * Stages the outgoing HTLC of a forward `side` answered, as the engine
	 * adds one over the profile: through the engine's own form check, at
	 * the side's next id, declaring `declaredMsat` to its payee. Its end
	 * reaches the payee as any add's, and the forwarder's own end is the
	 * test's to give (`onForwardLegResolved`).
	 */
	forward(
		side: 0 | 1,
		htlc: {
			customRecords: ReadonlyMap<bigint, Buffer>;
			wireAmountMsat: bigint;
			allocations?: readonly IAssetUpdateAmount[];
			hostRecord?: Buffer;
		},
		paymentHash: Buffer,
		declaredMsat: bigint
	): bigint;
	close(): void;
}

const keyOf = (scalar: number): Buffer =>
	Buffer.from(
		ecc.pointFromScalar(
			Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex'),
			true
		)!
	);

/**
 * Two hosts' payments over the two device stores of the update world,
 * joined by a stand-in of the engine's hooks for a channel of the private
 * splice profile. The stand-in's info is the engine's: the acknowledged
 * state's HTLCs, less each peer HTLC this side resolved that no round has
 * carried yet, then this side's outbox adds in id order; the next id is
 * the acknowledged one plus those adds. A round is acknowledged only once
 * both sides have secured it, so the info lags the host's head as the
 * engine's does, and only then are its adds and removals delivered: each
 * add as the incoming context of the engine, each removal as an outcome
 * with allocations and no records or state. Each send passes the engine's
 * own form check, and a closed id is refused at admission until its
 * never-sent has returned. With `engineCarrier` the channel is in the
 * engine's shape (`ENGINE`), else in the stand-in's (`STAND_IN`).
 */
export const openProfilePair = async (
	options: { engineCarrier?: boolean } = {}
): Promise<ProfilePair> => {
	const shape = options.engineCarrier ? ENGINE : STAND_IN;
	const CARRIER = shape.carrierMsat;
	const world = await openUpdateWorld(false, 4, shape.optIn);
	const channelId = Buffer.from(world.opened.attempt, 'hex');
	const scid = Buffer.alloc(8, 0x2b);
	const form = assetPaymentForm();
	const scalars = [1, 2];
	const keys = scalars.map(keyOf) as [Buffer, Buffer];
	let now = 1_000n;
	/** The acknowledged state's HTLCs and the next ids by offerer. */
	const acked: PairHtlc[] = [];
	const next: [bigint, bigint] = [0n, 0n];
	const outbox: [PairHtlc[], PairHtlc[]] = [[], []];
	/** Peer HTLCs each side resolved, with the change it resolved them by. */
	const resolving: [Map<bigint, UpdateChange>, Map<bigint, UpdateChange>] = [
		new Map(),
		new Map()
	];
	/** Ids a closed add took, held until their never-sent returns. */
	const closed: [Set<bigint>, Set<bigint>] = [new Set(), new Set()];
	/** The engine's invoices by payment hash: the preimage the payee settles with. */
	const preimages = new Map<string, Buffer>();
	/** The engine's record of each invoice by payment hash: its string. */
	const invoices = new Map<string, string>();
	let state = 0;
	let digest: Buffer | undefined;

	const listed = (side: 0 | 1, htlc: PairHtlc): IProfileChannelHtlc => ({
		htlcId: htlc.id,
		direction: htlc.by === side ? 'offered' : 'received',
		paymentHash: htlc.paymentHash,
		wireAmountMsat: CARRIER,
		cltvExpiry: htlc.cltvExpiry,
		auxiliaryAmount: htlc.allocations.reduce((sum, a) => sum + a.units, 0n),
		customRecords: new Map(),
		allocations: htlc.allocations,
		...(htlc.hostRecord.length ? { hostRecord: htlc.hostRecord } : {})
	});
	const info = (side: 0 | 1): IProfileChannelInfo => ({
		kind: 'profile',
		channelId,
		temporaryChannelId: channelId,
		peerPubkey: keys[1 - side].toString('hex'),
		state: native.channel.ChannelState.NORMAL,
		channelData: Buffer.alloc(0),
		nextLocalHtlcId: next[side] + BigInt(outbox[side].length),
		localBalanceMsat: 10_000_000n,
		remoteBalanceMsat: 10_000_000n,
		dustLimitSatoshis: shape.dustLimitSatoshis,
		shortChannelId: scid,
		htlcs: [
			...acked
				.filter((htlc) => htlc.by === side || !resolving[side].has(htlc.id))
				.map((htlc) => listed(side, htlc)),
			...outbox[side].map((htlc) => listed(side, htlc))
		]
	});
	const hosts = [0, 1].map((side): PairHost => {
		const s = side as 0 | 1;
		const sent = new Map<string, { status: unknown; preimage?: Buffer }>();
		const payments = new AssetPayments({
			store: world.devices[side].store,
			chainParamsHrp: 'taprt',
			now: (): bigint => now
		});
		const node: Record<string, unknown> = {
			registerRawCustomMessageTypes: (): (() => void) => () => undefined,
			sendRawCustomMessage: (): void => undefined,
			getPeerCustomRecords: (): Map<bigint, Buffer> => new Map(),
			getAuxiliaryChannelInfo: (id: Buffer): unknown =>
				id.equals(channelId) ? info(s) : undefined,
			getAuxiliaryHtlcMode: (): string => 'fixed',
			openAuxiliaryChannel: (): never => {
				throw Error('not in the pair');
			},
			setAuxiliaryFundingData: (): void => undefined,
			fundAuxiliaryChannel: (): never => {
				throw Error('not in the pair');
			},
			getChannelMonitorState: (): undefined => undefined,
			getCurrentBlockHeight: (): number => 100,
			listPeers: (): { pubkey: string }[] => [
				{ pubkey: keys[1 - s].toString('hex') }
			],
			closeChannel: (): never => {
				throw Error('not in the pair');
			},
			forceCloseChannel: (): never => {
				throw Error('not in the pair');
			},
			on: (): void => undefined,
			off: (): void => undefined,
			getNodeId: (): string => keys[s].toString('hex'),
			getNodeInfo: (): { network: string } => ({
				network: native.invoice.Network.REGTEST
			}),
			listChannels: (): { channelId: Buffer; peerPubkey: string }[] => [
				{ channelId, peerPubkey: keys[1 - s].toString('hex') }
			],
			// The engine holds no raw `Channel` for a channel of the profile.
			getRawChannel: (): null => null,
			getInvoice: (): null => null,
			getPayment: (hash: Buffer): unknown => {
				const record = sent.get(hash.toString('hex'));
				return record && { paymentHash: hash, direction: OUTGOING, ...record };
			},
			queryAuxiliaryRoute: (
				_id: Buffer,
				destination: Buffer,
				amountMsat: bigint
			): unknown => ({
				hops: [
					{
						pubkey: destination,
						shortChannelId: scid,
						amountToForwardMsat: amountMsat,
						outgoingCltvValue: 140
					}
				],
				totalFeeMsat: 0n
			}),
			createInvoice: (params: {
				amountMsat: bigint;
				description: string;
				expiry: number;
				minFinalCltvExpiry: number;
				extraRoutingHints: native.invoice.IRoutingHintHop[][];
				assetInvoice: { inParts?: false };
			}): unknown => {
				const preimage = createHash('sha256')
					.update(`preimage ${preimages.size}`)
					.digest();
				const paymentHash = createHash('sha256').update(preimage).digest();
				const paymentSecret = Buffer.alloc(32, 0x5e);
				const { Feature, FeatureFlags } = native.features;
				const featureBits = FeatureFlags.empty();
				featureBits.setCompulsory(Feature.TLV_ONION);
				featureBits.setCompulsory(Feature.PAYMENT_SECRET);
				if (params.assetInvoice.inParts !== false)
					featureBits.setOptional(Feature.BASIC_MPP);
				const bolt11 = native.invoice.encode({
					network: native.invoice.Network.REGTEST,
					amountMsat: params.amountMsat,
					timestamp: Number(now),
					paymentHash,
					paymentSecret,
					description: params.description,
					expiry: params.expiry,
					minFinalCltvExpiry: params.minFinalCltvExpiry,
					routingHints: params.extraRoutingHints,
					featureBits,
					privateKey: Buffer.from(
						scalars[s].toString(16).padStart(64, '0'),
						'hex'
					)
				});
				preimages.set(paymentHash.toString('hex'), preimage);
				invoices.set(paymentHash.toString('hex'), bolt11);
				return { bolt11, paymentHash, paymentSecret };
			},
			// The engine's admission of an add over the profile: its form,
			// its id, and the node's own bound on the HTLCs it offers.
			sendPaymentToRoute: (...args: unknown[]): unknown => {
				const route = args[0] as {
					hops: { amountToForwardMsat: bigint; outgoingCltvValue: number }[];
				};
				const paymentHash = args[1] as Buffer;
				const given = (args[8] as { assetPayment: Record<string, unknown> })
					.assetPayment;
				const payment = (form ? form(given, true) : given) as {
					expectedHtlcId?: bigint;
					allocations: IAssetUpdateAmount[];
					hostRecord?: Buffer;
				};
				const id = next[s] + BigInt(outbox[s].length);
				if (
					payment.expectedHtlcId !== undefined &&
					payment.expectedHtlcId !== id
				)
					throw Object.assign(Error('the circuit moved'), {
						code: 'ASSET_PAYMENT_CIRCUIT_CHANGED'
					});
				if (closed[s].has(id))
					throw Object.assign(Error('the id waits for its never-sent'), {
						code: 'ASSET_HTLC_NOT_ADMITTED'
					});
				const offered = info(s).htlcs.filter((h) => h.direction === 'offered');
				if (offered.length >= 8)
					throw Object.assign(Error('too many HTLCs'), {
						code: 'ASSET_HTLC_LIMIT_REACHED'
					});
				const hop = route.hops[route.hops.length - 1];
				outbox[s].push({
					id,
					by: s,
					paymentHash,
					cltvExpiry: hop.outgoingCltvValue,
					allocations: payment.allocations,
					hostRecord: payment.hostRecord ?? Buffer.alloc(0),
					onion: Buffer.alloc(1366, Number(id % 200n) + 1),
					declaredMsat: hop.amountToForwardMsat
				});
				sent.set(paymentHash.toString('hex'), { status: PENDING });
				return { paymentHash, direction: OUTGOING, status: PENDING };
			},
			getAuxiliaryPaymentHtlcs: (hash: Buffer): unknown[] =>
				info(s)
					.htlcs.filter(
						(h) => h.direction === 'offered' && h.paymentHash.equals(hash)
					)
					.map((htlc) => ({
						channelId,
						htlcId: htlc.htlcId,
						amountMsat: CARRIER,
						htlc
					}))
		};
		payments.bind(node);
		return { key: keys[s], payments, node, sent };
	}) as [PairHost, PairHost];
	const hooks = (side: number): IAuxiliaryChannelConfig =>
		hosts[side].payments.hooks as IAuxiliaryChannelConfig;

	/** An HTLC in side `side`'s terms. */
	const termsOf = (side: number, htlc: PairHtlc): UpdateHtlc => ({
		id: htlc.id,
		offeredBy: htlc.by === side ? 'local' : 'peer',
		amountMsat: CARRIER,
		paymentHash: htlc.paymentHash,
		cltvExpiry: htlc.cltvExpiry,
		allocations: htlc.allocations
	});
	/** One round of `adds` and `removals` (each with the side that resolved it), acknowledged. */
	const round = async (
		adds: PairHtlc[],
		removals: { htlc: PairHtlc; change: UpdateChange }[],
		afterRetain?: (side: number, round: number) => void
	): Promise<void> => {
		const live = [
			...acked.filter((h) => !removals.some((r) => r.htlc === h)),
			...adds
		];
		state += 1;
		const prior = digest;
		digest = createHash('sha256').update(`pair round ${state}`).digest();
		const at = state;
		await runRound(
			world,
			{
				state,
				digest,
				priorDigest: prior,
				...(shape.terms && { terms: shape.terms }),
				changes: (side): UpdateChange[] => [
					...adds.map((htlc): UpdateChange => ({
						kind: 'add',
						htlc: termsOf(side, htlc),
						onion: htlc.onion,
						hostRecord: htlc.hostRecord
					})),
					...removals.map(
						({ htlc, change }): UpdateChange =>
							({
								...change,
								offeredBy: htlc.by === side ? 'local' : 'peer'
							}) as UpdateChange
					)
				],
				htlcs: (side): UpdateHtlc[] => live.map((h) => termsOf(side, h))
			},
			(side) => afterRetain?.(side, at)
		);
		// Both sides secured it: the engine acknowledges the round.
		acked.splice(0, acked.length, ...live);
		for (const htlc of adds) {
			next[htlc.by] = htlc.id + 1n;
			outbox[htlc.by].splice(outbox[htlc.by].indexOf(htlc), 1);
		}
		for (const { htlc } of removals) resolving[1 - htlc.by].delete(htlc.id);
		now += 1n;
	};
	const deliverAdd = (htlc: PairHtlc): UpdateChange => {
		const payee = 1 - htlc.by;
		const hash = htlc.paymentHash.toString('hex');
		let value: bigint | undefined;
		try {
			// The engine's context (LN:25296-25334): its units as the sum of the
			// allocations as well, which this wallet's type does not name.
			value = hooks(payee).valueIncomingHtlc!({
				peerPubkey: keys[htlc.by].toString('hex'),
				channelId,
				htlcId: htlc.id,
				paymentHash: htlc.paymentHash,
				wireAmountMsat: CARRIER,
				...{
					auxiliaryAmount: htlc.allocations.reduce(
						(sum, a) => sum + a.units,
						0n
					)
				},
				customRecords: new Map(),
				allocations: htlc.allocations,
				...(htlc.hostRecord.length ? { hostRecord: htlc.hostRecord } : {}),
				hopPayload: {
					amountToForwardMsat: htlc.declaredMsat,
					totalMsat: htlc.declaredMsat
				},
				isFinalHop: true,
				acceptedHtlcs: [],
				// The engine's record of the invoice, when it made one.
				...(invoices.has(hash)
					? { invoice: { paymentHash: hash, bolt11: invoices.get(hash)! } }
					: {})
			});
		} catch {
			value = undefined;
		}
		const preimage = preimages.get(hash);
		const change: UpdateChange =
			preimage && value !== undefined && value >= htlc.declaredMsat
				? { kind: 'fulfill', offeredBy: 'peer', id: htlc.id, preimage }
				: {
						kind: 'fail',
						offeredBy: 'peer',
						id: htlc.id,
						reason: Buffer.of(1)
					};
		resolving[payee].set(htlc.id, change);
		return change;
	};
	const deliverEnd = (htlc: PairHtlc, change: UpdateChange): void => {
		const outcome = change.kind === 'fulfill' ? 'fulfilled' : 'failed';
		const record = hosts[htlc.by].sent.get(htlc.paymentHash.toString('hex'));
		if (record) {
			record.status = outcome === 'fulfilled' ? COMPLETED : FAILED;
			if (change.kind === 'fulfill') record.preimage = change.preimage;
		}
		for (const side of [htlc.by, 1 - htlc.by])
			hooks(side).onHtlcResolved!({
				htlcId: htlc.id,
				direction:
					side === htlc.by
						? native.channel.HtlcDirection.OFFERED
						: native.channel.HtlcDirection.RECEIVED,
				paymentHash: htlc.paymentHash,
				auxiliaryAmount: htlc.allocations.reduce((sum, a) => sum + a.units, 0n),
				allocations: htlc.allocations,
				outcome,
				peerPubkey: keys[1 - side].toString('hex'),
				channelId
			} as never);
	};
	return {
		world,
		channelId,
		group: world.opened.group,
		hosts,
		views: () =>
			[0, 1].map((side) =>
				profileChannelView(
					world.devices[side].store,
					channelId,
					info(side as 0 | 1).htlcs
				)!
			) as [AssetProfileChannelView, AssetProfileChannelView],
		quote: (payer, amount): Buffer => {
			const payee = 1 - payer;
			const id = createHash('sha256')
				.update(`quote ${payer} ${state} ${amount}`)
				.digest();
			const request: rfq.QuoteRequest = {
				version: 1,
				id,
				transferType: rfq.TransferType.ReceivePayment,
				expiry: now + 600n,
				inAsset: { groupKey: world.opened.group },
				outAsset: { assetId: Buffer.alloc(32) },
				maxInAsset: amount,
				minInAsset: amount,
				executionPolicy: rfq.ExecutionPolicy.FillOrKill
			};
			const price = userNodePrice(hosts[payer].payments, {
				now: (): bigint => now
			})(keys[payee], request) as { assetRate: rfq.FixedPoint; expiry: bigint };
			const accept = rfq.encodeAccept({
				version: 1,
				id,
				signature: Buffer.alloc(64),
				expiry: price.expiry,
				inAssetRate: price.assetRate,
				outAssetRate: rfq.BTC_RATE
			});
			for (const [side, peer, origin] of [
				[payer, keys[payee], 'local'],
				[payee, keys[payer], 'peer']
			] as const)
				hosts[side].payments.quotes.put(
					new rfq.QuoteSession(peer, request, now).receive(
						peer,
						rfq.RFQ_ACCEPT_TYPE,
						accept,
						now
					) as rfq.AcceptedQuote,
					origin
				);
			return id;
		},
		flush: async (afterRetain): Promise<void> => {
			while (outbox[0].length || outbox[1].length) {
				const adds = [...outbox[0], ...outbox[1]];
				await round(adds, [], afterRetain);
				const removals = adds.map((htlc) => ({
					htlc,
					change: deliverAdd(htlc)
				}));
				await round([], removals, afterRetain);
				for (const { htlc, change } of removals) deliverEnd(htlc, change);
			}
		},
		closeAdds: async (side): Promise<void> => {
			const adds = outbox[side].splice(0);
			for (const htlc of adds) {
				closed[side].add(htlc.id);
				const record = hosts[side].sent.get(htlc.paymentHash.toString('hex'));
				if (record) record.status = FAILED;
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
			for (const htlc of adds) {
				hooks(side).onHtlcResolved!({
					htlcId: htlc.id,
					direction: native.channel.HtlcDirection.OFFERED,
					paymentHash: htlc.paymentHash,
					auxiliaryAmount: 0n,
					outcome: 'never-sent',
					peerPubkey: keys[1 - side].toString('hex'),
					channelId
				} as never);
				closed[side].delete(htlc.id);
			}
		},
		forward: (side, htlc, paymentHash, declaredMsat): bigint => {
			const given = { channelId, ...htlc };
			const payment = (form ? form(given, true) : given) as {
				allocations: IAssetUpdateAmount[];
				hostRecord?: Buffer;
			};
			const id = next[side] + BigInt(outbox[side].length);
			outbox[side].push({
				id,
				by: side,
				paymentHash,
				cltvExpiry: 140,
				allocations: payment.allocations,
				hostRecord: payment.hostRecord ?? Buffer.alloc(0),
				onion: Buffer.alloc(1366, Number(id % 200n) + 1),
				declaredMsat
			});
			return id;
		},
		close: (): void => {
			for (const host of hosts) host.payments.close();
			for (const wallet of world.wallets) wallet.close();
		}
	};
};
