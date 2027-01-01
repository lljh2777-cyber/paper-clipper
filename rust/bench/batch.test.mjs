// Exercise the public importer, including a failure between valid captures.
// Each mode gets a fresh process and a private destination.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { plosFixture } from '../../scripts/fixtures/parity-plos.mjs';
import { publisherFixtures } from '../../scripts/fixtures/parity-publishers.mjs';
import { digest, loopback } from './loopback.mjs';

async function capture(folder, name, paper) {
	const htmlFile = name + '.html';
	const file = join(folder, htmlFile);
	await writeFile(file, paper.html, { flag: 'wx' });
	await writeFile(file + '.json', JSON.stringify({
		schemaVersion: 1, captureMethod: 'clipper-dom', title: paper.title, url: paper.source,
		capturedAt: '2026-10-07T12:44:00.000Z', charset: 'UTF-8', htmlFile, htmlBytes: Buffer.byteLength(paper.html),
	}), { flag: 'wx' });
}

async function checkBatch(input, output, engine, port) {
	await mkdir(output);
	const existing = join(output, '03-existing.md');
	await writeFile(existing, 'keep me', { flag: 'wx' });
	const env = {
		...process.env, PAPER_CLIPPER_CONVERTER: engine, PAPER_TEST_PORT: String(port),
		NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + new URL('./offline.mjs', import.meta.url).href].filter(Boolean).join(' '),
	};
	await assert.rejects(promisify(execFile)(process.execPath, [
		'scripts/import-papers.mjs', input, '-o', output, '--template', 'scripts/in-app-paper.json',
	], { env, timeout: 60000, windowsHide: true }), { code: 1 });

	const folder = join(output, '_imports');
	const runs = await readdir(folder);
	assert.equal(runs.length, 1);
	const text = await readFile(join(folder, runs[0], 'report.json'), 'utf8');
	const report = JSON.parse(text);
	assert.equal(text, JSON.stringify(report, null, 2) + '\n');
	assert.equal(report.status, 'completed-with-issues');
	assert.deepEqual(report.counts, { success: 3, failed: 1, incomplete: 0, skipped: 1 });
	assert.deepEqual(report.items.map(item => item.status), ['success', 'failed', 'success', 'skipped', 'success']);
	assert.match(report.items[1].error, /Invalid companion JSON/);
	assert.equal(await readFile(existing, 'utf8'), 'keep me');
	await assert.rejects(readFile(report.items[1].output), { code: 'ENOENT' });

	const results = [];
	for (const item of report.items.filter(item => item.status === 'success')) {
		const saved = JSON.parse(await readFile(item.output + '.report.json', 'utf8'));
		const [attempt] = saved.attempts;
		assert.equal(saved.attempts.length, 1);
		assert.equal(item.converter?.engine ?? 'typescript', engine);
		assert.deepEqual(item.converter, attempt.converter);
		assert.equal(item.quality.passed, true);
		assert.deepEqual(item.quality, attempt.quality);
		assert.deepEqual(item.integrity, saved.integrity);
		assert.deepEqual(await readFile(item.input), await readFile(attempt.html));
		const note = digest(await readFile(item.output));
		assert.equal(note, item.integrity.markdownSha256);
		results.push({ note, raw: digest(await readFile(attempt.markdown)), quality: item.quality });
	}
	assert.deepEqual(results[0], results[2]);
	assert.notEqual(results[0].note, results[1].note);
	return results;
}

test('mixed directory imports preserve every paper across all converters without network access', async () => {
	await mkdir('output', { recursive: true });
	const root = await mkdtemp(resolve('output/cli-batch-'));
	const input = join(root, 'input');
	await mkdir(input);
	const plos = plosFixture('hd-original');
	const springer = publisherFixtures().find(item => item.id === 'springer');
	await capture(input, '00-plos', plos);
	await writeFile(join(input, '01-invalid.html.json'), '{invalid', { flag: 'wx' });
	await capture(input, '02-springer', springer);
	await capture(input, '03-existing', springer);
	await capture(input, '04-重复', plos);
	let requests = 0;
	await loopback((_, response) => {
		requests++;
		response.writeHead(500).end();
	}, async port => {
		let reference;
		for (const mode of ['typescript', 'typescript-reuse', 'rust']) {
			const result = await checkBatch(input, join(root, mode), mode, port);
			reference ??= result;
			assert.deepEqual(result, reference, mode);
		}
	});
	assert.equal(requests, 0);
});
