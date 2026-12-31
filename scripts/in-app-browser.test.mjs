import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { parseOptions, prepareSnapshot, saveFromBrowser } from './in-app-browser.mjs';
import { readExportPair } from './import-papers.mjs';

const url = 'https://example.org/article?id=10.1234/test';
const doi = '10.1234/test';
const prose = 'The study compares observations across multiple spatial scales and different observation periods. '.repeat(80);
const content = '<h1>Rendered landscape paper</h1><h2>Methods</h2><p>' + prose + '</p><h2>Results</h2><p>' + prose + '</p>';
const html = '<!doctype html><html><head><title>Rendered landscape paper</title><meta name="citation_doi" content="' + doi +
	'"><meta name="citation_author" content="A. Researcher"></head><body><main><article>' + content + '</article></main></body></html>';
const capture = (value = html) => ({ html: value, length: value.length, url, capturedAt: '2025-01-01T00:00:00Z' });
let directory;
before(async () => {
	const parent = fileURLToPath(new URL('../output/browser-fetch/tests/', import.meta.url));
	await mkdir(parent, { recursive: true });
	directory = await mkdtemp(path.join(parent, 'in-app-'));
});
const options = (query = doi, ...args) => parseOptions([query, '-o', directory, ...args]);
function start(config, resolve) {
	const { promise, resolve: notify } = Promise.withResolvers();
	const result = saveFromBrowser(config, { ready: notify, resolve });
	return { ready: Promise.race([promise, result.then(() => { throw new Error('Exited before ready'); })]), result };
}
function submit(receiver, payload, origin = new URL(receiver).origin) {
	return fetch(receiver, { method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ payload: JSON.stringify(payload) }) });
}

test('images default on, text-only is explicit, and incompatible CLI options fail before capture', () => {
	assert.ok(options().forward.includes('--download-assets'));
	assert.deepEqual(options(doi, '--image-quality', 'hd').forward.slice(-2), ['--image-quality', 'hd']);
	assert.throws(() => options(doi, '--no-assets', '--image-quality', 'hd'), /no-assets/);
	assert.throws(() => options(doi, '--image-quality', 'unknown'), /image-quality/);
	assert.ok(!options(doi, '--no-assets').forward.includes('--download-assets'));
	assert.throws(() => options(doi, '--no-assets', '--download-assets'));
	assert.throws(() => options(doi, '--wait-ms', '0'));
	assert.throws(() => options(doi, '--vault', directory));
	assert.throws(() => options(doi, '--fetch', 'http'));
	assert.throws(() => options(doi, '--papers-dir', 'Papers'));
});

test('snapshot keeps article metadata and TeX, stripping active content and form data', () => {
	const dirty = html.replace('</head>', '<meta http-equiv="refresh" content="private"><base href="https://bad.example/"></head>')
		.replace('</article>', '<script>private</script><script type="math/tex">x^2</script><p onclick="private">Text</p>' +
			'<form action="private"><input value="private"><button value="private"><img src="/figure.png"></button></form>' +
			'<textarea>private</textarea><iframe src="private"></iframe><a href="javascript:private">Link</a></article>');
	const snap = prepareSnapshot(capture(dirty), { url });
	assert.doesNotMatch(snap.html, /private|bad\.example/);
	assert.match(snap.html, /math\/tex/);
	assert.match(snap.html, /src="\/figure\.png"/);
	assert.equal(snap.metadata.htmlBytes, Buffer.byteLength(snap.html));
	assert.equal(parseHTML(snap.html).document.querySelector('meta[name=citation_doi]').getAttribute('content'), doi);
	assert.throws(() => prepareSnapshot({ ...capture(), length: 2 }, { url }), /truncated/);
	assert.throws(() => prepareSnapshot({ ...capture(), url: 'file:///no' }, { doi }), /HTTP/);
	assert.throws(() => prepareSnapshot(capture(), { url: 'https://example.org/unrelated' }), /differs/);
});

