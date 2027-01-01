// Exercise the release executable with one immutable PLOS export. Faults are
// confined to child processes and image requests can only reach loopback.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ConversionSession, convertBuiltins } from '../../scripts/paper-converter.mjs';
import { clipPaper, parseOptions } from '../../scripts/clip-paper.mjs';
import { plosFixture } from '../../scripts/fixtures/parity-plos.mjs';
import { digest, loopback } from './loopback.mjs';

const cli = fileURLToPath(new URL('../target/release/paper-clipper' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
const template = fileURLToPath(new URL('../../scripts/in-app-paper.json', import.meta.url));
const preload = name => '--import=' + new URL(name, import.meta.url).href;
const paper = plosFixture('hd-original');
await mkdir('output', { recursive: true });
const tmp = await mkdtemp(resolve('output/cli-contract-'));
const source = join(tmp, 'source.html');
const read = async file => JSON.parse(await readFile(file, 'utf8'));
await writeFile(source, paper.html, { flag: 'wx' });
await writeFile(source + '.json', JSON.stringify({ schemaVersion: 1, captureMethod: 'clipper-dom', url: paper.source,
	title: paper.title, capturedAt: '2026-10-07T12:44:00.000Z', charset: 'UTF-8', htmlFile: 'source.html',
	htmlBytes: Buffer.byteLength(paper.html) }), { flag: 'wx' });

async function call(args, { fault, code = 0, converter = 'auto', imageFault, port, node = process.execPath } = {}) {
	const imports = [process.env.NODE_OPTIONS, port && !imageFault && preload('./offline.mjs'), fault && preload('./fault.mjs')];
	const env = { ...process.env, PAPER_CLIPPER_NODE: node, PAPER_CLIPPER_CONVERTER: converter,
		PAPER_CLIPPER_IMAGE_ENGINE: 'auto', PAPER_CLIPPER_IMAGE_CACHE: 'off', PAPER_TEST_FAULT: fault ?? '',
		PAPER_TEST_IMAGE_FAULT: imageFault ?? '', PAPER_TEST_PORT: String(port ?? ''), NODE_OPTIONS: imports.filter(Boolean).join(' ') };
	let output;
	try {
		output = await promisify(execFile)(cli, args, { cwd: tmp, env, timeout: 45000, windowsHide: true });
		assert.equal(code, 0, 'Expected a non-zero exit');
	} catch (error) {
		assert.equal(error.code, code, error.stderr?.slice(-500) ?? error.message);
		output = error;
	}
	const result = JSON.parse(output.stdout);
	if (result.reportPath) assert.deepEqual(result, await read(result.reportPath));
	return result;
}

const save = (name, options, flags = [], doi = paper.doi) =>
	call(['save', doi, '--html', source, '-o', name, ...flags], options);

test('batch sessions isolate articles, recover on the next item and release the worker', async () => {
	const session = new ConversionSession();
	const item = { htmlPath: source, url: paper.source, templates: [template], maxBytes: 8 * 1024 * 1024 };
	const other = join(tmp, 'other.html');
	await writeFile(other, '<html><head><title>Next article</title></head><body><article>' +
		'<h1>Next article</h1><p>Distinct second paper.</p></article></body></html>', { flag: 'wx' });
	try {
		for (const mode of ['typescript-reuse', 'rust']) {
			const first = await convertBuiltins(item, 20000, mode, {}, session);
			const second = { ...item, htmlPath: other, url: 'https://example.org/next' };
			const different = await convertBuiltins(second, 20000, mode, {}, session);
			assert.match(different[0], /Distinct second paper/);
			assert.deepEqual(different, await convertBuiltins(second, 20000, mode, {}));
			assert.deepEqual(await convertBuiltins(item, 20000, mode, {}, session), first);
			await assert.rejects(convertBuiltins({ ...item, maxBytes: 1 }, 20000, mode, {}, session), /conversion failed/);
			assert.deepEqual(await convertBuiltins(item, 20000, mode, {}, session), first);
		}
		await session.close();
		const failed = {};
		assert.equal(await convertBuiltins(item, 1, 'auto', failed, session), null);
		assert.equal(failed.converter.fallback, 'worker-timeout');
		const attempt = {};
		await convertBuiltins(item, 20000, 'auto', attempt, session);
		assert.equal(attempt.converter.engine, 'rust');
	} finally {
		await session.close();
	}
});

test('an invalid batch body retires the session before the reference retry', async () => {
	const previous = process.env.PAPER_CLIPPER_CONVERTER;
	process.env.PAPER_CLIPPER_CONVERTER = 'auto';
	const session = {
		closed: false,
		async convert() { return { results: ['Truncated'], stats: { engine: 'rust' } }; },
		async close() { this.closed = true; },
	};
	try {
		const config = parseOptions([paper.source, '--html', source, '-o', join(tmp, 'bad-batch.md')]);
		const { exitCode, report } = await clipPaper(config, session);
		assert.equal(exitCode, 0);
		assert.equal(report.attempts[0].converter.fallback, 'quality-mismatch');
		assert.equal(session.closed, true);
	} finally {
		if (previous === undefined) delete process.env.PAPER_CLIPPER_CONVERTER;
		else process.env.PAPER_CLIPPER_CONVERTER = previous;
	}
});

test('offline doctor probes the runtime, Wasm and both CLIs without a paper', async () => {
	const info = await call(['doctor']);
	assert.equal(info.status, 'ok');
	assert.equal(info.node, process.version);
	assert.ok(info.cliVersion && info.images && info.typescript);
	assert.deepEqual(info.renderer, { protocol: 1, wasmVersion: 1 });
	const bad = await call(['doctor'], { fault: 'wasm', code: 2 });
	assert.equal(bad.status, 'attention');
	assert.equal(bad.renderer.reason, 'wasm-error');
	assert.equal((await call(['doctor'], { node: join(tmp, 'absent-node'), code: 1 })).status, 'error');
});

test('TypeScript reuse renders both templates without Wasm and requires its own worker', async () => {
	const converter = 'typescript-reuse';
	const settings = { converter, fault: 'missing' };
	const info = await call(['doctor'], settings);
	assert.deepEqual(info.renderer, { protocol: 1, engine: converter });
	const flags = ['--template', template];
	const reference = await save('original', { converter: 'typescript' }, flags);
	const reused = await save('reused', settings, flags);
	assert.equal(reused.conversion.converter.engine, converter);
	assert.equal(reused.conversion.converter.blocks, 0);
	assert.equal(reused.conversion.converter.bytes, 0);
	assert.ok(reused.conversion.converter.readerBytes > 0);
	assert.deepEqual(await readFile(reused.output), await readFile(reference.output));
	assert.deepEqual(reused.conversion.quality, reference.conversion.quality);
	const missing = await save('missing-worker', { converter, fault: 'no-worker', code: 1 });
	assert.equal(missing.saved, false);
});

test('a changed output body is checked independently of the accepted extraction', async () => {
	const flags = ['--template', template];
	const fault = 'damaged-output';
	const strict = await save('damaged', { fault, converter: 'rust', code: 2 }, flags);
	assert.equal(strict.saved, false);
	assert.ok(strict.conversion.quality.reasons.includes('output-too-short'));
	const recovered = await save('rechecked', { fault }, flags);
	assert.equal(recovered.conversion.converter.fallback, 'quality-mismatch');
	assert.equal(recovered.status, 'saved');
});

test('auto recovers once from broken workers on the retained HTML', async t => {
	const baseline = await save('reference', { converter: 'typescript', fault: 'start' });
	assert.equal(baseline.status, 'saved');
	assert.equal(baseline.conversion.converter, undefined);
	const expected = await readFile(baseline.output);
	const cases = {
		missing: 'wasm-missing', 'no-worker': 'worker-missing', wasm: 'wasm-error', start: 'worker-start',
		throw: 'worker-error', memory: 'worker-memory', exit: 'worker-exit', 'late-error': 'worker-exit',
		old: 'invalid-response', silent: 'invalid-response', partial: 'invalid-response', double: 'invalid-response',
		'null-error': 'worker-error', sparse: 'invalid-response', 'bad-stats': 'invalid-response',
		'wrong-engine': 'invalid-response',
		oversized: 'invalid-response', truncated: 'quality-mismatch', hang: 'worker-timeout',
	};
	for (const [fault, fallback] of Object.entries(cases)) {
		await t.test(fault, async () => {
			const result = await save(fault, { fault }, fault === 'hang' ? ['--timeout', '6000'] : []);
			assert.equal(result.status, 'saved', result.error);
			assert.deepEqual(result.conversion.converter, { engine: 'typescript', fallback });
			assert.deepEqual(result.conversion.quality, baseline.conversion.quality);
			assert.deepEqual(await readFile(result.output), expected);
			const report = await read(result.conversion.paperReport);
			assert.equal(report.attempts.length, 1);
			assert.deepEqual(report.attempts[0].converter, result.conversion.converter);
			assert.equal(await readFile(report.attempts[0].html, 'utf8'), paper.html);
			assert.equal((await readdir(result.output + '.runs')).filter(name => name.startsWith('run-')).length, 1);
		});
	}
});

test('forced Rust fails closed, and automatic recovery cannot bypass identity or publish partial results', async () => {
	const strict = await save('forced', { converter: 'rust', fault: 'wasm', code: 1 });
	assert.equal(strict.saved, false);
	assert.match(strict.conversion.error, /wasm-error/);
	const wrong = await save('identity', { fault: 'wasm', code: 2 }, [], '10.1234/wrong');
	assert.equal(wrong.saved, false);
	assert.ok(wrong.conversion.quality.reasons.includes('paper-identity'));
	const both = await save('both', { fault: 'both', code: 1 });
	assert.equal(both.saved, false);
	assert.equal(both.conversion.converter.fallback, 'worker-start');
	assert.match(both.conversion.error, /Reference conversion stopped/);
	for (const name of ['identity', 'forced', 'both']) {
		assert.deepEqual((await readdir(join(tmp, name))).filter(file => file.endsWith('.md')), []);
	}
});

test('fallback downloads once and publishes a single verified Vault note', async () => {
	const routes = new Map([...paper.responses].map(([url, image]) => ['/' + digest(url), image]));
	const requests = [];
	await loopback((request, response) => {
		requests.push(request.url);
		const image = routes.get(request.url);
		if (!image) return response.writeHead(404).end();
		response.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes.length }).end(image.bytes);
	}, async port => {
		for (const imageFault of [undefined, 'spawn', 'sync']) {
			const name = imageFault ?? 'native';
			const result = await save(name, { fault: 'wasm', port, imageFault },
				['--download-assets', '--template', template, '--vault', join(tmp, 'Vault-' + name)]);
			assert.equal(result.status, 'saved', result.error);
			assert.equal(result.conversion.converter.fallback, 'wasm-error');
			assert.equal(result.conversion.assets.fallback, imageFault && 'worker-start');
			assert.equal(result.conversion.archive.status, 'archived');
			assert.deepEqual(requests.splice(0).sort(), [...routes.keys()].sort());
			assert.deepEqual(result.conversion.integrity.files.map(f => f.sha256).sort(),
				[...routes.values()].map(image => digest(image.bytes)).sort());
		}
		const stopped = await save('interrupted', { fault: 'wasm', port, imageFault: 'exit', code: 2 },
			['--download-assets', '--vault', join(tmp, 'Vault-interrupted')]);
		assert.equal(stopped.saved, false);
		assert.equal(stopped.conversion.assets.paused, true);
		assert.equal(stopped.conversion.archive.status, 'blocked');
		assert.equal(requests.length, 0, 'No TypeScript replay after an uncertain image request');
	});
});
