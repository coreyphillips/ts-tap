import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as native from 'beignet/lightning';
import { asset, lightning, proof } from 'ts-tap';
import { NativeAssetPayments } from '../src/lightning-payments';
import { BeignetLightningStore } from '../src/lightning-store';
import { encodeNativeAssetFunding } from '../src/lightning-channel';
import { fixture, hash } from './native-channel-fixture';

import { connect, configureScid, makeNode } from './native-node-fixture';
type Node = native.node.LightningNode;
const setup = async (rate = 100_000_000n) => {
	const f = await fixture(true);
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), 'native-payment-tests-')
	);
	const stores = [1, 2, 3].map((index) => {
		const store = new native.storage.SqliteStorage(
			path.join(directory, `${index}.sqlite`)
		);
		store.open();
		return store;
	});
	const errors: unknown[] = [];
	const books = stores
		.slice(0, 2)
		.map((store) => new BeignetLightningStore(store));
	const serviceFor = (store: BeignetLightningStore): NativeAssetPayments =>
		new NativeAssetPayments({
			store,
			chainParamsHrp: 'taprt',
			price: (_peer, request) => ({
				assetRate: { coefficient: rate, scale: 0 },
				expiry: request.expiry
			}),
			onError: (error) => errors.push(error)
		});
	const services = books.map(serviceFor);
	const assetId = asset.assetId(f.fundingProof.asset);
	const descriptors = [0, 1].map((side) => ({
		temporaryChannelId: hash('native-service-channel'),
		fundingTaprootMerkleRoot: f.fundingRoot,
		channelData: encodeNativeAssetFunding({
			channel: {
				fundedAssets: [{ assetId, amount: 1000n, proof: f.fundingProof }],
				decimalDisplay: 0
			},
			destination: f.destinations[side],
			stxo: true,
			spender: true
		}),
		localBalance: side ? 100n : 900n,
		remoteBalance: side ? 900n : 100n
	}));
	const nodeFor = (store: native.storage.SqliteStorage, index: number): Node =>
		makeNode(
			index + 1,
			store,
			index < 2
				? {
						...services[index].hooks,
						resolveIncoming: (_peer, id) =>
							id.equals(descriptors[index].temporaryChannelId)
								? descriptors[index]
								: undefined
				  }
				: undefined
		);
	const nodes = stores.map(nodeFor);
	const [alice, bob] = nodes;
	const configure = (node: Node): void => {
		node.on('node:error', (error) => {
			if (error.code !== 'NO_ROUTING_HINTS') errors.push(error);
		});
		// Loopback transport carries the exact native wire frame and authenticated peer identity.
		node.sendRawCustomMessage = (peer, type, payload): void => {
			const remote = nodes.find((candidate) => candidate.getNodeId() === peer);
			if (!remote) throw new Error('Unknown test peer');
			remote.handlePeerMessage(node.getNodeId(), type, Buffer.from(payload));
		};
	};
	for (const node of nodes) configure(node);
	connect(alice, bob);
	services[0].bind(alice);
	services[1].bind(bob);
	const channel = alice.openAuxiliaryChannel(
		bob.getNodeId(),
		2_000_000n,
		descriptors[0],
		500_000_000n
	);
	const channelId = alice.createFunding(
		channel,
		proof.txid(f.signedAnchor),
		0,
		Buffer.alloc(64)
	)!;
	expect(channelId).not.to.equal(null);
	alice.handleFundingConfirmed(channelId);
	bob.handleFundingConfirmed(channelId);
	configureScid(alice, bob, channelId, 1);
	const openOrdinary = (from: Node, to: Node, index: number): Buffer => {
		connect(from, to);
		const opened = from.openChannel(to.getNodeId(), 1_000_000n);
		const id = from.createFunding(
			opened,
			hash(`ordinary-funding:${index}`),
			0,
			Buffer.alloc(64)
		)!;
		expect(id).not.to.equal(null);
		from.handleFundingConfirmed(id);
		to.handleFundingConfirmed(id);
		configureScid(from, to, id, index);
		return id;
	};
	const close = (): void => {
		services.forEach((service) => service.close());
		nodes.forEach((node) => node.destroy());
		fs.rmSync(directory, { recursive: true, force: true });
	};
	const restart = (): void => {
		services.forEach((service) => service.close());
		nodes.forEach((node) => node.destroy());
		for (let index = 0; index < stores.length; index++) {
			const file = path.join(directory, `${index + 1}.sqlite`);
			stores[index] = new native.storage.SqliteStorage(file);
			stores[index].open();
			if (index < 2) {
				books[index] = new BeignetLightningStore(stores[index]);
				services[index] = serviceFor(books[index]);
			}
			nodes[index] = nodeFor(stores[index], index);
			configure(nodes[index]);
		}
		const opening: (() => void)[] = [];
		let reconnecting = true;
		for (const [from, to] of [
			[nodes[0], nodes[1]],
			[nodes[1], nodes[0]]
		])
			from.on('message:outbound', (peer, type, payload) => {
				if (peer !== to.getNodeId()) return;
				const deliver = (): void =>
					to.handlePeerMessage(from.getNodeId(), type, Buffer.from(payload));
				if (reconnecting) opening.push(deliver);
				else deliver();
			});
		services[0].bind(nodes[0]);
		services[1].bind(nodes[1]);
		nodes[0].getChannelManager().handlePeerReconnected(nodes[1].getNodeId());
		nodes[1].getChannelManager().handlePeerReconnected(nodes[0].getNodeId());
		reconnecting = false;
		for (const deliver of opening) deliver();
	};
	expect(errors).to.deep.equal([]);
	return {
		get alice(): Node {
			return nodes[0];
		},
		get bob(): Node {
			return nodes[1];
		},
		get charlie(): Node {
			return nodes[2];
		},
		services,
		stores,
		books,
		channelId,
		assetId,
		errors,
		openOrdinary,
		restart,
		close
	};
};