test('one local form, one title resolution and real conversion without fetching the article', async () => {
	let resolutions = 0;
	const { ready, result } = start(options('A long descriptive journal article title for the test'), async () => {
		resolutions++;
		return { status: 'resolved', selected: { doi, url: 'https://doi.org/' + doi } };
	});
	const { receiver, pageUrl } = await ready;
	assert.equal(pageUrl, 'https://doi.org/' + doi);
	assert.equal(new URL(receiver).hostname, '127.0.0.1');
	const form = await fetch(receiver);
	assert.match(await form.text(), /Rendered article JSON/);
	assert.match(form.headers.get('content-security-policy'), /frame-ancestors 'none'/);
	assert.equal(form.headers.get('referrer-policy'), 'strict-origin');
	assert.equal((await fetch(receiver + 'x')).status, 404);
	assert.equal((await submit(receiver, capture(), 'null')).status, 403);
	assert.equal((await submit(receiver, capture(), 'https://example.org')).status, 403);
	assert.equal((await submit(receiver, capture())).status, 202);
	const saved = await result;
	assert.equal(saved.status, 'saved', saved.error);
	assert.equal(saved.conversion.quality.paperIdentity.status, 'passed');
	assert.equal(saved.conversion.assets.requested, true);
	assert.equal(resolutions, 1);
	const markdown = await readFile(saved.output, 'utf8');
	assert.match(markdown, /A\. Researcher/);
	assert.match(markdown, /## Results/);
	const pair = await readExportPair(saved.conversion.input);
	assert.equal(pair.metadata.captureAgent, 'codex-in-app-browser');
	assert.equal(pair.metadata.url, url);
	await assert.rejects(fetch(receiver));
});

test('explicit Vault receives the verified article once and keeps its original capture time', async () => {
	const vault = path.join(directory, 'Vault');
	const config = parseOptions([doi, '-o', path.join(directory, 'convert'), '--vault', vault]);
	const save = async () => {
		const { ready, result } = start(config);
		assert.equal((await submit((await ready).receiver, capture())).status, 202);
		return result;
	};
	const first = await save();
	assert.equal(first.status, 'saved', first.error);
	assert.ok(first.output.startsWith(vault + path.sep));
	assert.equal(first.conversion.archive.paperIdentity.expected, doi);
	assert.equal(first.conversion.archive.metadata.captured_at, '2025-01-01T00:00:00.000Z');
	const original = await stat(first.output);
	const second = await save();
	assert.equal(second.status, 'duplicate');
	assert.equal(second.output, first.output);
	assert.equal((await stat(first.output)).mtimeMs, original.mtimeMs);
});

test('DOI mismatch cannot publish, and timeout or ambiguous title never starts acquisition elsewhere', async () => {
	const { ready, result } = start(options('10.1234/wrong', '--no-assets'));
	const { receiver } = await ready;
	await submit(receiver, capture());
	const report = await result;
	assert.equal(report.status, 'incomplete');
	assert.ok(report.conversion.quality.reasons.includes('paper-identity'));
	assert.equal(report.saved, false);
	await assert.rejects(stat(report.conversion.output), { code: 'ENOENT' });
	await assert.rejects(saveFromBrowser(options(doi, '--wait-ms', '50'), { ready() {} }), /Timed out/);
	const unresolved = await saveFromBrowser(options('Short'), {
		resolve: async () => ({ status: 'needs-selection', candidates: [] }), ready: () => assert.fail(),
	});
	assert.equal(unresolved.status, 'needs-selection');
});

test('Skill reuses only completed images after interruption and reports rate limiting without retry storms', async t => {
	const old = process.env.PAPER_CLIPPER_IMAGE_CACHE;
	process.env.PAPER_CLIPPER_IMAGE_CACHE = path.join(directory, 'resume-cache');
	t.after(() => {
		if (old === undefined) delete process.env.PAPER_CLIPPER_IMAGE_CACHE;
		else process.env.PAPER_CLIPPER_IMAGE_CACHE = old;
	});
	const requests = [];
	const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDXsAAAAASUVORK5CYII=', 'base64');
	t.mock.method(https, 'get', (target, _options, callback) => {
		requests.push(target.pathname);
		const response = Readable.from([png]);
		response.statusCode = target.hostname === 'busy.example.org' ? 429 : requests.length === 2 ? 403 : 200;
		response.headers = { 'content-type': 'image/png', 'retry-after': '3600' };
		queueMicrotask(() => callback(response));
		return new EventEmitter();
	});
	const save = async host => {
		const images = ['a', 'b'].map(id => '<img alt="Site ' + id + '" src="https://' + host + '/' + id + '.png">').join('');
		const snapshot = capture(html.replace('</article>', images + '</article>'));
		const { ready, result } = start(options());
		await submit((await ready).receiver, { ...snapshot, url: 'https://example.org/article/12345' });
		return result;
	};
	const first = await save('cdn.example.org');
	assert.equal(first.status, 'incomplete');
	assert.equal(first.conversion.assets.downloaded, 1);
	const resumed = await save('cdn.example.org');
	assert.equal(resumed.status, 'saved');
	assert.equal(resumed.conversion.assets.transfer.hits, 1);
	assert.deepEqual(requests, ['/a.png', '/b.png', '/b.png']);
	const limited = await save('busy.example.org');
	assert.equal(limited.status, 'incomplete');
	assert.equal(limited.code, 'image-rate-limited');
	assert.ok(Date.parse(limited.retryAfter) > Date.now());
	assert.equal(requests.length, 4);
});

test('URL capture remains text-only on request and each run gets a fresh directory', async () => {
	const paths = new Set();
	for (let n = 0; n < 2; n++) {
		const { ready, result } = start(options(url, '--no-assets'));
		await submit((await ready).receiver, capture(html.replace('</article>', '<img alt="Landscape" src="https://example.org/figure.png"></article>')));
		const saved = await result;
		assert.equal(saved.status, 'saved', saved.error);
		assert.equal(saved.conversion.assets, undefined);
		assert.match(await readFile(saved.output, 'utf8'), /https:\/\/example.org\/figure.png/);
		paths.add(saved.output);
	}
	assert.equal(paths.size, 2);
});
