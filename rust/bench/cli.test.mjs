import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { checkPaper } from '../../scripts/check-paper.mjs';
import { resolvePaper } from '../../scripts/resolve-paper.mjs';
import { recoveryUrl } from '../../src/utils/image-sources.mjs';
import { plosFixture } from '../../scripts/fixtures/parity-plos.mjs';
import { digest, loopback } from './loopback.mjs';

const release = fileURLToPath(new URL('../target/release/', import.meta.url));
const bin = name => join(release, name + (process.platform === 'win32' ? '.exe' : ''));
const cli = bin('paper-clipper');
const disabled = { PAPER_CLIPPER_NODE: 'unavailable-node-for-native-tests' };
const fixture = plosFixture('hd-original');
await mkdir('output', { recursive: true });
const tmp = await mkdtemp(resolve('output/cli-contract-'));

function invoke(args, expected = 0, env = {}) {
	const child = spawnSync(cli, args, { cwd: tmp, encoding: 'utf8', timeout: 30000, windowsHide: true,
		env: { ...process.env, PAPER_CLIPPER_NODE: process.execPath, PAPER_CLIPPER_IMAGE_CACHE: 'off', ...env } });
	assert.equal(child.status, expected, child.error?.message ?? child.stderr.slice(-300));
	const result = JSON.parse(child.stdout);
	assert.equal(result.exitCode ?? expected, expected);
	return result;
}

test('explicit DOI lookup runs with no Node and keeps the full resolution contract', async () => {
	for (const query of ['10.1234/Example', 'doi: 10.1000/中文+A(B)/x%y', '10.1000/foo%2Fbar',
		'https://doi.org/10.1000/foo%2Fbar?utm_source=test', 'https://dx.doi.org/10.1234/Ex']) {
		const result = invoke(['save', query, '--resolve-only'], 0, disabled);
		assert.equal(result.status, 'resolved');
		assert.equal(result.saved, false);
		assert.equal(result.reportPath, undefined);
		assert.deepEqual(result.resolution, await resolvePaper(query));
	}
});

test('URL resolution, validation errors and machine exit codes', async () => {
	const url = 'https://example.org/post?a=3&utm_source=x#details';
	const result = invoke(['save', url, '--resolve-only']);
	assert.deepEqual(result.resolution, await resolvePaper(url));
	for (const args of [['save', '10.1234/id', '--html', 'invalid.html', '--resolve-only'],
		['save', 'file:///input'], ['browser', url, '--wait-ms', '0'], ['browser', url, '--no-assets', '--image-quality', 'hd']]) {
		assert.equal(invoke(args, 1).status, 'failed');
	}
	assert.equal(invoke(['check', 'absent.md'], 1, disabled).status, 'error');
	assert.equal(invoke(['check', '--unknown', 'absent.md'], 1, disabled).status, 'error');
});

test('title selection, missing metadata and a rate limit stop before capture', async () => {
	const preload = join(tmp, 'crossref.mjs');
	await writeFile(preload, `
		globalThis.fetch = async url => {
			if (url.hostname !== 'api.crossref.org') throw new Error('Unexpected request');
			const title = url.searchParams.get('query.title');
			if (title === 'limited') return new Response('', { status: 429, headers: { 'retry-after': '60' } });
			const items = title === 'unknown' ? [] : [
				{ DOI: '10.1234/test', type: 'journal-article', title: [title] }
			];
			return Response.json({ status: 'ok', message: { items } });
		};
	`, { flag: 'wx' });
	const env = { NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(preload)].filter(Boolean).join(' ') };
	for (const [title, status, code] of [['short', 'needs-selection', 3], ['unknown', 'not-found', 1], ['limited', 'failed', 1]]) {
		const result = invoke(['save', title, '-o', 'lookup'], code, env);
		assert.equal(result.status, status);
		assert.equal(result.saved, false);
		assert.deepEqual(JSON.parse(await readFile(result.reportPath, 'utf8')), result);
		if (title === 'limited') {
			assert.equal(result.code, 'resolver-rate-limited');
			assert.equal(result.retryAfter, '60');
		} else assert.equal(result.resolution.selected, null);
	}
});

