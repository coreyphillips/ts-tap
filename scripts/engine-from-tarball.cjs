'use strict';
// Preloaded by scripts/regtest-lightning.sh. With BEIGNET_ENGINE_DIR set to
// a directory that has the engine under node_modules/beignet, every request
// for `beignet` or one of its subpaths resolves there, whoever asks: the
// example and the adapter then run on the same engine build. Unset, nothing
// is changed and the installed engine is used.
const Module = require('module');
const path = require('path');

const dir = process.env.BEIGNET_ENGINE_DIR;
if (dir) {
	const root = path.resolve(dir);
	const resolve = Module._resolveFilename;
	Module._resolveFilename = function (request, parent, isMain, options) {
		if (request === 'beignet' || request.startsWith('beignet/'))
			return resolve.call(this, request, parent, isMain, {
				...options,
				paths: [root]
			});
		return resolve.call(this, request, parent, isMain, options);
	};
	const { version } = require('beignet/package.json');
	console.log(`Engine: beignet ${version} from ${root}`);
}
