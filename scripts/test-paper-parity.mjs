// Offline parity check for built Chrome assets, clip-paper and the Skill receiver.
// Never invoke a browser, use a live profile, or contact a publisher from this test.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseOptions as clipOptions, clipPaper } from './clip-paper.mjs';
import { parseOptions as skillOptions, saveFromBrowser } from './in-app-browser.mjs';
import { checkPaper } from './check-paper.mjs';
import { imagePath } from '../src/utils/paper-integrity.mjs';
import { saveChrome } from './fixtures/parity-chrome.mjs';
import { compareSaves, compareZip, inspectSave, sha256, verifyRecovery, verifySample } from './fixtures/parity-checks.mjs';
import { plosFixture } from './fixtures/parity-plos.mjs';
import { publisherFixtures } from './fixtures/parity-publishers.mjs';
import { corpusCases } from './fixtures/parity-corpus.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// Each path must independently request every fixture. Never read, replace
// or populate the user's persistent download cache during a replay.
process.env.PAPER_CLIPPER_IMAGE_CACHE = 'off';
process.env.PAPER_CLIPPER_IMAGE_ENGINE = 'typescript';

async function recordedSample(directory) {
	const dir = resolve(directory);
	const inventory = await checkPaper(dir);
	const baseline = await inspectSave(dir, { inventory });
	const { source, doi } = baseline.identity;
	assert.equal(new URL(source).origin, 'https://journals.plos.org', 'Expected a PLOS run');
	const capture = join(dir, 'capture');
	const read = async (file, limit) => {
		const stat = await lstat(file);
		assert.ok(stat.isFile() && stat.size <= limit, 'Invalid replay file');
		return readFile(file);
	};
	assert.ok((await lstat(capture)).isDirectory());
	const metadata = JSON.parse(await read(join(capture, 'paper.html.json'), 65536));
	const html = await read(join(capture, 'paper.html'), 30 * 1024 * 1024);
	assert.equal(metadata.captureAgent, 'codex-in-app-browser');
	assert.equal(metadata.url, source);
	assert.equal(metadata.htmlBytes, html.length);
	const responses = new Map();
	for (const file of inventory.files) {
		assert.ok(file.url && !responses.has(file.url), 'Missing or repeated recorded image URL');
		const bytes = await read(join(dir, ...imagePath(file.path)), file.size);
		assert.equal(sha256(bytes), file.sha256);
		responses.set(file.url, { bytes, type: file.kind === 'tiff' ? 'image/tiff' : 'image/png' });
	}
	return { source, doi, html: html.toString(), quality: baseline.quality, responses, baseline };
}

// Replace the HTTP response boundary, leaving the CLI downloader, MIME checks,
// resolution policy and disk writes intact. An unrecorded request must fail
// even if a subsequent fallback could have hidden it.
async function replay(sample, route, save) {
	const requests = [];
	const lookup = url => {
		requests.push(String(url));
		return sample.responses.get(String(url)) ?? { status: 404 };
	};
	const get = (url, _options, callback) => {
		const { bytes, status = 200, type } = lookup(url);
		const response = Readable.from(bytes ? [bytes] : []);
		response.statusCode = status;
		response.headers = { 'content-type': type };
		queueMicrotask(() => callback(response));
		return new EventEmitter();
	};
	const imageResponse = async url => {
		const { bytes, status = 200, type } = lookup(url);
		return new Response(bytes, { status, headers: { 'Content-Type': type ?? 'text/plain' } });
	};
	const localFetch = globalThis.fetch;
	const guards = [mock.method(https, 'get', get), mock.method(http, 'get', get),
		mock.method(globalThis, 'fetch', (url, options) => {
			const target = new URL(url);
			assert.ok(target.protocol === 'http:' && target.hostname === '127.0.0.1' &&
				options?.redirect === 'error' && options.method === 'POST', 'Unexpected network request in offline replay');
			return localFetch(url, options);
		})];
	try {
		const useRust = values['rust-images'] && (route === 'Skill' || route === 'CLI');
		const result = useRust
			? await (await import('../rust/bench/loopback.mjs')).replayImages(sample.responses.keys(), lookup, () => save(imageResponse))
			: await save(imageResponse);
		assert.deepEqual(requests.sort().map(sha256), [...sample.responses.keys()].sort().map(sha256),
			route + ' requested wrong or duplicate assets (' + requests.length + '/' + sample.responses.size + ')');
		return result;
	} finally {
		for (const guard of guards) guard.mock.restore();
	}
}

async function submitSnapshot({ doi, html, source }, dir, flags) {
	const { promise, resolve: notify } = Promise.withResolvers();
	const options = skillOptions([doi, '--output-dir', dir, '--wait-ms', '15000', ...flags]);
	const result = saveFromBrowser(options, { ready: notify });
	const { receiver } = await Promise.race([promise, result.then(() => { throw new Error('Skill exited before capture'); })]);
	const { origin, hostname } = new URL(receiver);
	assert.equal(hostname, '127.0.0.1');
	const payload = JSON.stringify({ html, length: html.length, url: source, capturedAt: new Date().toISOString() });
	const response = await fetch(receiver, { method: 'POST', redirect: 'error', headers: { Origin: origin },
		body: new URLSearchParams({ payload }) });
	await response.text();
	assert.equal(response.status, 202);
	const saved = await result;
	assert.equal(saved.status, 'saved', saved.error ?? 'Skill status ' + saved.status);
	assert.equal(saved.conversion.quality.paperIdentity.status, 'passed');
	return dirname(saved.output);
}

