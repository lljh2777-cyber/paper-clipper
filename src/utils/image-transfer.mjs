import { isRetryableImageStatus, retryDelays } from './image-policy.mjs';

const minimumGap = 500;
const maxWait = 10000;

export function retryAfterDelay(header, now = Date.now()) {
	const value = header?.trim();
	if (!value) return;
	if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER - now);
	if (!/[A-Za-z]/.test(value)) return;
	const date = Date.parse(value);
	if (Number.isFinite(date)) return Math.max(0, date - now);
}

// A missing rendition (403/404) may have a declared fallback. A sign-in
// page or a challenge must not trigger a sweep through the other renditions.
export function accessChallenge(status, type, mitigation) {
	return status === 401 || mitigation === 'challenge' ||
		[200, 403].includes(status) && /^(?:text\/html|application\/xhtml\+xml)\b/i.test(type ?? '');
}

// Retain a prefix only in memory for retries of this exact URL. A strong ETag
// binds the suffix to the same representation, even if the server replaces it.
export function createImageRange() {
	let partial;
	const canResume = () => partial && partial.size > 0 && partial.size < partial.total;
	function headers() {
		if (canResume()) return { Range: 'bytes=' + partial.size + '-', 'If-Range': partial.tag };
	}
	function open(status, get) {
		if (status !== 200 && !canResume()) return;
		if (status === 416) {
			partial = undefined;
			throw new Error('Image range no longer available.');
		}
		if (status !== 200 && status !== 206) return;
		const tag = get('etag');
		const type = get('content-type')?.split(';')[0].trim().toLowerCase();
		const encoded = get('content-encoding') && get('content-encoding').toLowerCase() !== 'identity';
		const length = get('content-length');
		const total = !encoded && length != null ? Number(length) : undefined;
		if (status === 206) {
			const expected = 'bytes ' + partial.size + '-' + (partial.total - 1) + '/' + partial.total;
			if (encoded || tag !== partial.tag || type !== partial.type ||
				get('content-range')?.toLowerCase() !== expected || total != null && total !== partial.total - partial.size) {
				partial = undefined;
				throw new Error('Inconsistent image range.');
			}
			return partial;
		}
		// A 200 response to If-Range is a replacement, never a continuation.
		const body = { chunks: [], size: 0, total };
		partial = Number.isSafeInteger(total) && total > 0 && /^"[!#-~]{1,256}"$/.test(tag) &&
			get('accept-ranges')?.toLowerCase() === 'bytes' ? Object.assign(body, { tag, type }) : undefined;
		return body;
	}
	return { headers, open };
}

function sleep(ms, signal) {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', abort);
			resolve();
		}, ms);
		function abort() {
			clearTimeout(timer);
			reject(signal.reason);
		}
		signal?.addEventListener('abort', abort, { once: true });
	});
}

// One lane per origin. Retain the cooldown through fallback, TIFF downloads
// and explicit retries. Different hosts need not wait for a busy publisher.
export function createImageTransfer({ now = () => Date.now(), wait = sleep, cooldown } = {}) {
	const lanes = new Map();
	const retryAt = new Map();
	const stats = { requests: 0, retries: 0, hits: 0, paused: 0 };
	async function transfer(value, operation, { signal, retries = retryDelays.length } = {}) {
		const { origin } = new URL(value);
		let lane = lanes.get(origin);
		if (!lane) {
			lane = { tail: Promise.resolve(), next: 0 };
			lanes.set(origin, lane);
		}
		const request = async () => {
			if (!lane.checked) {
				lane.checked = true;
				const until = await cooldown?.read(origin);
				if (until > now()) retryAt.set(origin, until);
			}
			for (let attempt = 0; ; attempt++) {
				signal?.throwIfAborted();
				if (lane.paused) throw lane.paused;
				const until = Math.max(lane.next, retryAt.get(origin) ?? 0);
				if (until - now() > maxWait) {
					stats.paused++;
					lane.paused = Object.assign(new Error('Image requests paused until ' + new Date(Math.min(until, 8.64e15)).toISOString()),
						{ status: 429, retryAt: until, paused: true });
					throw lane.paused;
				}
				if (until > now()) await wait(until - now(), signal);
				signal?.throwIfAborted();
				lane.next = now() + minimumGap;
				stats.requests++;
				if (attempt) stats.retries++;
				try {
					return await operation();
				} catch (error) {
					if (signal?.aborted) throw error;
					const { status, challenge, retryAfter } = error;
					const limited = status === 429 || status === 503 && retryAfter != null;
					const retry = !challenge && error.retryable !== false && (!error.reason || status != null) &&
						(status === undefined || isRetryableImageStatus(status)) && attempt < retries;
					const backoff = retryDelays[Math.min(attempt, retryDelays.length - 1)];
					if (limited) {
						const delay = Math.max(backoff, retryAfterDelay(retryAfter, now()) ?? 2000 * 2 ** attempt);
						error.retryAt = now() + delay;
						retryAt.set(origin, error.retryAt);
						await cooldown?.write(origin, error.retryAt);
					}
					if (challenge || limited && (!retry || error.retryAt - now() > maxWait)) {
						error.paused = true;
						lane.paused = error;
						stats.paused++;
						throw error;
					}
					if (!retry) throw error;
					if (!limited) lane.next = Math.max(lane.next, now() + backoff);
				}
			}
		};
		const result = lane.tail.then(request);
		lane.tail = result.catch(() => {});
		return result;
	}
	return { transfer, retryAt, stats, resume() {
		for (const lane of lanes.values()) lane.paused = undefined;
	} };
}
