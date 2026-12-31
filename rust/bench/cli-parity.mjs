// Compare the actual Rust executable against a completed offline parity run.
// Use fresh copies for repairs and never submit an article to an external host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { checkPaper } from '../../scripts/check-paper.mjs';
import { compareSaves, inspectSave } from '../../scripts/fixtures/parity-checks.mjs';
import { corpusCases } from '../../scripts/fixtures/parity-corpus.mjs';
import { plosFixture } from '../../scripts/fixtures/parity-plos.mjs';
import { publisherFixtures } from '../../scripts/fixtures/parity-publishers.mjs';
import { loopback, digest } from './loopback.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const exe = name => join(root, 'rust/target/release', name + (process.platform === 'win32' ? '.exe' : ''));
const cli = exe('paper-clipper');
const preload = '--import=' + new URL('./offline.mjs', import.meta.url).href;
const data = async path => JSON.parse(await readFile(path, 'utf8'));

async function run(bin, args, port, sample, converter) {
	const env = { ...process.env, PAPER_CLIPPER_IMAGE_CACHE: 'off', PAPER_CLIPPER_IMAGE_ENGINE: 'rust',
		PAPER_CLIPPER_NODE: process.execPath, PAPER_TEST_PORT: String(port),
		NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ') };
	if (converter) env.PAPER_CLIPPER_CONVERTER = converter;
	const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
	const bytes = [];
	child.stdout.on('data', part => bytes.push(part));
	const closed = new Promise((ok, fail) => child.once('error', fail).once('close', ok));
	const errors = createInterface({ input: child.stderr });
	let accepted = false;
	for await (const line of errors) {
		if (!line.startsWith('{"event":"ready"')) continue;
		assert.ok(sample && !accepted, 'Unexpected browser capture request');
		const { receiver } = JSON.parse(line);
		const { origin, protocol, hostname } = new URL(receiver);
		assert.equal(protocol, 'http:');
		assert.equal(hostname, '127.0.0.1');
		const { html, source: url } = sample;
		const payload = JSON.stringify({ html, url, length: html.length, capturedAt: new Date().toISOString() });
		const response = await fetch(receiver, { method: 'POST', redirect: 'error', headers: { Origin: origin },
			body: new URLSearchParams({ payload }) });
		await response.text();
		assert.equal(response.status, 202);
		accepted = true;
	}
	const code = await closed;
	const result = JSON.parse(Buffer.concat(bytes).toString('utf8'));
	assert.equal(code, result.exitCode ?? (result.status === 'attention' ? 2 : 0), result.error);
	if (sample) assert.ok(accepted, result.error);
	return result;
}

async function compareCheck(folder, port) {
	const expected = await checkPaper(folder);
	const report = await run(cli, ['check', folder, '--json'], port);
	assert.deepEqual(report, expected, 'Full inventory differs for ' + folder);
	return report;
}

async function verify(sample, baseline, original, dest) {
	const routes = new Map([...sample.responses].map(([url, image]) => ['/' + digest(url), image]));
	const calls = [];
	const handler = (req, res) => {
		calls.push(req.url);
		const image = routes.get(req.url);
		if (!image) { res.writeHead(404).end(); return; }
		res.writeHead(image.status ?? 200, { 'Content-Type': image.type ?? 'text/plain', 'Content-Length': image.bytes?.length ?? 0 });
		res.end(image.bytes);
	};
	return loopback(handler, async port => {
		const folder = join(original, baseline.paths.extension);
		for (const name of ['extension', 'cli', 'skill']) await compareCheck(join(original, baseline.paths[name]), port);
		const flags = sample.quality === 'hd-original' ? [] : ['--image-quality', sample.quality];
		const capture = join(original, baseline.paths.skill, 'capture/paper.html');
		const reference = (await data(join(original, baseline.paths.skill, 'paper.md.report.json'))).attempts.at(-1);
		const expected = await readFile(reference.markdown);
		const conversion = {};
		const paths = {};
		const engines = process.env.PAPER_CLIPPER_CONVERTER === 'rust' ? ['rust', 'typescript-reuse'] :
			[process.env.PAPER_CLIPPER_CONVERTER];
		for (const converter of engines) {
			for (const mode of ['save', 'browser']) {
				const label = converter === 'typescript-reuse' ? 'reuse-' + mode : mode;
				const dir = join(dest, label);
				const args = mode === 'browser' ? ['--wait-ms', '20000'] :
					['--html', capture, '--template', join(root, 'scripts/in-app-paper.json'), '--download-assets'];
				const result = await run(cli, [mode, sample.doi, '-o', dir, ...args, ...flags], port,
					mode === 'browser' ? sample : undefined, converter);
				assert.equal(result.status, 'saved', result.error ?? result.status);
				assert.equal(result.conversion.quality.paperIdentity.status, 'passed');
				const attempt = (await data(result.output + '.report.json')).attempts.at(-1);
				assert.ok((await readFile(attempt.markdown)).equals(expected), label + ' extracted Markdown differs');
				assert.deepEqual(attempt.quality, reference.quality, label + ' quality checks differ');
				if (['rust', 'typescript-reuse'].includes(converter)) assert.equal(attempt.converter?.engine, converter);
				if (converter === 'typescript-reuse') assert.equal(attempt.converter.bytes, 0);
				conversion[label] = attempt.converter ?? { engine: 'typescript' };
				assert.deepEqual(await data(result.reportPath), result);
				assert.deepEqual(calls.splice(0).sort(), [...routes.keys()].sort(), 'Unknown or repeated download');
				const saved = await inspectSave(dirname(result.output), { markers: sample.markers });
				compareSaves(baseline, JSON.parse(JSON.stringify(saved)), label);
				await compareCheck(dirname(result.output), port);
				paths[label] = result.output;
			}
		}
		const { restored, unavailable, requests } = baseline.repair ?? { restored: [], unavailable: [], requests: 0 };
		const missing = [...restored, ...unavailable].sort();
		const copy = join(dest, 'repair');
		await mkdir(join(copy, 'images'), { recursive: true });
		const sidecars = (await data(join(folder, 'checks.json'))).integrity.recoveryFile ? ['image-report.json'] : [];
		for (const name of ['paper.md', 'checks.json', ...sidecars, ...baseline.files.map(f => 'images/' + f.name)]) {
			if (!missing.includes(name)) await copyFile(join(folder, name), join(copy, name));
		}
		const before = await compareCheck(copy, port);
		assert.deepEqual(before.missing.sort(), missing);
		const repair = () => run(exe('examples/replay'), [String(port), 'off', '--repair', copy], port);
		const fixed = await repair();
		assert.deepEqual(fixed.restored.sort(), restored);
		assert.deepEqual(fixed.missing.sort(), unavailable);
		for (const name of restored) assert.ok((await readFile(join(copy, name))).equals(await readFile(join(folder, name))));
		const checked = await compareCheck(copy, port);
		assert.deepEqual(await repair(), checked);
		assert.equal(calls.length, requests);
		return { id: baseline.id, paths, conversion, images: baseline.files.length, restored: restored.length,
			unavailable: unavailable.length, bodySha256: baseline.article.bodySha256, status: 'passed' };
	});
}

const [input, directory] = process.argv.slice(2);
assert.ok(input, 'Supply a successful regression run and its optional corpus');
const original = resolve(input);
const reference = await data(join(original, 'report.json'));
assert.equal(reference.status, 'passed');
assert.equal(reference.mode, directory ? 'corpus' : 'synthetic');
const cases = directory ? await corpusCases(directory) :
	[...['hd-original', 'hd', 'standard'].map(plosFixture), ...publisherFixtures()];
assert.equal(reference.cases.length, cases.length);
const dest = await mkdtemp(join(root, 'output/cli-parity-'));
console.log('Rust CLI parity:', dest);
const reports = [];
for (const [i, sample] of cases.entries()) {
	const id = sample.id ?? sample.quality;
	assert.equal(reference.cases[i].id, id);
	const complete = sample.load ? { ...sample, ...await sample.load() } : sample;
	const report = await verify(complete, reference.cases[i], original, join(dest, id));
	reports.push(report);
	console.log(id, report.status, report.images, 'images');
}
await writeFile(join(dest, 'report.json'), JSON.stringify({ status: 'passed', cases: reports }, null, 2) + '\n', { flag: 'wx' });
