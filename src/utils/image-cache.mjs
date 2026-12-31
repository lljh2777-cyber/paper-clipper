import { imageExtension, imageLimits } from './image-policy.mjs';
import { plosFigureId, recoverySource } from './image-sources.mjs';

const day = 24 * 60 * 60 * 1000;
const capacity = 256 * 1024 * 1024;
const slots = 512;
const encoder = new TextEncoder();
async function hash(data) {
	const bytes = typeof data === 'string' ? encoder.encode(data) : data;
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function cacheLifetime(control, age) {
	if (/\b(?:private|no-store|no-cache)\b/i.test(control ?? '')) return 0;
	const seconds = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(control ?? '')?.[1];
	return seconds ? Math.max(0, Math.min(day, (Number(seconds) - (Number(age) || 0)) * 1000)) : day;
}

// Never persist credentials, query strings or redirect destinations. The only
// query-based exception is the public PLOS article and its own numbered figure.
export async function cacheKey(source, value, tiff) {
	const page = new URL(source), url = new URL(value);
	if ([page, url].some(u => u.protocol !== 'https:' || u.username || u.password || u.port)) return;
	if (page.search && (page.hostname !== 'journals.plos.org' || !recoverySource(source) ||
		[...page.searchParams].some(([key]) => key !== 'id'))) return;
	if (url.search && (!plosFigureId(url, source) ||
		[...url.searchParams].some(([key]) => !['id', 'size', 'download'].includes(key)))) return;
	page.hash = url.hash = '';
	return hash(JSON.stringify([page.href, url.href, tiff]));
}

// Fixed numbered slots bound the cache even when a paper is repeatedly
// interrupted. Only a fully verified response is a checkpoint. Neither a
// partial stream nor a filesystem error can replace the archive's own checks.
export function createImageCache(storage, now = () => Date.now()) {
	if (!storage) return;
	let index;
	let pending = Promise.resolve();
	async function lookup() {
		index ??= storage.list();
		return index;
	}
	async function put(entry, bytes) {
		const write = async () => {
			const entries = await lookup();
			const total = entries.reduce((sum, item) => sum + item.size, 0);
			const available = total + entry.size <= capacity;
			const candidates = entries.filter(item => total - item.size + entry.size <= capacity);
			const old = candidates.find(item => item.key === entry.key) ??
				candidates.find(item => item.expires <= now()) ??
				(!available || entries.length >= slots ? candidates.sort((a, b) => a.expires - b.expires)[0] : undefined);
			if (!old && (!available || entries.length >= slots)) return;
			let slot = old?.slot ?? 0;
			if (!old) while (entries.some(item => item.slot === slot)) slot++;
			const meta = { ...entry, slot };
			await storage.write(meta, bytes);
			if (old) entries.splice(entries.indexOf(old), 1);
			entries.push(meta);
		};
		pending = pending.then(write).catch(() => {});
		return pending;
	}
	const cooldown = {
		async read(origin) {
			try {
				const key = await hash(origin);
				return (await lookup()).find(item => !item.size && item.key === key)?.expires;
			} catch { /* Optional storage. */ }
		},
		async write(origin, expires) {
			try { await put({ key: await hash(origin), expires, size: 0 }, new Uint8Array()); }
			catch { /* The in-memory deadline still applies. */ }
		},
	};
	async function get(source, url, tiff, maxBytes, expectedHash) {
		try {
			const key = await cacheKey(source, url, tiff);
			if (!key) return;
			const item = (await lookup()).find(entry => entry.key === key && entry.size && entry.expires > now());
			if (!item || item.expires > now() + day || item.size > Math.min(maxBytes, imageLimits.file) ||
				expectedHash && item.sha256 !== expectedHash) return;
			const bytes = await storage.read(item.slot);
			if (bytes.length !== item.size || await hash(bytes) !== item.sha256) return;
			const extension = imageExtension(bytes, item.type, { tiff });
			return { bytes, contentType: item.type, extension };
		} catch { /* Corrupt, missing or evicted entry. */ }
	}
	async function save(source, url, tiff, result) {
		try {
			const { bytes, contentType, lifetime = day } = result;
			if (!lifetime || bytes.length > imageLimits.file) return;
			const key = await cacheKey(source, url, tiff);
			if (!key) return;
			const type = contentType.split(';')[0].trim().toLowerCase();
			imageExtension(bytes, type, { tiff });
			await put({ key, type, size: bytes.length, sha256: await hash(bytes), expires: now() + lifetime }, bytes);
		} catch { /* An unavailable cache must not prevent a save. */ }
	}
	return { get, save, cooldown };
}
