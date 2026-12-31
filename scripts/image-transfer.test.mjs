import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import https from 'node:https';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createImageCache } from '../src/utils/image-cache.mjs';
import { createImageTransfer, retryAfterDelay } from '../src/utils/image-transfer.mjs';
import { diskImageCache } from './image-cache.mjs';
import { fetchImage, imageSession, localizeImages } from './paper-assets.mjs';

const page = 'https://example.org/paper';
const image = 'https://media.example.org/a.png';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDXsAAAAASUVORK5CYII=', 'base64');
const root = fileURLToPath(new URL('../output/browser-fetch/tests/', import.meta.url));
async function directory() {
	await mkdir(root, { recursive: true });
	return mkdtemp(join(root, 'transfer-'));
}
function replay(t, serve) {
	const requests = [];
	t.mock.method(https, 'get', (url, options, callback) => {
		assert.ok(!options.headers.Cookie && !options.headers.Authorization);
		requests.push(url.href);
		const { status = 200, type = 'image/png', bytes = png, headers = {}, error } = serve(requests.length, url, options.headers);
		const response = Readable.from([bytes]);
		response.statusCode = status;
		response.headers = { 'content-type': type, ...headers };
		const request = new EventEmitter();
		queueMicrotask(() => error ? request.emit('error', error) : callback(response));
		return request;
	});
	return requests;
}

function virtualSession(cache) {
	let time = Date.UTC(2026, 0, 1);
	const waits = [];
	return { cache, waits, ...createImageTransfer({ now: () => time, wait: ms => { waits.push(ms); time += ms; },
		cooldown: cache?.cooldown }) };
}

