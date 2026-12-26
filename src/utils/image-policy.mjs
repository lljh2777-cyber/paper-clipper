import { imageDownloadPlan, imageFileStems, validateTiff } from './image-sources.mjs';

export const imageLimits = Object.freeze({ count: 200, file: 20 * 1024 * 1024, total: 100 * 1024 * 1024 });
export const imageTimeout = 30_000;
export const retryDelays = Object.freeze([300, 900]);
export const isRetryableImageStatus = status => status === 408 || status === 429 || (status >= 500 && status <= 599);

const types = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp'], ['image/avif', 'avif']]);
export const isDisplayMime = type => types.has(type);

// Check bytes, never the URL suffix. Works on Uint8Array and Node Buffers,
// including views whose underlying buffer starts at a non-zero offset.
export function imageExtension(bytes, contentType, { tiff = false } = {}) {
	if (tiff) {
		validateTiff(bytes, contentType);
		return 'tif';
	}
	const type = contentType.split(';')[0].trim().toLowerCase();
	const extension = types.get(type);
	if (!extension) throw new Error(`Unsupported image Content-Type: ${type || '(missing)'}.`);
	const head = String.fromCharCode(...bytes.subarray(0, 32));
	const matches = extension === 'png' ? [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)
		: extension === 'jpg' ? bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
		: extension === 'gif' ? /^GIF8[79]a/.test(head)
		: extension === 'webp' ? head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'
		: extension === 'avif' && head.slice(4, 8) === 'ftyp' && /avif|avis/.test(head.slice(8));
	if (!matches) throw new Error('Image bytes do not match the declared image type.');
	return extension;
}

export function dimensions(bytes) {
	if (bytes.length < 24) return {};
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452)
		return { width: view.getUint32(16), height: view.getUint32(20) };
	if (view.getUint16(0) === 0xffd8) {
		for (let i = 2; i + 9 < bytes.length && bytes[i] === 255;) {
			const marker = bytes[i + 1], length = view.getUint16(i + 2);
			if (marker >= 0xc0 && marker <= 0xc3) return { width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
			if (length < 2 || marker === 0xda) break;
			i += 2 + length;
		}
	}
	return {};
}

// Inputs have already passed each transport's URL checks. Plan in document
// order so parallel completion, retries and repeated references cannot rename files.
export function imageJobs(images, source, sources, quality, numberWidth = 1) {
	const stems = imageFileStems(images, source);
	const grouped = new Map();
	for (const { url } of images) grouped.set(url, (grouped.get(url) ?? 0) + 1);
	return Array.from(grouped, ([url, occurrences], index) => ({
		url, occurrences, index,
		stem: stems.get(url) ?? 'image-' + String(index + 1).padStart(numberWidth, '0'),
		...imageDownloadPlan(url, source, sources, quality),
	}));
}

// The caller supplies a bounded, validated transfer. A TIFF is a companion,
// never a replacement for a display image.
export async function selectDisplayImage(job, retrieve, signal) {
	const { candidates, url, plos } = job;
	for (const [index, candidate] of candidates.entries()) {
		signal?.throwIfAborted();
		try {
			const result = await retrieve(candidate);
			const selection = candidates.length === 1 ? 'original' : index === 0 ? 'preferred' :
				candidate === url ? 'original-fallback' : 'medium-fallback';
			return { ...result, selectedUrl: candidate, selection,
				...(plos && { displaySize: new URL(candidate).searchParams.get('size') }) };
		} catch (error) {
			if (signal?.aborted || index === candidates.length - 1) throw error;
		}
	}
	throw new Error('No display image candidate.');
}

export function displayDetails(image) {
	const { selection, displaySize, bytes, extension } = image;
	return { selection, ...(displaySize && { displaySize, ...(extension === 'png' && dimensions(bytes)) }) };
}
