import type { lightning } from 'ts-tap';
import {
	requireAssetLightningSupport,
	requireAssetNode,
	type AssetLightningAttachment,
	type IAssetNode
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import { AssetPayments, userNodePrice } from './lightning-payments';
import {
	AssetLightningService,
	type AssetLightningStartOptions,
	type AssetLightningWallet
} from './lightning-service';

export interface AssetLightningHostOptions<F = unknown> {
	/** Where everything is kept: `lightningStore(backend, prefix)`. */
	store: lightning.LightningStore;
	/** The Taproot Asset address prefix of the network: `tapbc`, `taptb` or `taprt`. */
	hrp: string;
	/**
	 * What the engine may spend on the fees of a channel's fixed outputs.
	 * Handed to the engine untouched, as `attachment.fixedOutputFees`.
	 */
	fixedOutputFees?: F;
	/** Seconds a paid or expired invoice is kept. A day by default. */
	invoiceRetentionSeconds?: number;
	now?: () => bigint;
	onError?: (error: unknown) => void;
}

export interface AssetLightningHost<F = unknown> {
	/**
	 * What the engine is handed when the extension attaches. The provider in
	 * it works from the moment the node is bound, so a channel is enforceable
	 * whether or not the service runs. The hooks that need the wallet refuse
	 * until `start` has run: a peer's open is turned down and its quote
	 * request refused.
	 */
	attachment: AssetLightningAttachment<F | undefined>;
	/**
	 * Starts the service over the wallet's on-chain adapter, the object
	 * `createBeignetAdapter` returned. The node must be bound first. One
	 * service runs at a time; `close()` it before starting another.
	 */
	start(
		adapter: AssetLightningWallet,
		options: AssetLightningStartOptions
	): AssetLightningService;
	/** The running service, if one is. */
	service(): AssetLightningService | undefined;
	/** Closes the service and the quote transport. For when the node stops. */
	close(): void;
}

/**
 * The Lightning side of one wallet's assets. Needs no wallet and no node,
 * so it can be made when the extension attaches, before either exists.
 */
export const createAssetLightningHost = <F = unknown>(
	options: AssetLightningHostOptions<F>
): AssetLightningHost<F> => {
	requireAssetLightningSupport();
	if (!options || typeof options.store?.transaction !== 'function')
		refuse(
			BeignetLightningErrorCode.Invalid,
			'store must be the store lightningStore() returns'
		);
	let node: IAssetNode | undefined;
	let service: AssetLightningService | undefined;
	let price: lightning.RfqServerOptions['price'] | undefined;
	const waiting = (): never =>
		refuse(
			BeignetLightningErrorCode.NotReady,
			'asset channels have not started on this wallet'
		);
	const payments = new AssetPayments({
		store: options.store,
		chainParamsHrp: options.hrp,
		price: (peer, request): ReturnType<lightning.RfqServerOptions['price']> =>
			(price ?? waiting())(peer, request),
		invoiceRetentionSeconds: options.invoiceRetentionSeconds,
		now: options.now,
		onError: options.onError,
		ready: (): boolean => !!service,
		onHtlc: (outcome): void => service?.htlcResolved(outcome),
		onFundingSigned: (context): void => service?.fundingSigned(context)
	});
	const attachment: AssetLightningAttachment<F | undefined> = {
		auxiliaryChannels: {
			...payments.hooks,
			resolveIncoming: (peer, id) => service?.hooks.resolveIncoming(peer, id),
			beforeAccept: async (channel, peer) =>
				(service ?? waiting()).hooks.beforeAccept!(channel, peer),
			beforeFundingCreated: async (channel, peer) =>
				(service ?? waiting()).hooks.beforeFundingCreated!(channel, peer),
			onAccepted: (channel, peer) => service?.hooks.onAccepted?.(channel, peer)
		},
		fixedOutputFees: options.fixedOutputFees,
		bind(bound: unknown): void {
			if (node) {
				if (node === bound) return;
				refuse(
					BeignetLightningErrorCode.Invalid,
					'the asset Lightning host is bound to another node'
				);
			}
			const checked = requireAssetNode(bound);
			payments.bind(checked);
			node = checked;
		}
	};
	return {
		attachment,
		start(adapter, startOptions): AssetLightningService {
			if (!node)
				return refuse(
					BeignetLightningErrorCode.NotReady,
					'the engine has not bound its node yet'
				);
			if (service)
				return refuse(
					BeignetLightningErrorCode.Invalid,
					'the asset Lightning service is already running'
				);
			if (typeof startOptions?.fetchProvenance !== 'function')
				return refuse(
					BeignetLightningErrorCode.Invalid,
					'fetchProvenance is required'
				);
			if (startOptions.forwarding)
				return refuse(
					BeignetLightningErrorCode.Invalid,
					'this entry forwards no payments'
				);
			const now = startOptions.now ?? options.now;
			const started: AssetLightningService = new AssetLightningService(
				node,
				adapter,
				options.store,
				payments,
				{
					...startOptions,
					now,
					onError: startOptions.onError ?? options.onError
				},
				() => {
					if (service === started) {
						service = undefined;
						price = undefined;
					}
				}
			);
			service = started;
			price = startOptions.price ?? userNodePrice(payments, { now });
			return started;
		},
		service: () => service,
		close(): void {
			service?.close();
			payments.close();
			node = undefined;
		}
	};
};
