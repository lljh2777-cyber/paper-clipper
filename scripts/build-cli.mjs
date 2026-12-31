import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const defuddleDir = path.join(root, 'node_modules/defuddle/dist');

// Polyfill code that must run before ANY module code.
// Turndown (bundled in defuddle/full) checks `window.DOMParser` at module
// init time, so we must provide it before require() runs.
const polyfillBanner = `
#!/usr/bin/env node
;(function() {
  var linkedom = require("linkedom");
  var _parseHTML = linkedom.parseHTML;

  var LP = function() {};
  LP.prototype.parseFromString = function(html) {
    return _parseHTML(html).document;
  };

  if (typeof globalThis.window === "undefined") globalThis.window = globalThis;
  if (!globalThis.DOMParser) globalThis.DOMParser = LP;
  if (!globalThis.window.DOMParser) globalThis.window.DOMParser = LP;
  if (typeof globalThis.document === "undefined") {
    globalThis.document = _parseHTML("<!DOCTYPE html><html><head></head><body></body></html>").document;
  }
})();
`.trim();

const options = {
	bundle: true,
	platform: 'node',
	target: 'node18',
	format: 'cjs',
	banner: {
		js: polyfillBanner,
	},
	external: [
		'linkedom',
	],
	define: {
		'DEBUG_MODE': 'false',
	},
	alias: {
		'webextension-polyfill': path.join(root, 'src/utils/cli-stubs.ts'),
		'defuddle/full': path.join(defuddleDir, 'index.full.js'),
		'defuddle': path.join(defuddleDir, 'index.js'),
	},
	logLevel: 'info',
};

await esbuild.build({ ...options, entryPoints: [path.join(root, 'src/cli.ts')], outfile: path.join(root, 'dist/cli.cjs') });

// The independent Node export does not include the optional Rust worker.
const worker = path.join(root, 'rust/worker.mjs');
if (existsSync(worker)) {
	// Bundle the DOM parser once per worker instead of loading its module tree
	// on every article. Initialize it before Defuddle reads window.DOMParser.
	await esbuild.build({
		...options,
		alias: { ...options.alias, defuddle: options.alias['defuddle/full'] },
		banner: {},
		external: ['canvas'],
		stdin: { contents: polyfillBanner + '\nrequire("./rust/worker.mjs");', resolveDir: root },
		outfile: path.join(root, 'rust/target/paper-worker.cjs'),
	});
}

console.log('CLI built successfully → dist/cli.cjs');
