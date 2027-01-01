// Exercise real HTTP reads and broken sockets against loopback only.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { diskImageCache } from '../../scripts/image-cache.mjs';
import { fetchImage, imageSession } from '../../scripts/paper-assets.mjs';
import { withImageEngine } from '../../scripts/rust-images.mjs';
import { loopback, routeNode, digest } from './loopback.mjs';

const source = 'https://example.org/article';
const url = 'https://images.example.org/a.png';
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4096, 1)]);
const replacement = Buffer.concat([png.subarray(0, 8), Buffer.alloc(1024, 2)]);
const start = 121;
const tag = '"original"';
const headers = { 'Content-Type': 'image/png', 'Content-Length': png.length, ETag: tag, 'Accept-Ranges': 'bytes' };
const ok = res => res.writeHead(200, headers).end(png);
const send = (status, extra = {}, bytes = Buffer.alloc(0)) => res => res.writeHead(status, extra).end(bytes);
const partial = (extra = {}) => res => {
	res.writeHead(200, { ...headers, ...extra });
	res.write(png.subarray(0, start));
	setTimeout(() => res.destroy(), 35);
};
const resume = (extra = {}) => send(206, {
	...headers, 'Content-Range': 'bytes ' + start + '-' + (png.length - 1) + '/' + png.length,
	'Content-Length': png.length - start, ...extra,
}, png.subarray(start));
const limit = seconds => send(429, { 'Retry-After': seconds });
const pause = { paused: true };
await mkdir('output', { recursive: true });
const base = await mkdtemp(join('output', 'download-test-'));

async function run(engine, replies, execute, cache = 'off') {
	const calls = [];
	const handler = (req, res) => {
		const reply = replies[calls.length];
		calls.push({ headers: req.headers, path: req.url, time: performance.now() });
		if (reply) reply(res);
		else res.writeHead(404).end();
	};
	const result = await loopback(handler, async port => {
		const guards = routeNode(port);
		try {
			process.env.PAPER_CLIPPER_IMAGE_CACHE = cache;
			process.env.PAPER_CLIPPER_IMAGE_ENGINE = engine;
			const session = imageSession();
			return await withImageEngine(undefined, async (fetch = fetchImage) => {
				assert.equal(fetch === fetchImage, engine === 'typescript');
				const value = await execute((target = url, options) => fetch(target, { source, session, ...options }));
				return { value, stats: session.stats };
			});
		} finally {
			for (const guard of guards) guard.mock.restore();
		}
	});
	assert.equal(calls.length, replies.length, 'unexpected HTTP request count');
	assert.equal(result.stats.requests, calls.length);
	for (const call of calls) assert.equal(call.headers['accept-encoding'], 'identity');
	return { ...result, calls };
}

test('a new Rust image remains readable when the Node clock trails by one tick', async t => {
	const dir = await mkdtemp(join(base, 'clock-'));
	await run('rust', [ok], get => get(), dir);
	const header = (await readFile(join(dir, '0.pcache'))).subarray(0, 512);
	const { expires } = JSON.parse(header.toString('utf8'));
	const written = expires - 86_400_000;
	let time = written - 10;
	t.mock.method(Date, 'now', () => time);
	const read = () => diskImageCache(dir).get(source, url, false, png.length, digest(png));
	assert.ok((await read())?.bytes.equals(png));
	time = written - 1000;
	assert.equal(await read(), undefined);
	time = expires;
	assert.equal(await read(), undefined);
});

const scenarios = [
	['range recovery', [partial(), resume()], { range: true }],
	['changed validator', [partial(), resume({ ETag: '"changed"' }), ok], { range: true }],
	['wrong offset', [partial(), resume({ 'Content-Range': 'bytes 0-9/10' }), ok], { range: true }],
	['range unavailable', [partial(), send(416), ok], { range: true }],
	['wrong suffix type', [partial(), resume({ 'Content-Type': 'image/jpeg' }), ok], { range: true }],
	['wrong suffix length', [partial(), resume({ 'Content-Length': 23 }), ok], { range: true }],
	['ignored range', [partial(), send(200, { 'Content-Type': 'image/png' }, replacement)], { range: true, replacement: true }],
	['weak validator', [partial({ ETag: 'W/' + tag }), ok]],
	['missing range support', [partial({ 'Accept-Ranges': 'none' }), ok]],
	['unexpected suffix', [resume()], { reject: true }],
	['connection reset', [res => res.destroy(), ok]],
	['timeout', [() => {}, ok], { timeout: 550 }],
	['408', [send(408), ok]],
	['500 and 502', [send(500), send(502), ok]],
	['exhausted retries', [send(504), send(504), send(504)], { reject: true }],
	['short 429', [limit(1), ok], { minWait: 950 }],
	['503 Retry-After', [send(503, { 'Retry-After': '1' }), ok], { minWait: 950 }],
	['repeated 429', [limit(0), limit(0), limit(0)], pause],
	['long 429', [limit(120)], pause],
	['long 503', [send(503, { 'Retry-After': '120' })], pause],
	['challenge', [send(403, { 'cf-mitigated': 'challenge' })], pause],
	['login page', [send(200, { 'Content-Type': 'text/html; charset=utf-8' })], pause],
	['authentication', [send(401)], pause],
	['ordinary missing file', [send(404)], { reject: true }],
	['malformed bytes', [send(200, { 'Content-Type': 'image/png' }, Buffer.from('bad'))], { reject: true }],
	['TIFF mismatch', [ok], { reject: true, tiff: true }],
	['oversize header', [ok], { reject: true, maxBytes: 100 }],
	['oversize stream', [res => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.write(png); res.end(); }],
		{ reject: true, maxBytes: 100 }],
	['private redirect', [send(302, { Location: 'http://127.0.0.1/a' })], { reject: true }],
	['relative redirect', [send(307, { Location: '/changed' }), ok], { redirect: true }],
	['private literal', [], { reject: true, target: 'http://[::1]/' }],
	['credentials', [], { reject: true, target: 'https://x@example.org/' }],
];

