import { lstat, mkdir, open, readdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheLifetime, createImageCache } from '../src/utils/image-cache.mjs';
import { imageLimits } from '../src/utils/image-policy.mjs';

const root = fileURLToPath(new URL('../output/image-cache-v1/', import.meta.url));
const headerSize = 512;

export function imageCachePath() {
	return process.env.PAPER_CLIPPER_IMAGE_CACHE || root;
}

export function diskImageCache(directory = imageCachePath()) {
	if (directory === 'off') return;
	const file = slot => path.join(directory, slot + '.pcache');
	async function read(slot, header) {
		const name = file(slot);
		const stat = await lstat(name);
		if (!stat.isFile() || stat.size < headerSize || stat.size > headerSize + imageLimits.file) return;
		const handle = await open(name, 'r');
		try {
			const buffer = Buffer.alloc(header ? headerSize : stat.size - headerSize);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, header ? 0 : headerSize);
			if (bytesRead !== buffer.length) return;
			if (!header) return buffer;
			const meta = JSON.parse(buffer.toString('utf8'));
			if (meta.slot === slot && /^[a-f0-9]{64}$/.test(meta.key) && Number.isFinite(meta.expires) &&
				meta.size === stat.size - headerSize) return meta;
		} finally { await handle.close(); }
	}
	return createImageCache({
		async list() {
			await mkdir(directory, { recursive: true, mode: 0o700 });
			if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid image cache directory.');
			const entries = [];
			for (const name of await readdir(directory)) {
				if (!/^(?:0|[1-9]\d{0,2})\.pcache$/.test(name)) continue;
				const entry = await read(Number.parseInt(name, 10), true).catch(() => undefined);
				if (!entry) continue;
				// A fresh full-day Rust entry may be one Windows clock tick ahead
				// of Date.now(). Shorten it in memory only. Never extend a TTL
				// or adjust origin cooldowns.
				const latest = Date.now() + cacheLifetime();
				if (entry.size && entry.expires > latest && entry.expires <= latest + 16) entry.expires = latest;
				entries.push(entry);
			}
			return entries;
		},
		read: slot => read(slot, false),
		async write(meta, bytes) {
			const header = Buffer.from(JSON.stringify(meta).padEnd(headerSize));
			if (header.length !== headerSize) throw new Error('Invalid image cache header.');
			const temp = path.join(directory, randomUUID() + '.partial');
			await writeFile(temp, Buffer.concat([header, bytes]), { flag: 'wx', mode: 0o600 });
			await rename(temp, file(meta.slot));
		},
	});
}
