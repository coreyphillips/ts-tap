import { runMssmtVectorFile } from './mssmt-runner';

describe('mssmt_tree_proofs.json', function () {
	// 10,000 leaves in a 256-level tree, then 1,010 proofs, per tree type:
	// about 17 s each on an M-series laptop.
	this.timeout(180_000);
	runMssmtVectorFile('mssmt_tree_proofs.json');
});
