import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';

const suffix = process.platform === 'win32' ? '.exe' : '';
const release = new URL('../target/release/', import.meta.url);
const worker = fileURLToPath(new URL('paper-archive' + suffix, release));
const replay = fileURLToPath(new URL('examples/replay' + suffix, release));
export const digest = input => createHash('sha256').update(input).digest('hex');

export function routeNode(port) {
	const original = http.get;
	const get = (url, options, callback) => original('http://127.0.0.1:' + port + '/' + digest(url.href),
		{ signal: options.signal, agent: false, headers: options.headers }, callback);
	return [mock.method(https, 'get', get), mock.method(http, 'get', get)];
}

export function routeWorker(port) {
	const spawn = childProcess.spawn;
	return mock.method(childProcess, 'spawn', (bin, args, options) => {
		assert.equal(bin, worker);
		assert.equal(args[0], 'images');
		return spawn(replay, [String(port), args[1]], options);
	});
}

export async function loopback(handler, action) {
	const server = http.createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address();
	const guard = routeWorker(port);
	try {
		return await action(port);
	} finally {
		guard.mock.restore();
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
	}
}

export async function replayImages(urls, lookup, save) {
	const routes = new Map(Array.from(urls, url => ['/' + digest(url), url]));
	return loopback((req, res) => {
		const { bytes, status = 200, type } = lookup(routes.get(req.url) ?? 'unrecorded');
		res.writeHead(status, { 'Content-Type': type ?? 'text/plain', 'Content-Length': bytes?.length ?? 0 });
		res.end(bytes);
	}, async () => {
		process.env.PAPER_CLIPPER_IMAGE_ENGINE = 'rust';
		try { return await save(); }
		finally { process.env.PAPER_CLIPPER_IMAGE_ENGINE = 'typescript'; }
	});
}