async function runSample(sample, run) {
	const { source, quality, baseline } = sample;
	const dir = join(run, sample.id ?? quality);
	const flags = quality === 'hd-original' ? [] : ['--image-quality', quality];
	const skill = await replay(sample, 'Skill', () => submitSnapshot(sample, join(dir, 'skill'), flags));
	const reference = await inspectSave(skill, { markers: sample.markers });
	if (baseline) compareSaves(baseline, reference, 'Recorded Skill');
	const capture = join(skill, 'capture', 'paper.html');
	const cli = join(dir, 'cli');
	const cliResult = await replay(sample, 'CLI', () => clipPaper(clipOptions([source,
		'--html', capture, '--template', join(root, 'scripts/in-app-paper.json'), '--download-assets',
		'--output', join(cli, 'paper.md'), ...flags])));
	assert.equal(cliResult.exitCode, 0, cliResult.report.error);
	compareSaves(reference, await inspectSave(cli), 'CLI');

	const html = await readFile(capture, 'utf8');
	const chrome = format => replay(sample, 'Chrome ' + format, imageResponse =>
		saveChrome({ source, html, quality: flags.length ? quality : undefined, format, imageResponse }));
	const folder = await chrome('directory');
	const extension = join(dir, 'chrome', folder.name);
	for (const [name, bytes] of folder.files) {
		const file = join(extension, name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, bytes, { flag: 'wx' });
	}
	compareSaves(reference, await inspectSave(extension, { chrome: true }), 'Chrome directory');
	const archive = await chrome('zip');
	compareZip(folder, archive);
	const zip = join(dir, 'chrome', archive.name);
	await writeFile(zip, archive.zip, { flag: 'wx' });
	const paths = Object.fromEntries(Object.entries({ skill, cli, extension, zip }).map(([key, path]) =>
		[key, relative(run, path).replaceAll('\\', '/')]));
	const repair = quality === 'hd-original' ? await verifyRecovery(folder.files, sample.responses) : undefined;
	verifySample(sample, reference);
	return { status: 'passed', inputSha256: sha256(html), paths, repair, ...reference };
}

const { values } = parseArgs({ options: {
	'rust-images': { type: 'boolean' }, 'compare-rust': { type: 'boolean' },
	replay: { type: 'string' }, 'compare-cli': { type: 'string' }, corpus: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} });
if (values.help) {
	console.log('node scripts/test-paper-parity.mjs [--rust-images | --compare-rust] [--corpus <directory> | --replay <PLOS Skill run directory> [--compare-cli <CLI directory>]]');
} else {
	if (values['compare-rust']) {
		if (values['rust-images'] || values.replay !== undefined) throw new Error('Compare Rust against a TypeScript synthetic or corpus run.');
		process.env.PAPER_CLIPPER_CONVERTER = 'typescript';
	}
	const parent = join(root, 'output/paper-parity');
	await mkdir(parent, { recursive: true });
	const run = await mkdtemp(join(parent, 'run-'));
	const report = { schemaVersion: 1, mode: values.corpus ? 'corpus' : values.replay ? 'recorded' : 'synthetic', status: 'failed', cases: [] };
	console.log('Paper parity:', run);
	if (values['rust-images']) report.imageEngine = 'rust';
	try {
		const cli = values['compare-cli'];
		if (values.replay === '' || cli === '' || (cli && !values.replay)) throw new Error('Provide a Skill directory with --replay before --compare-cli.');
		if (values.corpus === '' || (values.corpus && values.replay)) throw new Error('Use --corpus <directory> separately from --replay.');
		const cases = values.corpus ? await corpusCases(values.corpus) : values.replay ? [await recordedSample(values.replay)]
			: [...['hd-original', 'hd', 'standard'].map(plosFixture), ...publisherFixtures()];
		for (const sample of cases) {
			const { id = sample.quality, publisher, doi } = sample;
			try {
				if (cli) {
					compareSaves(sample.baseline, await inspectSave(cli), 'Independent CLI');
					report.independentCli = 'passed';
				}
				const result = await runSample(sample.load ? { ...sample, ...await sample.load() } : sample, run);
				report.cases.push({ id, publisher, ...result });
				console.log(id, 'passed: Skill, CLI, Chrome folder and ZIP,', result.files.length, 'image file(s)');
			} catch (error) {
				const message = error.message.split('\n')[0].slice(0, 240);
				report.cases.push({ id, publisher, doi, status: 'failed', error: message });
				console.error(id, message, error.stack?.split('\n').find(line => line.includes('    at ')));
			}
		}
		const failures = report.cases.filter(entry => entry.status === 'failed');
		if (failures.length) throw new Error(failures.length + ' paper parity case(s) failed');
		report.status = 'passed';
	} catch (error) {
		report.error = error.message;
		console.error(error.message);
		process.exitCode = 1;
	} finally {
		await writeFile(join(run, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
	}
	if (values['compare-rust'] && report.status === 'passed') {
		const args = [join(root, 'rust/bench/cli-parity.mjs'), run];
		if (values.corpus) args.push(resolve(values.corpus));
		execFileSync(process.execPath, args, { stdio: 'inherit', windowsHide: true,
			env: { ...process.env, PAPER_CLIPPER_CONVERTER: 'rust' } });
	}
}