describe('NativeAssetPayments end-to-end', function () {
	this.timeout(30000);
	it('recovers a pre-admission crash and retries the same invoice with the still-unused circuit', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			env.services[0].quotes.reserve(peer, invoice.quote.request.id, {
				circuit: `${env.channelId.toString('hex')}:OFFERED:0`,
				paymentHash: invoice.paymentHash.toString('hex'),
				assetAmount: '75',
				milliSatoshi: '75000'
			});
			env.services[0].close();
			const restored = new NativeAssetPayments({
				store: env.books[0],
				chainParamsHrp: 'taprt'
			});
			env.services[0] = restored;
			restored.bind(env.alice);
			expect(
				restored.quotes.get(peer, invoice.quote.request.id)!.reservations
			).to.have.length(0);
			const paid = await restored.payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(
				restored.quotes.get(peer, invoice.quote.request.id)!.reservations[0]
					.state
			).to.equal('settled');
		} finally {
			env.close();
		}
	});
	it('retains uncertain and mismatched recovery evidence and binds terminal outcomes to exact payment hashes and units', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const service = env.services[0];
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			service.quotes.reserve(peer, invoice.quote.request.id, {
				circuit: `${env.channelId.toString('hex')}:OFFERED:0`,
				paymentHash: invoice.paymentHash.toString('hex'),
				assetAmount: '75',
				milliSatoshi: '75000'
			});
			const state = env.alice
				.getRawChannel(env.channelId)!
				.getFullState() as native.channel.IChannelState;
			state.stateUncertain = true;
			expect(service.reconcileReservations().retained).to.equal(1);
			state.stateUncertain = false;
			state.localHtlcCounter = 1n;
			expect(service.reconcileReservations().retained).to.equal(1);
			const terminal: native.channel.IAuxiliaryHtlcResolution = {
				htlcId: 0n,
				direction: native.channel.HtlcDirection.OFFERED,
				paymentHash: hash('wrong recovery hash'),
				auxiliaryAmount: 75n,
				customRecords: lightning.htlcToCustomRecords({
					rfqId: invoice.quote.request.id,
					balances: [{ assetId: env.assetId, amount: 75n }]
				}),
				outcome: 'fulfilled'
			};
			state.auxiliaryState!.resolvedHtlcs = new Map([['OFFERED:0', terminal]]);
			expect(service.reconcileReservations().retained).to.equal(1);
			expect(() =>
				service.hooks.onHtlcResolved!({
					...terminal,
					state,
					peerPubkey: env.bob.getNodeId(),
					channelId: env.channelId
				})
			).to.throw('conflicts');
			terminal.paymentHash = invoice.paymentHash;
			terminal.auxiliaryAmount = 74n;
			expect(service.reconcileReservations().retained).to.equal(1);
			terminal.auxiliaryAmount = 75n;
			expect(service.reconcileReservations().settled).to.equal(1);
			expect(
				service.quotes.get(peer, invoice.quote.request.id)!.reservations[0]
					.state
			).to.equal('settled');
		} finally {
			env.close();
		}
	});
	it('restores a split asset invoice and settles only when actual accepted credits reach the bounded target', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			const send = (): native.node.IPaymentInfo => {
				const info = env.alice.getAuxiliaryChannelInfo(env.channelId)!;
				env.services[0].quotes.reserve(peer, invoice.quote.request.id, {
					circuit: `${env.channelId.toString('hex')}:OFFERED:${
						info.nextLocalHtlcId
					}`,
					paymentHash: invoice.paymentHash.toString('hex'),
					assetAmount: '37',
					milliSatoshi: '37000'
				});
				return env.alice.sendPaymentToRoute(
					{
						hops: [
							{
								pubkey: peer,
								shortChannelId: info.shortChannelId!,
								amountToForwardMsat: 37_500n,
								outgoingCltvValue: 40
							}
						]
					},
					invoice.paymentHash,
					40,
					invoice.paymentSecret,
					75_000n,
					undefined,
					undefined,
					{
						channelId: env.channelId,
						expectedHtlcId: info.nextLocalHtlcId,
						wireAmountMsat: 600_000n,
						customRecords: lightning.htlcToCustomRecords({
							rfqId: invoice.quote.request.id,
							balances: [{ assetId: env.assetId, amount: 37n }]
						})
					}
				);
			};
			expect(send().status).to.equal(native.node.PaymentStatus.PENDING);
			expect(env.bob.getPayment(invoice.paymentHash)?.status).not.to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(env.services[0].reconcileReservations().retained).to.equal(1);
			const outgoing = env.alice.getPayment(invoice.paymentHash)!;
			expect(outgoing.metadata?._auxiliaryPartAmounts).not.to.equal(undefined);
			env.restart();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(
				env.alice.getPayment(invoice.paymentHash)!.metadata
					?._auxiliaryPartAmounts
			).to.equal(outgoing.metadata?._auxiliaryPartAmounts);
			expect(env.bob.getRawChannel(env.channelId)!.getState()).to.equal(
				native.channel.ChannelState.NORMAL
			);
			expect(env.alice.getRawChannel(env.channelId)!.getState()).to.equal(
				native.channel.ChannelState.NORMAL
			);
			expect(env.services[0].reconcileReservations().retained).to.equal(1);
			const actualNow = Date.now;
			try {
				Date.now = (): number =>
					Number(invoice.quote.accept.expiry + 1n) * 1000;
				const pending = env.services[1].reconcileReservations();
				expect(pending.invoicesPruned).to.equal(0);
				expect(pending.quotesPruned).to.equal(0);
				expect(env.services[1].invoices.get(invoice.paymentHash)).not.to.equal(
					undefined
				);
			} finally {
				Date.now = actualNow;
			}
			send();
			expect(env.bob.getPayment(invoice.paymentHash)?.status).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(
				env.bob.getPayment(invoice.paymentHash)?.receivedMsat ??
					env.bob.getPayment(invoice.paymentHash)?.amountMsat
			).to.equal(75_000n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(174n);
			expect(
				env.services[0].quotes
					.get(peer, invoice.quote.request.id)!
					.reservations.map((reservation) => reservation.state)
			).to.deep.equal(['settled', 'settled']);
		} finally {
			env.close();
		}
	});
	it('prunes retired invoice and quote policies only after expiry and without unresolved circuits', async () => {
		const env = await setup();
		const actualNow = Date.now;
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 20n,
				expirySeconds: 60
			});
			Date.now = (): number => Number(invoice.quote.accept.expiry + 1n) * 1000;
			const state = env.bob
				.getRawChannel(env.channelId)!
				.getFullState() as native.channel.IChannelState;
			state.restoreRecencyUnproven = true;
			expect(env.services[1].reconcileReservations().invoicesPruned).to.equal(
				0
			);
			state.restoreRecencyUnproven = false;
			expect(env.services[1].reconcileReservations().invoicesPruned).to.equal(
				1
			);
			expect(env.services[1].invoices.get(invoice.paymentHash)).to.equal(
				undefined
			);
			expect(
				env.services[1].quotes.get(
					Buffer.from(env.alice.getNodeId(), 'hex'),
					invoice.quote.request.id
				)
			).to.equal(undefined);
			expect(env.services[0].reconcileReservations().quotesPruned).to.equal(1);
		} finally {
			Date.now = actualNow;
			env.close();
		}
	});
	it('pays the original one-unit receive quote despite a lossy inverse conversion', async () => {
		const env = await setup(3n);
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 1n
			});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.assetAmount).to.equal(1n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(101n);
		} finally {
			env.close();
		}
	});
	it('pays a Bitcoin invoice through a real native asset channel and settles both quote reservations', async () => {
		const env = await setup();
		try {
			env.openOrdinary(env.bob, env.charlie, 2);
			const invoice = env.charlie.createInvoice({
				amountMsat: 75_000n,
				description: 'Bitcoin paid with channel assets'
			});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(env.errors).to.deep.equal([]);
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.assetAmount).to.equal(75n);
			expect(paid.payment.amountMsat).to.equal(75_000n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(825n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			const left = env.services[0].quotes.get(
				Buffer.from(env.bob.getNodeId(), 'hex'),
				paid.quote.request.id
			)!;
			const right = env.services[1].quotes.get(
				Buffer.from(env.alice.getNodeId(), 'hex'),
				paid.quote.request.id
			)!;
			expect(left.reservations.map((row) => row.state)).to.deep.equal([
				'settled'
			]);
			expect(right.reservations.map((row) => row.state)).to.deep.equal([
				'settled'
			]);
			const reloaded = new lightning.QuoteBook(
				new BeignetLightningStore(env.stores[0])
			);
			expect(
				reloaded.get(
					Buffer.from(env.bob.getNodeId(), 'hex'),
					paid.quote.request.id
				)
			).to.deep.equal(left);
		} finally {
			env.close();
		}
	});
	it('receives assets from an ordinary Bitcoin payer through the invoice RFQ alias', async () => {
		const env = await setup();
		try {
			env.openOrdinary(env.charlie, env.alice, 3);
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const decoded = native.invoice.decode(invoice.bolt11);
			expect(decoded.routingHints).to.have.length(1);
			expect(
				decoded.routingHints![0][0].shortChannelId.readBigUInt64BE()
			).to.equal(invoice.quote.scid);
			expect(invoice.milliSatoshi).to.equal(75_000n);
			const payment = env.charlie.sendPayment(invoice.bolt11);
			expect(env.errors).to.deep.equal([]);
			expect(payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			for (const [service, peer] of [
				[env.services[0], env.bob],
				[env.services[1], env.alice]
			] as const)
				expect(
					service.quotes
						.get(
							Buffer.from(peer.getNodeId(), 'hex'),
							invoice.quote.request.id
						)!
						.reservations.map((row) => row.state)
				).to.deep.equal(['settled']);
			const restored = new lightning.AssetInvoiceBook(
				new BeignetLightningStore(env.stores[1])
			);
			expect(restored.get(invoice.paymentHash)!.amount).to.equal(75n);
			expect(env.bob.getPayment(invoice.paymentHash)!.amountMsat).to.equal(
				75_000n
			);
		} finally {
			env.close();
		}
	});

	it('pays a peer asset invoice directly using its existing receive quote', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.quote.request.id.equals(invoice.quote.request.id)).to.equal(
				true
			);
			expect(paid.assetAmount).to.equal(75n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(825n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			for (const [service, peer] of [
				[env.services[0], env.bob],
				[env.services[1], env.alice]
			] as const)
				expect(
					service.quotes
						.get(
							Buffer.from(peer.getNodeId(), 'hex'),
							invoice.quote.request.id
						)!
						.reservations.map((row) => row.state)
				).to.deep.equal(['settled']);
		} finally {
			env.close();
		}
	});

	it('keeps concurrently requested asset payments on distinct durable circuits', async () => {
		const env = await setup();
		try {
			const invoices = await Promise.all(
				[0, 1].map(() =>
					env.services[1].createInvoice({
						peer: Buffer.from(env.alice.getNodeId(), 'hex'),
						asset: { assetId: env.assetId },
						amount: 75n
					})
				)
			);
			const paid = await Promise.all(
				invoices.map((invoice) =>
					env.services[0].payInvoice({
						channelId: env.channelId,
						invoice: invoice.bolt11,
						asset: { assetId: env.assetId },
						maxFeeMsat: 0n
					})
				)
			);
			expect(paid.map((result) => result.payment.status)).to.deep.equal([
				native.node.PaymentStatus.COMPLETED,
				native.node.PaymentStatus.COMPLETED
			]);
			const circuits = paid.map(
				(result) =>
					env.services[0].quotes.get(
						Buffer.from(env.bob.getNodeId(), 'hex'),
						result.quote.request.id
					)!.reservations[0].circuit
			);
			expect(new Set(circuits).size).to.equal(2);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(750n);
		} finally {
			env.close();
		}
	});

	it('releases only the refused quote when reentrant admission consumes its proposed HTLC ID', async () => {
		const env = await setup();
		try {
			const invoices = await Promise.all(
				[0, 1].map(() =>
					env.services[1].createInvoice({
						peer: Buffer.from(env.alice.getNodeId(), 'hex'),
						asset: { assetId: env.assetId },
						amount: 75n
					})
				)
			);
			const pay = (index: number) =>
				env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoices[index].bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
			const manager = env.alice.getChannelManager();
			const original = manager.addHtlc.bind(manager);
			let nested = false;
			let inner: ReturnType<typeof pay> | undefined;
			manager.addHtlc = (...args): native.channel.ChannelResult => {
				if (!nested) {
					nested = true;
					inner = pay(1);
				}
				return original(...args);
			};
			const refused = await pay(0);
			const admitted = await inner!;
			expect(refused.payment.status).to.equal(native.node.PaymentStatus.FAILED);
			expect(admitted.payment.status).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			expect(
				env.services[0].quotes.get(peer, invoices[0].quote.request.id)!
					.reservations
			).to.have.length(0);
			expect(
				env.services[0].quotes.get(peer, invoices[1].quote.request.id)!
					.reservations[0].state
			).to.equal('settled');
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
			).to.equal(1n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(825n);
		} finally {
			env.close();
		}
	});

	it('rejects a Bitcoin-only payment of an asset invoice before releasing its preimage', async () => {
		const env = await setup();
		try {
			env.openOrdinary(env.charlie, env.bob, 4);
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const payment = env.charlie.sendPaymentToRoute(
				{
					hops: [
						{
							pubkey: Buffer.from(env.bob.getNodeId(), 'hex'),
							shortChannelId: Buffer.alloc(8),
							amountToForwardMsat: invoice.milliSatoshi,
							outgoingCltvValue: 40
						}
					]
				},
				invoice.paymentHash,
				40,
				invoice.paymentSecret,
				invoice.milliSatoshi
			);
			expect(payment.status).to.equal(native.node.PaymentStatus.FAILED);
			expect(env.bob.getPayment(invoice.paymentHash)?.status).not.to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(100n);
			const quote = env.services[1].quotes.get(
				Buffer.from(env.alice.getNodeId(), 'hex'),
				invoice.quote.request.id
			)!;
			expect(quote.reservations).to.deep.equal([]);
		} finally {
			env.close();
		}
	});

	it('refuses asset liquidity shortfalls before reserving or admitting an HTLC', async () => {
		const env = await setup();
		try {
			env.openOrdinary(env.bob, env.charlie, 5);
			const invoice = env.charlie.createInvoice({
				amountMsat: 1_000_000n,
				description: 'More assets than available'
			});
			let failure: unknown;
			try {
				await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoice.bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).to.include(
				'Insufficient available channel assets'
			);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
			).to.equal(0n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(900n);
			expect(env.alice.getPayment(invoice.paymentHash)).to.equal(undefined);
		} finally {
			env.close();
		}
	});
});
