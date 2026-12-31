// Only the local, read-only step between capture and quality checks can be retried.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const bundle = fileURLToPath(new URL('../rust/target/paper-worker.cjs', import.meta.url));
const wasm = fileURLToPath(new URL('../rust/target/wasm32-unknown-unknown/release/paper_markdown.wasm', import.meta.url));

function unavailable(engine) {
	if (!existsSync(bundle)) return 'worker-missing';
	if (engine !== 'typescript-reuse' && !existsSync(wasm)) return 'wasm-missing';
}

export function converterMode(builtIn) {
	const mode = process.env.PAPER_CLIPPER_CONVERTER ?? 'typescript';
	if (!['auto', 'rust', 'typescript', 'typescript-reuse'].includes(mode)) throw new Error('Unknown PAPER_CLIPPER_CONVERTER.');
	if (!builtIn) return 'typescript';
	if (mode === 'rust' && unavailable(mode)) throw new Error('Build the Rust WebAssembly module and CLI worker first.');
	if (mode === 'typescript-reuse' && unavailable(mode)) throw new Error('Build the CLI worker first.');
	return mode;
}

function valid(message, input) {
	if (message?.protocol !== 1) return false;
	const reuse = input.engine === 'typescript-reuse';
	if (input.probe) return reuse ? message.engine === input.engine : message.wasmVersion === 1;
	const { results, stats } = message;
	return Array.isArray(results) && results.length === input.templates.length &&
		input.templates.every((_, i) => {
			const value = results[i];
			return typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= input.maxBytes;
		}) &&
		stats?.engine === input.engine && [stats.blocks, stats.bytes, stats.readerBytes].every(n => Number.isSafeInteger(n) && n >= 0) &&
		stats.blocks <= stats.bytes && stats.bytes <= stats.readerBytes && (!reuse || stats.bytes === 0);
}

function run(request, timeout, mode) {
	const engine = mode === 'typescript-reuse' ? mode : 'rust';
	const missing = unavailable(engine);
	if (missing) return { reason: missing };
	const input = { ...request, engine, wasm: engine === 'rust' ? wasm : undefined };
	return new Promise(resolve => {
		let worker;
		try {
			worker = new Worker(bundle, { workerData: input, stdout: true,
				resourceLimits: { maxOldGenerationSizeMb: 256 } });
		} catch {
			resolve({ reason: 'worker-start' });
			return;
		}
		worker.stdout.resume();
		// Wait for the thread to exit even on timeout. A late reply, second
		// message or nonzero exit must never be treated as a successful save.
		let result, reason;
		const timer = setTimeout(() => {
			reason = 'worker-timeout';
			void worker.terminate();
		}, timeout);
		worker.on('message', message => {
			if (result || !valid(message, input)) reason ??= 'invalid-response';
			else result = message;
		});
		worker.once('messageerror', () => { reason ??= 'invalid-response'; });
		worker.once('error', error => {
			if (error?.code === 'ERR_WORKER_OUT_OF_MEMORY') reason ??= 'worker-memory';
			else if (['CompileError', 'LinkError', 'RuntimeError'].includes(error?.name)) reason ??= 'wasm-error';
			else reason ??= 'worker-error';
		});
		worker.once('exit', code => {
			clearTimeout(timer);
			if (code !== 0) reason ??= 'worker-exit';
			if (!result) reason ??= 'invalid-response';
			resolve(reason ? { reason } : result);
		});
	});
}

export function probeConverter(mode) {
	return run({ probe: true }, 10000, mode);
}

export async function convertBuiltins(input, timeout, mode, attempt) {
	if (mode === 'typescript') return null;
	const result = await run(input, timeout, mode);
	if (!result.reason) {
		attempt.converter = result.stats;
		return result.results;
	}
	if (mode !== 'auto') {
		const name = mode === 'rust' ? 'Rust' : 'TypeScript reuse';
		throw new Error(name + ' conversion failed (' + result.reason + '). Check paper-clipper doctor.');
	}
	attempt.converter = { engine: 'typescript', fallback: result.reason };
	console.error('Rust conversion unavailable (' + result.reason + '). Using TypeScript on the same snapshot.');
	return null;
}