test('save uses a validated export, enforces identity and protects an existing note', async () => {
	const { title, html, doi, source } = fixture;
	const file = join(tmp, '测试 article.html');
	await writeFile(file, html, { flag: 'wx' });
	await writeFile(file + '.json', JSON.stringify({ schemaVersion: 1, captureMethod: 'clipper-dom', url: source,
		title, capturedAt: '2026-10-07T12:44:00.000Z', charset: 'UTF-8', htmlFile: basename(file),
		htmlBytes: Buffer.byteLength(html) }), { flag: 'wx' });
	const args = ['--html', file, '-o', 'out'];
	const saved = invoke(['save', doi, ...args]);
	assert.equal(saved.status, 'saved');
	assert.deepEqual(JSON.parse(await readFile(saved.reportPath, 'utf8')), saved);
	const note = await readFile(saved.output);
	const attempt = JSON.parse(await readFile(saved.output + '.report.json', 'utf8')).attempts.at(-1);
	if (process.env.PAPER_CLIPPER_CONVERTER === 'rust') {
		assert.equal(attempt.converter.engine, 'rust');
		assert.ok(attempt.converter.blocks > 0 && attempt.converter.bytes > 0);
	}
	const reference = invoke(['save', doi, '--html', file, '-o', 'reference'], 0,
		{ PAPER_CLIPPER_CONVERTER: 'typescript' });
	assert.deepEqual(await readFile(reference.output), note);
	assert.deepEqual(reference.conversion.quality, saved.conversion.quality);
	assert.equal(JSON.parse(await readFile(reference.output + '.report.json', 'utf8')).attempts.at(-1).converter, undefined);
	const custom = join(tmp, 'title-only.json');
	await writeFile(custom, JSON.stringify({ noteNameFormat: '{{title}}', properties: [], noteContentFormat: '{{title}}' }), { flag: 'wx' });
	const incomplete = invoke(['save', doi, '--html', file, '--template', custom, '-o', 'custom'], 2);
	assert.equal(incomplete.status, 'incomplete');
	assert.equal(incomplete.output, null);
	assert.equal(invoke(['save', doi, ...args], 3).status, 'existing-unverified');
	assert.equal(invoke(['save', '10.1234/wrong', ...args, '--overwrite'], 2).status, 'incomplete');
	assert.deepEqual(await readFile(saved.output), note);
	const rejected = invoke(['save', 'https://example.org/wrong', ...args], 1);
	assert.equal(rejected.saved, false);
	assert.deepEqual(JSON.parse(await readFile(rejected.reportPath, 'utf8')), rejected);

	const vault = ['save', doi, '--html', file, '--vault', join(tmp, 'Vault')];
	assert.equal(invoke([...vault, '-o', 'remote'], 2).status, 'incomplete');
	const images = new Map([...fixture.responses].map(([url, item]) => ['/' + digest(url), item]));
	const requests = [];
	await loopback((req, res) => {
		requests.push(req.url);
		const item = images.get(req.url);
		if (!item) return res.writeHead(404).end();
		res.writeHead(200, { 'Content-Type': item.type, 'Content-Length': item.bytes.length }).end(item.bytes);
	}, async port => {
		const preload = '--import=' + new URL('./offline.mjs', import.meta.url).href;
		const env = { ...process.env, PAPER_CLIPPER_NODE: process.execPath, PAPER_CLIPPER_IMAGE_CACHE: 'off',
			PAPER_CLIPPER_IMAGE_ENGINE: 'rust', PAPER_TEST_PORT: String(port),
			NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ') };
		const archive = async () => {
			const args = [...vault, '-o', 'convert', '--download-assets'];
			const { stdout } = await promisify(execFile)(cli, args, { cwd: tmp, env, timeout: 30000, windowsHide: true });
			return JSON.parse(stdout);
		};
		const first = await archive();
		assert.equal(first.status, 'saved');
		assert.equal(first.conversion.archive.metadata.captured_at, '2026-10-07T12:44:00.000Z');
		await appendFile(first.output, '\nPersonal annotation.\n');
		const annotated = await readFile(first.output);
		const repeat = await archive();
		assert.equal(repeat.status, 'duplicate');
		assert.equal(repeat.saved, false);
		assert.equal(repeat.output, first.output);
		assert.deepEqual(await readFile(first.output), annotated);
		assert.deepEqual(requests.sort(), [...images.keys()].sort());
	});
});

const image = 'images/Fig-1.png';
async function inventory(source, url, note = '![Figure](images/Fig-1.png)', expected = Buffer.from('expected')) {
	const folder = await mkdtemp(join(tmp, 'archive-'));
	const item = { path: image, kind: 'display', size: expected.length, sha256: digest(expected), url };
	const integrity = { schemaVersion: 1, quality: 'hd', content: {}, source, markdownSha256: digest(note), files: [item] };
	await writeFile(join(folder, 'paper.md'), note, { flag: 'wx' });
	await writeFile(join(folder, 'checks.json'), JSON.stringify({ integrity }), { flag: 'wx' });
	return folder;
}

test('native recovery permits only the same source and figure combinations as the browser', async () => {
	const a = fixture.source, b = fixture.responses.keys().next().value;
	const sources = [[a, b], [a, b + '&signed=1'], [a, b.replace('g001', 'g010')],
		[a, b.replace('large', 'original')], [a, 'https://127.0.0.1/a.png'],
		['https://www.cell.com/article/a', 'https://www.cell.com/cms/id/asset/a/main.assets/s1.jpg'],
		['https://www.nature.com/articles/123', 'https://media.springernature.com/full/springer-static/image/abc/MediaObjects/Fig_1.png'],
		['https://www.biorxiv.org/content/10.1234/abc', 'https://www.biorxiv.org/content/biorxiv/early/2024/01/01/123.004/F1.large.jpg'],
		['https://pmc.ncbi.nlm.nih.gov/articles/PMC123/', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC124/bin/f1.jpg'],
		['https://www.sciencedirect.com/science/article/pii/S123', 'https://ars.els-cdn.com/content/image/1-s2.0-S123-gr1_lrg.jpg'],
		['https://www.science.org/doi/full/10.1234/foo', 'https://www.science.org/doi/10.1234/foo/images/f1.png']];
	for (const [source, url] of sources) {
		const folder = await inventory(source, url);
		const report = invoke(['check', folder, '--json'], 2, disabled);
		assert.deepEqual(report, await checkPaper(folder));
		assert.equal(report.files[0].url, recoveryUrl(url, source, image, false));
	}
});

test('repair neither guesses an unreferenced URL nor overwrites a conflict', async () => {
	const url = fixture.responses.keys().next().value;
	const folder = await inventory(fixture.source, url, 'Only code: `![x](images/Fig-1.png)`');
	assert.deepEqual(invoke(['repair', folder], 2, disabled).repairable, []);
	const conflict = await inventory(fixture.source, url);
	await mkdir(join(conflict, 'images'));
	await writeFile(join(conflict, image), 'manual', { flag: 'wx' });
	assert.deepEqual(invoke(['repair', conflict], 2, disabled).conflicts, [image]);
	assert.equal(await readFile(join(conflict, image), 'utf8'), 'manual');
});

test('repair rejects a same-size image with a changed digest and leaves the target missing', async () => {
	const [url, { bytes }] = fixture.responses.entries().next().value;
	const folder = await inventory(fixture.source, url, undefined, bytes);
	assert.deepEqual(invoke(['check', folder], 2, disabled).repairable, [image]);
	const changed = Buffer.from(bytes);
	changed[changed.length - 1] ^= 1;
	const requests = [];
	await loopback((req, res) => {
		requests.push(req.url);
		res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': changed.length }).end(changed);
	}, async port => {
		const args = [String(port), 'off', '--repair', folder];
		await assert.rejects(promisify(execFile)(bin('examples/replay'), args, { timeout: 15000, windowsHide: true }), error => {
			assert.equal(error.code, 2);
			const report = JSON.parse(error.stdout);
			assert.deepEqual(report.failed, [image]);
			assert.deepEqual(report.restored, []);
			assert.deepEqual(report.missing, [image]);
			return true;
		});
	});
	assert.deepEqual(requests, ['/' + digest(url)]);
	await assert.rejects(readFile(join(folder, image)), { code: 'ENOENT' });
});
