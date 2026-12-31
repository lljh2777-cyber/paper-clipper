import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseHTML } from 'linkedom';
import { validateVaultDestination } from './archive-papers.mjs';
import { parseOptions as clipOptions } from './clip.mjs';
import { canonicalUrl } from './paper-metadata.mjs';
import { classifyQuery, resolvePaper } from './resolve-paper.mjs';
import { savePaper } from './save-paper.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const maxBytes = 30 * 1024 * 1024;
const maxFormBytes = 3 * (maxBytes + 64 * 1024);
export const usage = `Usage: node scripts/in-app-browser.mjs "<title | DOI | URL>" [options]

Receive one rendered publisher snapshot from Codex's built-in browser.
The Agent opens the article and fills the local form (docs/in-app-browser.md).
No browser launch or automatic article fetch. The ready event goes to stderr,
then stdout receives one final Paper Agent JSON result.

  --no-assets                 Keep remote image URLs (default: download images)
  --image-quality <mode>  standard, hd, or hd-original (default)
  -o, --output-dir <dir>      Parent of a fresh run (default: output/in-app-browser)
  --vault <dir>               Optional DOI-deduplicated archive destination
  --papers-dir <relative>     Optional archive subdirectory
  --archive-layout <layout>   vault or folder
  --wait-ms <ms>              Wait for a submission (default: 300000)
  -h, --help                  Show help
`;

export function parseOptions(args) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
		'output-dir': { type: 'string', short: 'o' }, 'no-assets': { type: 'boolean' },
		'download-assets': { type: 'boolean' }, 'wait-ms': { type: 'string', default: '300000' },
		'image-quality': { type: 'string' },
		vault: { type: 'string' }, 'papers-dir': { type: 'string' }, 'archive-layout': { type: 'string' },
		help: { type: 'boolean', short: 'h' },
	} });
	if (values.help) return { help: true };
	if (positionals.length !== 1) throw new Error('Provide one article title, DOI or HTTP(S) URL.');
	if (values['output-dir'] !== undefined && !values['output-dir'].trim()) throw new Error('Empty output directory.');
	if (values['no-assets'] && values['download-assets']) throw new Error('Choose only one image option.');
	if (values['no-assets'] && values['image-quality'] !== undefined) throw new Error('--image-quality cannot be combined with --no-assets.');
	const waitMs = Number(values['wait-ms']);
	if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 2147483647) throw new Error('Invalid --wait-ms.');
	const outputDir = path.resolve(values['output-dir'] ?? path.join(root, 'output/in-app-browser'));
	const forward = ['--template', path.join(root, 'scripts/in-app-paper.json')];
	if (!values['no-assets']) forward.push('--download-assets');
	for (const name of ['vault', 'papers-dir', 'archive-layout', 'image-quality']) {
		if (values[name] !== undefined) forward.push('--' + name, values[name]);
	}
	const { archive } = clipOptions(['paper.html', '--output-dir', outputDir, ...forward]);
	return { query: classifyQuery(positionals[0]).query, outputDir, waitMs, forward, archive };
}

// Parse inert markup. Do not run publisher JavaScript or request any page resources.
export function prepareSnapshot(data, selected) {
	if (!data || typeof data.html !== 'string' || !data.html.trim() || data.html.length !== data.length ||
		Buffer.byteLength(data.html) > maxBytes) throw new Error('Empty, truncated or oversized snapshot.');
	if (typeof data.url !== 'string' || data.url.length > 8192 || typeof data.capturedAt !== 'string' ||
		!Number.isFinite(Date.parse(data.capturedAt))) throw new Error('Invalid capture metadata.');
	const url = canonicalUrl(data.url);
	if (!selected.doi && url !== canonicalUrl(selected.url)) throw new Error('Captured URL differs from the requested URL. Confirm the DOI or final URL.');
	const { document } = parseHTML(data.html);
	if (document.documentElement?.localName !== 'html' || !document.body.textContent.trim()) throw new Error('Missing HTML document or article body.');
	for (const node of document.querySelectorAll('iframe, frame, object, embed, base, template, style, input, textarea, select, svg script')) node.remove();
	// Some publishers wrap the paper in a form or place figures inside buttons.
	for (const node of document.querySelectorAll('form, button')) node.replaceWith(...Array.from(node.childNodes));
	for (const node of document.querySelectorAll('script')) {
		if (!/^math\/tex(?:;|$)/i.test(node.getAttribute('type')?.trim() ?? '')) node.remove();
		else node.removeAttribute('src');
	}
	for (const node of document.querySelectorAll('meta, link')) {
		if (node.localName === 'link' ? node.getAttribute('rel') !== 'canonical'
			: node.hasAttribute('http-equiv') || !/^(?:citation_|dc\.|prism\.|og:|description$|keywords$|author$|article:)/i.test(node.getAttribute('name') || node.getAttribute('property') || '')) node.remove();
	}
	for (const node of document.querySelectorAll('*')) {
		for (const { name, value } of Array.from(node.attributes)) {
			if (/^(?:on|srcdoc$|nonce$|data-.*(?:token|secret|session|password))/i.test(name) ||
				(/^(?:href|src|xlink:href|action|formaction)$/i.test(name) && /^\s*(?:javascript|vbscript):/i.test(value))) node.removeAttribute(name);
		}
	}
	const charset = document.createElement('meta');
	charset.setAttribute('charset', 'utf-8');
	const policy = document.createElement('meta');
	policy.setAttribute('http-equiv', 'Content-Security-Policy');
	policy.setAttribute('content', "default-src 'none'; base-uri 'none'; form-action 'none'");
	document.head.prepend(charset, policy);
	const html = '<!DOCTYPE html>\n' + document.documentElement.outerHTML;
	const htmlBytes = Buffer.byteLength(html);
	if (htmlBytes > maxBytes) throw new Error('Sanitized snapshot exceeds 30 MiB.');
	const metadata = { schemaVersion: 1, captureMethod: 'clipper-dom', captureAgent: 'codex-in-app-browser',
		sourceUrl: selected.url, url: data.url, baseURI: data.url, title: document.title.slice(0, 2048),
		capturedAt: new Date(data.capturedAt).toISOString(), charset: 'UTF-8', htmlFile: 'paper.html', htmlBytes, status: 'unchecked' };
	return { html, metadata };
}

