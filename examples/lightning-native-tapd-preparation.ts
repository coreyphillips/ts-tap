/** Prepare isolated owned anchors through the unmodified upstream wallet RPCs. */
import assert from 'assert/strict';
import { bitcoin, mine } from './helpers';
import { until } from './lightning-native';
import { integratedRpc } from './lightning-native-tapd';

interface UpstreamAsset {
	asset_genesis: { asset_id: string };
	amount: string;
	script_key: string;
	script_key_is_local: boolean;
	chain_anchor: { anchor_outpoint: string };
}

/** The matrix exclusively owns its wallet while these ordinary transfers run. */
export async function prepareExactUpstreamGroup(
	groupKey: Buffer,
	amount: bigint
): Promise<void> {
	const list = async (): Promise<UpstreamAsset[]> =>
		(
			await integratedRpc<{ assets?: UpstreamAsset[] }>('assets', {
				group_key: groupKey.toString('base64'),
				min_amount: '1'
			})
		).assets ?? [];
	const initial = await list();
	assert(initial.length > 0 && initial.length <= 3);
	assert(initial.every((entry) => entry.script_key_is_local));
	const total = initial.reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
	assert(amount > total / 2n && amount < total);
	assert.equal(
		new Set(initial.map((entry) => entry.asset_genesis.asset_id)).size,
		initial.length
	);
	let remaining = amount;
	const plan = initial
		.sort((a, b) => (BigInt(a.amount) > BigInt(b.amount) ? -1 : 1))
		.flatMap((entry) => {
			if (!remaining) return [];
			const value =
				BigInt(entry.amount) < remaining ? BigInt(entry.amount) : remaining;
			remaining -= value;
			return [{ assetId: entry.asset_genesis.asset_id, amount: value }];
		});
	assert.equal(remaining, 0n);
	for (const part of plan) {
		const address = await integratedRpc<{
			encoded: string;
			script_key: string;
		}>('new-address', {
			asset_id: part.assetId,
			amt: part.amount.toString(),
			asset_version: 'ASSET_VERSION_V1',
			address_version: 'ADDR_VERSION_V1'
		});
		const sent = await integratedRpc<{ transfer: { anchor_tx_hash: string } }>(
			'send-asset',
			{
				tap_addrs: [address.encoded],
				fee_rate: 500,
				label: 'native interoperability exact owned funding anchor'
			}
		);
		const txid = Buffer.from(sent.transfer.anchor_tx_hash, 'base64')
			.reverse()
			.toString('hex');
		await until('owned asset preparation broadcast', async () =>
			(await bitcoin<string[]>('getrawmempool')).includes(txid)
		);
		await mine(6);
		await until('owned asset preparation proof import', async () =>
			(await list()).some(
				(entry) =>
					entry.asset_genesis.asset_id === part.assetId &&
					entry.script_key === address.script_key &&
					BigInt(entry.amount) === part.amount &&
					entry.chain_anchor.anchor_outpoint.startsWith(`${txid}:`)
			)
		);
	}
	const prepared = (await list()).sort((a, b) =>
		BigInt(a.amount) > BigInt(b.amount) ? -1 : 1
	);
	assert.equal(
		prepared.reduce((sum, entry) => sum + BigInt(entry.amount), 0n),
		total
	);
	let selected = 0n;
	for (const entry of prepared) {
		if (selected >= amount) break;
		assert.equal(
			prepared.filter(
				(other) =>
					other.chain_anchor.anchor_outpoint ===
					entry.chain_anchor.anchor_outpoint
			).length,
			1,
			'Every selected funding anchor must contain just its active tranche'
		);
		selected += BigInt(entry.amount);
	}
	assert.equal(
		selected,
		amount,
		'Largest-first funding must consume an exact amount without passive change'
	);
	console.log(
		`Prepared exact ${amount}-unit owned funding anchors and retained ${
			total - amount
		} units separately.`
	);
}