for (const engine of ['typescript', 'rust']) {
	for (const [name, responses, scenario = {}] of scenarios) {
		test(engine + ' ' + name, async () => {
			const { range, reject, paused, timeout, maxBytes, tiff, target } = scenario;
			const { calls, stats } = await run(engine, responses, async get => {
				const request = () => get(target, { timeout, maxBytes, tiff });
				if (paused) {
					await assert.rejects(request(), pause);
					await assert.rejects(get(url + '.other'), pause);
				} else if (reject) {
					await assert.rejects(request());
				} else {
					const result = await request();
					assert.ok(result.bytes.equals(scenario.replacement ? replacement : png));
					if (scenario.redirect) assert.equal(result.finalUrl, new URL('/changed', url).href);
				}
			});
			assert.equal(stats.paused, paused ? 1 : 0);
			assert.equal(stats.retries, Math.max(0, responses.length - (scenario.redirect ? 2 : 1)));
			for (const [i, { headers, time }] of calls.entries()) {
				assert.equal(headers.range, i === 1 && range ? 'bytes=' + start + '-' : undefined);
				assert.equal(headers['if-range'], i === 1 && range ? tag : undefined);
				if (i) assert.ok(time - calls[i - 1].time >= (scenario.minWait ?? 445), 'origin gap');
			}
		});
	}

	const other = engine === 'rust' ? 'typescript' : 'rust';
	test(engine + ' AVIF compatible brand', async () => {
		const data = Buffer.from('00000018667479706d69663100000000617669666d696631', 'hex');
		const { value } = await run(engine, [send(200, { 'Content-Type': 'image/avif' }, data)], get => get());
		assert.ok(value.bytes.equals(data));
	});

	test(engine + ' cache with an unreadable slot header', async () => {
		const dir = await mkdtemp(join(base, 'header-'));
		await writeFile(join(dir, '0.pcache'), 'truncated', { flag: 'wx' });
		await run(engine, [ok], get => get(), dir);
		assert.equal((await run(engine, [], get => get(), dir)).stats.hits, 1);
	});

	test(engine + ' persisted cooldown and host isolation', async () => {
		const dir = await mkdtemp(join(base, 'limit-'));
		await run(engine, [limit(120), ok], async get => {
			await assert.rejects(get(), pause);
			assert.ok((await get('https://other.example.org/b.png')).bytes.equals(png));
		}, dir);
		const { stats } = await run(other, [], get => assert.rejects(get(), pause), dir);
		assert.equal(stats.paused, 1);
	});

	test(engine + ' verified cross-engine cache, corruption and repair hash', async () => {
		const dir = await mkdtemp(join(base, 'cache-'));
		await run(engine, [ok], get => get(), dir);
		const hit = await run(other, [], get => get(url, { expectedHash: digest(png) }), dir);
		assert.equal(hit.stats.hits, 1);
		assert.ok(hit.value.bytes.equals(png));
		const fresh = await run(engine, [ok], get => get(url, { expectedHash: digest(replacement) }), dir);
		assert.equal(fresh.stats.hits, 0);
		const corrupt = await mkdtemp(join(base, 'corrupt-'));
		const slot = (await readdir(dir))[0];
		const bytes = await readFile(join(dir, slot));
		assert.ok(!bytes.includes('example.org'));
		bytes[bytes.length - 1] ^= 255;
		await writeFile(join(corrupt, slot), bytes, { flag: 'wx' });
		const restored = await run(engine, [ok], get => get(), corrupt);
		assert.ok(restored.value.bytes.equals(png));
		assert.equal((await run(other, [], get => get(), corrupt)).stats.hits, 1);
	});

	test(engine + ' privacy and cache lifetime', async () => {
		const dir = await mkdtemp(join(base, 'private-'));
		for (const control of ['private', 'no-cache', 'no-store', 'max-age=1']) {
			await run(engine, [send(200, { ...headers, 'Cache-Control': control, Age: '2' }, png)], get => get(), dir);
		}
		await run(engine, [ok], get => get(url + '?token=sample'), dir);
		await run(engine, [ok], get => get(url, { source: source + '?session=sample' }), dir);
		assert.deepEqual(await readdir(dir), []);
	});

	test(engine + ' broken cache cannot prevent saving', async () => {
		const file = join(base, engine + '-file');
		await writeFile(file, 'unrelated', { flag: 'wx' });
		assert.ok((await run(engine, [ok], get => get(), file)).value.bytes.equals(png));
		assert.equal(await readFile(file, 'utf8'), 'unrelated');
	});
}