async function captureOptions(options, resolution, data) {
	const { html, metadata } = prepareSnapshot(data, resolution.selected);
	await mkdir(options.outputDir, { recursive: true });
	const outputDir = await mkdtemp(path.join(options.outputDir, 'run-'));
	const folder = path.join(outputDir, 'capture');
	await mkdir(folder, { mode: 0o700 });
	const htmlPath = path.join(folder, metadata.htmlFile);
	await writeFile(htmlPath, html, { flag: 'wx', mode: 0o600 });
	await writeFile(htmlPath + '.json', JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
	// Reuse the file route and its DOI, content, image and Vault gates. Resolve titles once.
	return { query: options.query, htmlPath, outputDir, forwardArgs: ['--output-dir', outputDir, ...options.forward] };
}

const form = '<!doctype html><meta charset="utf-8"><title>Paper Clipper</title><h1>Paper Clipper</h1>' +
	'<form method="post" autocomplete="off"><label>Rendered article JSON<textarea name="payload" rows="6" cols="64" spellcheck="false" required></textarea></label>' +
	'<button type="submit">Save snapshot locally</button></form>';

async function receive(waitMs, pageUrl, ready) {
	// Only the caller gets this single-use address. Never serve captured HTML,
	// local paths, credentials or conversion results to a browser.
	const route = '/paper/' + randomBytes(24).toString('hex');
	let origin, claimed = false;
	const { promise, resolve, reject } = Promise.withResolvers();
	const server = createServer({ requestTimeout: waitMs, headersTimeout: Math.min(waitMs, 15000) }, async (req, res) => {
		const reply = (status, message, type = 'text/plain') => {
			res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
				// A no-referrer form sends Origin: null. Keep the origin and omit the one-use path.
				'Referrer-Policy': 'strict-origin', Connection: 'close', 'X-Content-Type-Options': 'nosniff',
				'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
			res.end(message);
		};
		if (!origin || req.url !== route || 'http://' + req.headers.host !== origin) return reply(404, 'Not found');
		if (claimed) return reply(409, 'Already submitted');
		if (req.method === 'GET') return reply(200, form, 'text/html');
		if (req.method !== 'POST' || req.headers.origin !== origin ||
				req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return reply(403, 'Local form required');
		const size = Number(req.headers['content-length']);
		if (!Number.isSafeInteger(size) || size <= 0 || size > maxFormBytes) return reply(413, 'Invalid form size');
		claimed = true;
		try {
			const parts = [];
			for await (const chunk of req) parts.push(chunk);
			const params = new URLSearchParams(Buffer.concat(parts).toString('utf8'));
			if (params.size !== 1 || !params.has('payload')) throw new Error('Invalid form');
			const data = JSON.parse(params.get('payload'));
			reply(202, 'Snapshot received. Check the local Paper Clipper result.');
			resolve(data);
		} catch {
			reply(400, 'Invalid snapshot');
			reject(new Error('Invalid snapshot submission.'));
		}
	});
	server.on('error', reject);
	const timer = setTimeout(() => {
		server.closeAllConnections();
		reject(new Error('Timed out waiting for the in-app browser snapshot.'));
	}, waitMs);
	try {
		server.listen(0, '127.0.0.1', () => {
			origin = 'http://127.0.0.1:' + server.address().port;
			try { ready({ event: 'ready', pageUrl, receiver: origin + route }); }
			catch (error) { reject(error); }
		});
		return await promise;
	} finally {
		clearTimeout(timer);
		server.close();
	}
}

export async function preflightBrowser(options) {
	await access(path.join(root, 'dist/cli.cjs'));
	if (options.archive) await validateVaultDestination(options.archive, [options.outputDir]);
}

export async function captureFromBrowser(options, resolution, ready = event => console.error(JSON.stringify(event))) {
	const snapshot = await receive(options.waitMs, resolution.selected.url, ready);
	return captureOptions(options, resolution, snapshot);
}

export async function saveFromBrowser(options, { ready, resolve = resolvePaper } = {}) {
	await preflightBrowser(options);
	const resolution = await resolve(options.query);
	if (resolution.status !== 'resolved') return { schemaVersion: 1, saved: false, output: null, resolution,
		status: resolution.status, exitCode: resolution.status === 'needs-selection' ? 3 : 1 };
	const capture = await captureFromBrowser(options, resolution, ready);
	return savePaper(capture, { resolve: async () => resolution });
}

export async function main(args = process.argv.slice(2)) {
	try {
		const options = parseOptions(args);
		if (options.help) { console.log(usage); return 0; }
		const result = await saveFromBrowser(options);
		console.log(JSON.stringify(result, null, 2));
		return result.exitCode;
	} catch (error) {
		console.log(JSON.stringify({ schemaVersion: 1, status: 'failed', exitCode: 1, saved: false, output: null,
			error: error.message, code: error.code, retryAfter: error.retryAfter }));
		return 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().then(code => { process.exitCode = code; });
}
