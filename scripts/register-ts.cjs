/*
 * Runs .ts files as CommonJS through TypeScript's own transpiler, for mocha,
 * the examples and scripts. Load it with `node -r` or mocha's `--require`.
 * TypeScript 7 has no transpiler API, so this uses the 6.x one from
 * tools/typescript6.
 *
 * tsx and other esbuild-based runners turn every export into a getter. c8
 * counts each getter nothing reads as an uncovered function, which takes
 * function coverage below the floor in .c8rc.json.
 *
 * Node strips types itself and loads a .ts file that uses `import` as ESM,
 * which breaks __dirname. The load hook sends import() of a .ts file to the
 * CommonJS loader instead: a nullish source makes Node fall back to it.
 */
const fs = require('fs');
const Module = require('module');
const ts = require('@ts-tap/typescript6');

const configFile =
	process.env.TS_REGISTER_PROJECT ??
	ts.findConfigFile(process.cwd(), ts.sys.fileExists);
if (!configFile) throw new Error(`no tsconfig.json above ${process.cwd()}`);
const config = ts.getParsedCommandLineOfConfigFile(configFile, undefined, {
	...ts.sys,
	onUnRecoverableConfigFileDiagnostic: (d) => {
		throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
	}
});
const compilerOptions = {
	...config.options,
	module: ts.ModuleKind.CommonJS,
	sourceMap: false,
	inlineSourceMap: true,
	inlineSources: true,
	declaration: false,
	noEmit: false
};

Module._extensions['.ts'] = (module, filename) => {
	const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
		fileName: filename,
		compilerOptions
	});
	module._compile(outputText, filename);
};

Module.registerHooks({
	load: (url, context, nextLoad) =>
		url.startsWith('file:') && url.endsWith('.ts')
			? { format: 'commonjs', source: null, shortCircuit: true }
			: nextLoad(url, context)
});

process.setSourceMapsEnabled(true);
