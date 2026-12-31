// Test-only preload for isolated CLI children. Never replace an installed artifact.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import threads, { isMainThread, parentPort, workerData } from 'node:worker_threads';

const fault = process.env.PAPER_TEST_FAULT;
if (fault === 'both' && basename(process.argv[1] ?? '') === 'cli.cjs') throw new Error('Reference conversion stopped');
if (!isMainThread && workerData?.fault) {
	const stats = { engine: 'rust', blocks: 1, bytes: 10, readerBytes: 10 };
	const message = { protocol: 1, stats, results: workerData.templates.map(() => 'truncated') };
	switch (workerData.fault) {
		case 'hang': setInterval(() => {}, 1000); break;
		case 'exit': process.exitCode = 7; break;
		case 'memory': throw Object.assign(new Error('Simulated memory limit'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
		case 'throw': throw new Error('Simulated worker exception');
		case 'null-error': throw null;
		case 'silent': break;
		case 'partial': parentPort.postMessage({ ...message, results: [null] }); break;
		case 'sparse': parentPort.postMessage({ ...message, results: new Array(1) }); break;
		case 'wrong-engine': parentPort.postMessage({ ...message, stats: { ...stats, engine: 'typescript-reuse', blocks: 0, bytes: 0 } }); break;
		case 'bad-stats': parentPort.postMessage({ ...message, stats: { ...stats, bytes: Infinity } }); break;
		case 'oversized': parentPort.postMessage({ ...message, results: ['x'.repeat(workerData.maxBytes + 1)] }); break;
		case 'old': parentPort.postMessage({ ...message, protocol: 0 }); break;
		case 'double': parentPort.postMessage(message); parentPort.postMessage(message); break;
		case 'late-error': parentPort.postMessage(message); process.exitCode = 7; break;
		case 'truncated': parentPort.postMessage(message); break;
		default: throw new Error('Unknown test fault');
	}
} else if (isMainThread && basename(process.argv[1] ?? '') === 'bridge.mjs') {
	globalThis.fetch = async () => { throw new Error('Unexpected fetch in saved HTML test'); };
	const original = fs.existsSync;
	fs.existsSync = name => {
		if (fault === 'missing' && String(name).endsWith('paper_markdown.wasm')) return false;
		if (fault === 'no-worker' && String(name).endsWith('paper-worker.cjs')) return false;
		return original(name);
	};
	const Worker = threads.Worker;
	threads.Worker = class extends Worker {
		constructor(file, options) {
			if (fault === 'missing' && options?.workerData?.engine === 'typescript-reuse' && !options.workerData.wasm) {
				super(file, options);
				return;
			}
			if (!options?.workerData?.wasm) throw new Error('Unexpected worker');
			if (fault === 'damaged-output') {
				super(file, options);
				this.once('message', message => { message.results[1] = 'Truncated second template'; });
				return;
			}
			if (fault === 'start' || fault === 'both') throw new Error('Cannot start worker');
			if (fault === 'wasm') {
				super(file, { ...options, workerData: { ...options.workerData, wasm: fileURLToPath(import.meta.url) } });
			} else {
				super(new URL(import.meta.url), { ...options, workerData: { ...options.workerData, fault } });
			}
		}
	};
	if (process.env.PAPER_TEST_IMAGE_FAULT) {
		const { routeNode } = await import('./loopback.mjs');
		routeNode(Number(process.env.PAPER_TEST_PORT));
		const spawn = childProcess.spawn;
		childProcess.spawn = (bin, args, options) => {
			if (args[0] !== 'images') throw new Error('Unexpected child');
			if (process.env.PAPER_TEST_IMAGE_FAULT === 'sync') throw new Error('Image process unavailable');
			if (process.env.PAPER_TEST_IMAGE_FAULT === 'spawn') {
				return spawn(fileURLToPath(new URL('./no-such-binary', import.meta.url)), [], options);
			}
			return spawn(process.execPath, ['-e', 'process.stdin.once("data", () => process.exit(1))'], options);
		};
	}
	syncBuiltinESMExports();
}