test('429 and 503 respect seconds and HTTP dates, including fallback requests in the same lane', async t => {
	const session = virtualSession();
	const requests = replay(t, n => n === 1 ? { status: 429, headers: { 'retry-after': '2' } } :
		n === 2 ? { status: 503, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:06 GMT' } } : {});
	await fetchImage(image, { session });
	await fetchImage(image + '2', { session });
	assert.deepEqual(session.waits, [2000, 4000, 500]);
	assert.equal(requests.length, 4);
	assert.equal(session.stats.retries, 2);
	assert.equal(retryAfterDelay('n/a'), undefined);
	assert.equal(retryAfterDelay('1.5'), undefined);
	assert.equal(retryAfterDelay('Thu, 01 Jan 1998 00:00:06 GMT'), 0);
});

test('long cooldown survives restart, suppresses same-host renditions but leaves other hosts available', async t => {
	const dir = await directory();
	const requests = replay(t, n => n === 1 ? { status: 429, headers: { 'retry-after': '3600' } } : {});
	const cache = () => imageSession(diskImageCache(dir));
	const session = cache();
	await assert.rejects(fetchImage(image, { session }), { status: 429, paused: true });
	await assert.rejects(fetchImage(image + '2', { session }), { paused: true });
	await assert.rejects(fetchImage(image + '3', { session: cache() }), { paused: true });
	await fetchImage('https://second.example.org/b.png', { session });
	assert.deepEqual(requests, [image, 'https://second.example.org/b.png']);
});

for (const [name, first] of [
	['connection reset', { error: new Error('ECONNRESET') }],
	['timeout', { error: new DOMException('timeout', 'TimeoutError') }],
	['HTTP 408', { status: 408 }], ['HTTP 500', { status: 500 }], ['HTTP 502', { status: 502 }],
	['truncated body', { headers: { 'content-length': String(png.length + 1) } }],
]) {
	test(name + ' retries without caching a partial body', async t => {
		const session = virtualSession(diskImageCache(await directory()));
		const requests = replay(t, n => n === 1 ? first : {});
		const options = { source: page, session };
		assert.deepEqual((await fetchImage(image, options)).bytes, png);
		assert.equal((await fetchImage(image, options)).cached, true);
		assert.deepEqual(requests, [image, image]);
	});
}

for (const [name, response] of [
	['401', { status: 401 }], ['403 verification', { status: 403, type: 'text/html' }],
	['login page', { type: 'text/html' }], ['challenge header', { headers: { 'cf-mitigated': 'challenge' } }],
]) {
	test(name + ' pauses the host and does not contact the remaining same-origin images', async t => {
		const requests = replay(t, () => response);
		const session = virtualSession();
		const { report } = await localizeImages('![A](' + image + ')\n![B](' + image + '2)', { url: page }, { session });
		assert.equal(report.status, 'partial');
		assert.equal(report.paused, true);
		assert.equal(report.failed, 2);
		assert.deepEqual(requests, [image]);
	});
}

const meta = { 'accept-ranges': 'bytes', etag: '"v1"', 'content-length': String(png.length) };
const prefix = { bytes: png.subarray(0, 32), headers: meta };
const suffix = { status: 206, bytes: png.subarray(32), headers: { etag: meta.etag,
	'content-range': `bytes 32-${png.length - 1}/${png.length}`, 'content-length': String(png.length - 32) } };

test('resume only the missing bytes and cache the assembled file', async t => {
	const session = virtualSession(diskImageCache(await directory()));
	const requests = replay(t, (n, url, headers) => {
		if (n === 1) return prefix;
		assert.equal(headers.Range, 'bytes=32-');
		assert.equal(headers['If-Range'], meta.etag);
		return suffix;
	});
	for (let i = 0; i < 2; i++) assert.deepEqual((await fetchImage(image, { session, source: page })).bytes, png);
	assert.equal(requests.length, 2);
	assert.equal(session.stats.hits, 1);
});

for (const [name, response] of [
	['changed tag', { ...suffix, headers: { ...suffix.headers, etag: '"v2"' } }],
	['bad offset', { ...suffix, headers: { ...suffix.headers, 'content-range': 'bytes 2-5/6' } }],
	['range rejected', { status: 416 }],
]) {
	test(name + ' clears the partial image before the final retry', async t => {
		const requests = replay(t, (n, url, headers) => {
			if (n === 1) return prefix;
			if (n === 2) return response;
			assert.equal(headers.Range, undefined);
			return {};
		});
		assert.deepEqual((await fetchImage(image, { session: virtualSession() })).bytes, png);
		assert.equal(requests.length, 3);
	});
}

for (const [name, headers] of [
	['weak tag', { ...meta, etag: 'W/"v1"' }],
	['no range support', { ...meta, 'accept-ranges': 'none' }],
]) {
	test(name + ' restarts from byte zero', async t => {
		replay(t, (n, url, request) => {
			assert.equal(request.Range, undefined);
			return n === 1 ? { ...prefix, headers } : {};
		});
		assert.deepEqual((await fetchImage(image, { session: virtualSession() })).bytes, png);
	});
}

test('a new process session resumes only missing files, without changing the previous output', async t => {
	const dir = await directory();
	const session = () => virtualSession(diskImageCache(join(dir, 'cache')));
	const requests = replay(t, n => n === 2 ? { status: 403 } : {});
	const save = name => localizeImages('![A](' + image + ')\n![B](' + image + '2)', { url: page,
		output: join(dir, name + '.md') }, { session: session() });
	const first = await save('first');
	assert.equal(first.report.status, 'partial');
	const second = await save('second');
	assert.equal(second.report.status, 'complete');
	assert.equal(second.report.transfer.hits, 1);
	assert.deepEqual(requests, [image, image + '2', image + '2']);
	assert.deepEqual(await readFile(first.report.items[0].file), png);
	assert.notEqual(first.report.items[0].file, second.report.items[0].file);
	assert.equal((await save('third')).report.transfer.hits, 2);
	assert.equal(requests.length, 3);
	for (const file of await readdir(join(dir, 'cache'))) {
		assert.ok(!(await readFile(join(dir, 'cache', file))).includes('example.org'));
	}
});

test('reject expired, corrupt, wrong-paper, wrong-digest and over-budget entries', async () => {
	let now = 1;
	const db = new Map();
	const cache = createImageCache({ list: async () => [], read: async slot => db.get(slot),
		write: async (entry, bytes) => db.set(entry.slot, Buffer.from(bytes)) }, () => now);
	await cache.save(page, image, false, { contentType: 'image/png', bytes: png, lifetime: 100 });
	const get = (source = page, max = png.length, hash) => cache.get(source, image, false, max, hash);
	assert.ok(await get());
	assert.equal(await get(page + '/other'), undefined);
	assert.equal(await get(page, 10), undefined);
	assert.equal(await get(page, png.length, '0'.repeat(64)), undefined);
	db.get(0)[25] ^= 1;
	assert.equal(await get(), undefined);
	db.get(0)[25] ^= 1;
	now += 101;
	assert.equal(await get(), undefined);
});

test('signed links, private responses, no-store, stale max-age and invalid files never create checkpoints', async t => {
	const dir = await directory();
	const session = virtualSession(diskImageCache(dir));
	const responses = [{}, { headers: { 'cache-control': 'private' } }, { headers: { 'cache-control': 'no-store' } },
		{ headers: { 'cache-control': 'public, max-age=5', age: '10' } }, { bytes: Buffer.from('not an image') }];
	const requests = replay(t, n => responses[n - 1]);
	for (const suffix of ['?Signature=temporary', 'p', 's', 'a']) await fetchImage(image + suffix, { session, source: page });
	await assert.rejects(fetchImage(image + 'x', { session, source: page }), /bytes do not match/);
	assert.equal(requests.length, 5);
	assert.deepEqual(await readdir(dir), []);
});
