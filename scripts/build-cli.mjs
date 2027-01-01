import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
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

const dom = createRequire(import.meta.url).resolve('linkedom');
const options = {
	bundle: true,
	platform: 'node',
	target: 'node18',
	format: 'cjs',
	external: ['canvas'],
	define: {
		'DEBUG_MODE': 'false',
	},
	alias: {
		'webextension-polyfill': path.join(root, 'src/utils/cli-stubs.ts'),
		'linkedom': dom,
		'defuddle/full': path.join(defuddleDir, 'index.full.js'),
		'defuddle': path.join(defuddleDir, 'index.js'),
	},
	logLevel: 'info',
};

// Load one bundled DOM implementation before Turndown in either entry point.
function entry(file) {
	return { contents: polyfillBanner + '\nrequire(' + JSON.stringify(file) + ');', resolveDir: root };
}

await esbuild.build({ ...options, stdin: entry('./src/cli.ts'), outfile: path.join(root, 'dist/cli.cjs') });

// The independent Node export does not include the optional Rust worker.
const worker = path.join(root, 'rust/worker.mjs');
if (existsSync(worker)) {
	const selectorCache = path.join(root, 'rust/selector-cache.cjs');
	await esbuild.build({
		...options,
		alias: { ...options.alias, defuddle: options.alias['defuddle/full'] },
		// Scope the cache to Linkedom in the isolated conversion worker. Resolve
		// the selector engine from Linkedom even under a nested installation.
		plugins: [{
			name: 'linkedom-selectors',
			setup(build) {
				build.onResolve({ filter: /^css-select$/ }, ({ importer }) => {
					if (importer === selectorCache) return { path: createRequire(dom).resolve('css-select') };
					if (importer.startsWith(path.dirname(dom) + path.sep)) return { path: selectorCache };
				});
			},
		}],
		stdin: entry('./rust/worker.mjs'),
		outfile: path.join(root, 'rust/target/paper-worker.cjs'),
	});
}

console.log('CLI built successfully → dist/cli.cjs');
