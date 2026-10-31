import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as native from 'beignet/lightning';
import { asset, proof } from 'ts-tap';
import { NativeAssetPayments } from '../src/lightning-payments';
import { BeignetLightningStore } from '../src/lightning-store';
import { encodeNativeAssetFunding } from '../src/lightning-channel';
import { fixture, hash } from './native-channel-fixture';
import {
	connect,
	configureScid,
	makeNode,
	registerLoopbackFeatures
} from './native-node-fixture';
type Node = native.node.LightningNode;
export const setup = async (
	rate = 100_000_000n,
	extraConfigure?: (node: Node, index: number) => void,
	nodeOverrides?: (index: number) => Partial<native.node.INodeConfig>,
	grouped = false
) => {
	const f = await fixture(true, grouped);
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
				groupKey: f.fundingProof.asset.groupKey?.groupPubKey,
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
				: undefined,
			nodeOverrides?.(index)
		);
	const nodes = stores.map(nodeFor);
	const [alice, bob] = nodes;
	const configure = (node: Node): void => {
		extraConfigure?.(node, nodes.indexOf(node));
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
	expect(
		native.channel.isFixedAssetHtlcChannel(
			alice.getRawChannel(channelId)!.getFullState().channelType
		)
	).to.equal(true);
	const openOrdinary = async (
		from: Node,
		to: Node,
		index: number
	): Promise<Buffer> => {
		connect(from, to);
		const opened = from.openChannel(to.getNodeId(), 1_000_000n);
		for (let turn = 0; turn < 1000 && !opened.getChannelId(); turn++)
			await new Promise<void>((resolve) => setImmediate(resolve));
		const id = opened.getChannelId();
		expect(id, 'ordinary fixture auto-funding did not finish').not.to.equal(
			null
		);
		from.handleFundingConfirmed(id!);
		to.handleFundingConfirmed(id!);
		configureScid(from, to, id!, index);
		return id!;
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
		const links = nodes.flatMap((from) =>
			nodes
				.filter(
					(to) =>
						from !== to &&
						from
							.listChannels()
							.some(
								(entry) =>
									from
										.getChannelManager()
										.getPeerForChannel(entry.channelId) === to.getNodeId()
							)
				)
				.map((to) => [from, to] as const)
		);
		for (const [from, to] of links)
			registerLoopbackFeatures(
				from.getChannelManager(),
				to.getNodeId(),
				to.getLocalFeatures()
			);
		const opening: (() => void)[] = [];
		let reconnecting = true;
		for (const [from, to] of links)
			from.on('message:outbound', (peer, type, payload) => {
				if (peer !== to.getNodeId()) return;
				const deliver = (): void =>
					to.handlePeerMessage(from.getNodeId(), type, Buffer.from(payload));
				if (reconnecting) opening.push(deliver);
				else deliver();
			});
		services[0].bind(nodes[0]);
		services[1].bind(nodes[1]);
		for (const [from, to] of links)
			from.getChannelManager().handlePeerReconnected(to.getNodeId());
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
		fundingFixture: f,
		errors,
		openOrdinary,
		restart,
		close
	};
};
