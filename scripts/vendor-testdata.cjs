#!/usr/bin/env node
/*
 * Copy the test vectors in tests/testdata from taproot-assets. With no
 * argument it fetches the commit named in tests/testdata/README.md, which
 * must reproduce the checked-in files. To move the pin, pass the new commit,
 * then update the README and the digests in tests/unit/runtime.test.ts.
 */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const target = path.join(root, 'tests/testdata');
const sources = {
	'mssmt/testdata': [
		'mssmt_tree_proofs.json',
		'mssmt_tree_deletion.json',
		'mssmt_tree_replacement.json',
		'mssmt_tree_error_cases.json'
	],
	'asset/testdata': [
		'asset_tlv_encoding_generated.json',
		'asset_tlv_encoding_error_cases.json',
		'asset_burn_key_generated.json',
		'asset.hex'
	],
	'address/testdata': [
		'address_tlv_encoding_generated.json',
		'address_tlv_encoding_error_cases.json'
	],
	'proof/testdata': [
		'proof_tlv_encoding_generated.json',
		'proof_tlv_encoding_regtest.json',
		'proof_tlv_encoding_error_cases.json',
		'proof.hex',
		'proof-file.hex',
		'ownership-proof.hex',
		'proof-invalid-json-meta-reveal.hex',
		'12-tx-block.hex',
		'70-tx-block.hex',
		'odd-block.hex'
	],
	'vm/testdata': [
		'vm_validation_generated.json',
		'vm_validation_generated_error_cases.json'
	],
	'tappsbt/testdata': [
		'psbt_encoding_generated.json',
		'psbt_encoding_error_cases.json',
		'packet.hex'
	]
};

const main = async () => {
	const commit =
		process.argv[2] ??
		/Commit: `([0-9a-f]{40})`/.exec(
			fs.readFileSync(path.join(target, 'README.md'), 'utf8')
		)[1];
	if (!/^[0-9a-f]{40}$/.test(commit))
		throw new Error('Pass a full 40-character commit hash');
	for (const [dir, names] of Object.entries(sources)) {
		for (const name of names) {
			const url = `https://raw.githubusercontent.com/lightninglabs/taproot-assets/${commit}/${dir}/${name}`;
			const response = await fetch(url);
			if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
			fs.writeFileSync(
				path.join(target, name),
				Buffer.from(await response.arrayBuffer())
			);
		}
	}
	console.log(`Copied tests/testdata from taproot-assets ${commit}.`);
};

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
