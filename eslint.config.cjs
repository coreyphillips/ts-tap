const Module = require('module');
const path = require('path');
const { pathToFileURL } = require('url');

// typescript-eslint needs a compiler API, which TypeScript 7 does not ship, so
// its require('typescript') gets the 6.x one. package.json overrides its peer
// range so npm accepts the root's typescript@7.
const typescript6 = pathToFileURL(
	require.resolve('typescript', {
		paths: [path.join(__dirname, 'tools', 'typescript6')]
	})
).href;
Module.registerHooks({
	resolve: (specifier, context, nextResolve) =>
		specifier === 'typescript'
			? { url: typescript6, format: 'commonjs', shortCircuit: true }
			: nextResolve(specifier, context)
});

const js = require('@eslint/js');
const tseslint = require('typescript-eslint');
const prettierRecommended = require('eslint-plugin-prettier/recommended');

// Kept out of src/, which must run without Node (tests/unit/runtime.test.ts
// checks the same thing at runtime).
const NODE_BUILTINS = [
	'assert',
	'async_hooks',
	'buffer',
	'child_process',
	'cluster',
	'console',
	'constants',
	'crypto',
	'dgram',
	'diagnostics_channel',
	'dns',
	'domain',
	'events',
	'fs',
	'http',
	'http2',
	'https',
	'inspector',
	'module',
	'net',
	'os',
	'path',
	'perf_hooks',
	'process',
	'punycode',
	'querystring',
	'readline',
	'repl',
	'stream',
	'string_decoder',
	'sys',
	'timers',
	'tls',
	'trace_events',
	'tty',
	'url',
	'util',
	'v8',
	'vm',
	'wasi',
	'worker_threads',
	'zlib'
];
const NODE_BUILTIN_PATTERNS = [
	'node:*',
	'fs/*',
	'stream/*',
	'util/*',
	'path/*',
	'dns/*',
	'timers/*'
];

module.exports = tseslint.config(
	{
		ignores: ['**/node_modules/', '**/dist/', 'coverage/', 'beignet/']
	},
	{
		files: ['**/*.{js,cjs,mjs,jsx,ts,tsx}']
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	prettierRecommended,
	{
		rules: {
			semi: ['error'],
			'no-shadow': 'off',
			'@typescript-eslint/no-shadow': 'error',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
					caughtErrors: 'none'
				}
			],
			'no-console': 'off',
			'no-empty': ['error', { allowEmptyCatch: true }],
			'no-case-declarations': 'off',
			'no-useless-escape': 'off',
			indent: 'off',
			'object-curly-spacing': ['error', 'always', { objectsInObjects: true }],
			'no-undef': 'off',
			'require-atomic-updates': 'off',
			'no-async-promise-executor': 'off',
			'brace-style': ['error', '1tbs', { allowSingleLine: true }],
			'@typescript-eslint/explicit-function-return-type': 'warn',
			'@typescript-eslint/ban-ts-comment': 'off',
			'@typescript-eslint/no-non-null-assertion': 'off',
			'@typescript-eslint/no-explicit-any': 'warn',
			'@typescript-eslint/no-require-imports': 'off',
			'@typescript-eslint/no-var-requires': 'error',
			'@typescript-eslint/no-duplicate-enum-values': 'off',
			'@typescript-eslint/no-unused-expressions': [
				'error',
				{ allowTernary: true }
			],
			'@typescript-eslint/adjacent-overload-signatures': 'error',
			'@typescript-eslint/no-empty-function': 'error',
			'@typescript-eslint/no-empty-interface': 'error',
			'@typescript-eslint/no-inferrable-types': 'error',
			'@typescript-eslint/no-loss-of-precision': 'error',
			'no-class-assign': 'error',
			'no-with': 'error'
		}
	},
	{
		files: ['**/*.ts', '**/*.tsx'],
		rules: {
			semi: 'off'
		}
	},
	{
		files: ['**/*.cjs'],
		rules: {
			'@typescript-eslint/no-var-requires': 'off',
			'@typescript-eslint/explicit-function-return-type': 'off'
		}
	},
	{
		files: ['src/**/*.ts'],
		rules: {
			'@typescript-eslint/consistent-type-imports': [
				'error',
				{ disallowTypeAnnotations: false }
			],
			'no-restricted-imports': [
				'error',
				{ paths: NODE_BUILTINS, patterns: NODE_BUILTIN_PATTERNS }
			]
		}
	},
	{
		files: [
			'src/{address,asset,commitment,crypto,encoding,mssmt,tapscript,tx,vm}/**/*.ts'
		],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: NODE_BUILTINS,
					patterns: [
						{ group: NODE_BUILTIN_PATTERNS },
						{
							group: [
								'../proof',
								'../proof/*',
								'../courier',
								'../courier/*',
								'../tapgarden',
								'../tapgarden/*',
								'../tapfreighter',
								'../tapfreighter/*'
							],
							message:
								'Protocol layers must not import proof or the wallet flows. Move the shared piece down a layer.'
						}
					]
				}
			]
		}
	},
	{
		files: ['tests/**/*.ts'],
		rules: {
			'@typescript-eslint/no-var-requires': 'off',
			'@typescript-eslint/no-empty-function': 'off',
			'@typescript-eslint/no-empty-object-type': 'off',
			'@typescript-eslint/no-unsafe-function-type': 'off',
			'@typescript-eslint/no-wrapper-object-types': 'off',
			'@typescript-eslint/no-unused-expressions': 'off'
		}
	},
	{
		files: ['**/*.ts'],
		languageOptions: {
			parserOptions: {
				project: ['./tsconfig.test.json'],
				tsconfigRootDir: __dirname
			}
		},
		rules: {
			'@typescript-eslint/no-floating-promises': 'error',
			'@typescript-eslint/no-misused-promises': 'error'
		}
	},
	{
		files: ['packages/beignet/**/*.ts'],
		languageOptions: {
			parserOptions: { project: ['./packages/beignet/tsconfig.test.json'] }
		}
	},
	{
		files: ['packages/beignet/tests/**/*.ts'],
		rules: {
			'@typescript-eslint/no-unused-expressions': 'off',
			'@typescript-eslint/no-empty-function': 'off'
		}
	},
	{
		files: ['examples/**/*.ts'],
		languageOptions: {
			parserOptions: { project: ['./examples/tsconfig.json'] }
		}
	}
);
