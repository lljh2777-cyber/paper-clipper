import childProcess from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { cacheKey } from '../src/utils/image-cache.mjs';
import { imageLimits, imageTimeout } from '../src/utils/image-policy.mjs';
import { imageCachePath } from './image-cache.mjs';

const binary = fileURLToPath(new URL('../rust/target/release/paper-archive' +
	(process.platform === 'win32' ? '.exe' : ''), import.meta.url));

// Read one header and exactly its declared payload. The caller submits one
// request at a time, so another response cannot share this frame.
async function readFrame(stream, maxBytes) {
	let header = Buffer.alloc(0), meta, bytes, offset = 0;
	for await (let chunk of stream.iterator({ destroyOnReturn: false })) {
		if (!meta) {
			const end = chunk.indexOf(10);
			header = Buffer.concat([header, end < 0 ? chunk : chunk.subarray(0, end)]);
			if (header.length > 131072) throw new Error('Oversized image worker header.');
			if (end < 0) continue;
			meta = JSON.parse(header.toString('utf8'));
			if (meta.error) return meta;
			if (!Number.isInteger(meta.size) || meta.size < 1 || meta.size > maxBytes) throw new Error('Invalid image worker size.');
			bytes = Buffer.alloc(meta.size);
			chunk = chunk.subarray(end + 1);
		}
		if (offset + chunk.length > bytes.length) throw new Error('Unexpected image worker data.');
		offset += chunk.copy(bytes, offset);
		if (offset === bytes.length) return { ...meta, bytes };
	}
	throw new Error('Incomplete image worker response.');
}

export async function withImageEngine(download, action) {
	const mode = process.env.PAPER_CLIPPER_IMAGE_ENGINE;
	if (download || (mode !== 'auto' && mode !== 'rust')) return action(download);
	const cache = imageCachePath();
	let worker, closed;
	try {
		worker = childProcess.spawn(binary, ['images', cache], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
		closed = new Promise(resolve => worker.once('close', resolve));
		worker.stdin.on('error', () => worker.stdout.destroy());
		await once(worker, 'spawn');
	} catch {
		// Only a failed spawn is known to precede every HTTP request. Never
		// replay the operation after sending a frame or receiving a rate limit.
		if (mode === 'auto') {
			console.error('Rust image worker could not start. Using the TypeScript downloader.');
			return action(undefined, 'worker-start');
		}
		throw new Error('Rust image engine unavailable. Build paper-archive --release or unset PAPER_CLIPPER_IMAGE_ENGINE.');
	}
	let failed;
	async function fetch(url, { timeout = imageTimeout, maxBytes = imageLimits.file, source, session, tiff = false, expectedHash }) {
		if (failed) throw failed;
		const key = source && cache !== 'off' ? await cacheKey(source, url, tiff).catch(() => undefined) : undefined;
		const line = JSON.stringify({ url, maxBytes, timeout, cacheKey: key, tiff, expectedHash }) + '\n';
		if (Buffer.byteLength(line) > 65536) throw new Error('Image URL too long.');
		let image;
		try {
			worker.stdin.write(line);
			image = await readFrame(worker.stdout, maxBytes);
			Object.assign(session.stats, image.stats);
		} catch {
			failed = Object.assign(new Error('Rust image worker stopped.'), { paused: true });
			worker.kill();
			throw failed;
		}
		if (image.error) throw Object.assign(new Error(image.error), image);
		return image;
	}
	try {
		return await action(fetch);
	} finally {
		worker.stdin.end();
		await closed;
	}
}
