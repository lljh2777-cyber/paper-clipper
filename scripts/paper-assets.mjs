import { lookup as dnsLookup } from 'node:dns';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { accessChallenge, createImageRange, createImageTransfer } from '../src/utils/image-transfer.mjs';
import { cacheLifetime } from '../src/utils/image-cache.mjs';
import { diskImageCache } from './image-cache.mjs';
import { withImageEngine } from './rust-images.mjs';
import { indexMarkdown, imageDestinations, localizeMarkdownImages } from '../src/utils/markdown-images.mjs';
import { parseFragment } from 'parse5';
import { collectImageSources, figureLinksForImages, defaultImageQuality, isImageQuality } from '../src/utils/image-sources.mjs';
import { imageLimits, imageTimeout, retryDelays, isRetryableImageStatus, isDisplayMime, imageExtension,
	imageJobs, selectDisplayImage, displayDetails } from '../src/utils/image-policy.mjs';
export { imageExtension };
import { imageRecord } from '../src/utils/paper-integrity.mjs';
export { collectPlosFigures } from '../src/utils/image-sources.mjs';

export const assetLimits = Object.freeze({ maxImages: imageLimits.count, maxBytes: imageLimits.file,
	maxTotalBytes: imageLimits.total, timeout: imageTimeout, redirects: 5 });
const nonRetryable = error => Object.assign(error, { retryable: false });
const blocked = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
	['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
	['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address) {
	const family = isIP(address);
	return family === 4 ? !blocked.check(address) : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function imageUrl(value, base) {
	const url = new URL(value, base);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Image URL must use HTTP(S) without credentials.');
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (isIP(host) && !isPublicAddress(host)) throw new Error('Private or reserved image addresses are not allowed.');
	url.hash = '';
	return url;
}

function publicLookup(hostname, options, callback) {
	dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
		if (error) return callback(error);
		if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) return callback(new Error('Image host resolves to a private or reserved address.'));
		// Supply the checked addresses to the actual socket, with no second DNS lookup.
		if (options.all) callback(null, addresses);
		else callback(null, addresses[0].address, addresses[0].family);
	});
}

export function imageSession(cache = diskImageCache()) {
	return { cache, ...createImageTransfer({ cooldown: cache?.cooldown }) };
}

export async function fetchImage(value, { timeout = assetLimits.timeout, maxBytes = assetLimits.maxBytes, lookup = publicLookup,
	tiff = false, retries = timeout >= 500 ? retryDelays.length : 0, source, session = imageSession(), expectedHash } = {}) {
	let url;
	try { url = imageUrl(value); } catch (error) { throw nonRetryable(error); }
	const key = url.href;
	const cached = source && await session.cache?.get(source, key, tiff, maxBytes, expectedHash);
	if (cached) {
		session.stats.hits++;
		return { ...cached, finalUrl: key, cached: true };
	}
	let lifetime = Infinity;
	for (let redirects = 0; redirects <= assetLimits.redirects; redirects++) {
		const range = createImageRange();
		const result = await session.transfer(url.href, () => new Promise((resolve, reject) => {
			const request = (url.protocol === 'https:' ? https : http).get(url, {
				signal: AbortSignal.timeout(timeout), lookup, agent: false,
				headers: { Accept: tiff ? 'image/tiff' : 'image/png,image/jpeg,image/gif,image/webp,image/avif', 'Accept-Encoding': 'identity', ...range.headers() },
			}, response => {
				response.on('error', reject);
				const status = response.statusCode;
				lifetime = Math.min(lifetime, cacheLifetime(response.headers['cache-control'], response.headers.age));
				if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
					response.destroy();
					resolve({ redirect: response.headers.location });
					return;
				}
				const contentType = response.headers['content-type'] ?? '';
				const type = contentType.split(';')[0].trim().toLowerCase();
				const challenge = accessChallenge(status, type, response.headers['cf-mitigated']);
				let body;
				try { if (!challenge) body = range.open(status, name => response.headers[name]); }
				catch (error) { response.destroy(); reject(error); return; }
				if (!body || (tiff ? type !== 'image/tiff' : !isDisplayMime(type)) || Number(response.headers['content-length']) > maxBytes) {
					response.destroy();
					if (!body) {
						const err = Object.assign(new Error(status !== 200 ? `Image HTTP ${status}.` : `Unsupported image Content-Type: ${type}.`),
							{ status, challenge, retryAfter: response.headers['retry-after'] });
						reject(isRetryableImageStatus(status) ? err : nonRetryable(err));
					} else {
						reject(nonRetryable(new Error(Number(response.headers['content-length']) > maxBytes
							? 'Image exceeds the byte limit.' : `Unsupported image Content-Type: ${contentType || '(missing)'}.`)));
					}
					return;
				}
				response.on('data', chunk => {
					body.size += chunk.length;
					if (body.size > maxBytes) {
						response.destroy();
						reject(nonRetryable(new Error('Image exceeds the byte limit.')));
					} else body.chunks.push(chunk);
				});
				response.on('end', () => {
					if (body.total != null && body.total !== body.size)
						return reject(new Error('Incomplete image response.'));
					resolve({ bytes: Buffer.concat(body.chunks), contentType, finalUrl: url.href });
				});
			});
			request.on('error', reject);
		}), { retries });
		if (result.redirect) {
			try { url = imageUrl(result.redirect, url); } catch (error) { throw nonRetryable(error); }
			continue;
		}
		result.extension = imageExtension(result.bytes, result.contentType, { tiff });
		if (source && !expectedHash) await session.cache?.save(source, key, tiff, { ...result, lifetime });
		return result;
	}
	throw nonRetryable(new Error('Image exceeded the redirect limit.'));
}

// The CLI additionally accepts raw HTML image attributes. Chrome rejects
// arbitrary media embeds before creating an offline archive.
function htmlImages(html, start, images) {
	const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
	const visitHtml = element => {
		if (['pre', 'code', 'script', 'style', 'template', 'textarea'].includes(element.tagName)) return;
		if (element.tagName === 'img') {
			const location = element.sourceCodeLocation;
			const src = element.attrs.find(attr => attr.name === 'src');
			if (src && location?.attrs?.src) {
				const attr = location.attrs.src;
				const srcset = location.attrs.srcset;
				images.push({ format: 'html', url: src.value, alt: element.attrs.find(attr => attr.name === 'alt')?.value,
					start: start + attr.startOffset, end: start + attr.endOffset,
					remove: srcset ? { start: start + srcset.startOffset, end: start + srcset.endOffset } : undefined });
			}
		}
		for (const child of element.childNodes ?? []) visitHtml(child);
	};
	visitHtml(fragment);
}

export function collectImages(markdown) {
	return indexMarkdown(markdown, htmlImages).images;
}

// Bound companion files to the same directory and basename as the embedded
// image. A conversion report cannot point the archiver at an unrelated path.
export function imageAttachments(item) {
	const files = [{ asset: item, tiff: false }];
	if (item.original?.status === 'downloaded') {
		const paired = value => value.replace(/\.(png|jpg|gif|webp|avif)$/, '.tif');
		if (paired(item.file) === item.file || item.original.file !== paired(item.file) ||
			item.original.relativePath !== paired(item.relativePath)) throw new Error('Invalid TIFF companion path.');
		files.push({ asset: item.original, tiff: true });
	}
	return files;
}

export function parseImageQuality(values) {
	const quality = values['image-quality'];
	if (quality !== undefined && !isImageQuality(quality)) throw new Error('--image-quality must be standard, hd or hd-original.');
	if (quality !== undefined && !values['download-assets']) throw new Error('--image-quality requires --download-assets.');
	return values['download-assets'] ? quality ?? defaultImageQuality : undefined;
}

export async function localizeImages(markdown, options, { download, limits = assetLimits, session = imageSession() } = {}) {
	return withImageEngine(download, async (engine, fallback) => {
		const result = await localize(markdown, options, engine ?? fetchImage, limits, session);
		if (fallback) result.report.fallback = fallback;
		if (!download || download === fetchImage) result.report.transfer = session.stats;
		return result;
	});
}

async function localize(markdown, { output, url, timeout = assetLimits.timeout, document, imageQuality = defaultImageQuality, imageSources = document ? collectImageSources(document, url) : {} }, download, limits, session) {
	if (!isImageQuality(imageQuality)) throw new Error('Unknown image quality.');
	const index = indexMarkdown(markdown, htmlImages);
	const { images } = index;
	const invalid = new Map();
	for (const image of images) {
		try { image.url = imageUrl(image.url, url).href; }
		catch (cause) { invalid.set(image.url, cause); }
	}
	const figureLinks = document ? figureLinksForImages(document, url, images, imageSources) : {};
	const jobs = imageJobs(images, url, imageSources, imageQuality);
	const records = [];
	const report = { requested: true, quality: imageQuality, status: 'complete', occurrences: images.length, downloaded: 0, failed: 0, bytes: 0, items: [] };
	const destinations = imageDestinations();
	let directory;
	const store = async (stem, extension, result) => {
		if (!directory) {
			// Fresh sibling directories preserve previous attachments during overwrite.
			await mkdir(path.dirname(output), { recursive: true });
			directory = await mkdtemp(path.join(path.dirname(output), `${path.basename(output, path.extname(output)).slice(0, 60)}.assets-`));
			report.directory = directory;
		}
		const file = path.join(directory, stem + '.' + extension);
		await writeFile(file, result.bytes, { flag: 'wx' });
		report.bytes += result.bytes.length;
		return { status: 'downloaded', file, relativePath: path.relative(path.dirname(output), file).split(path.sep).map(encodeURIComponent).join('/'),
			contentType: result.contentType, bytes: result.bytes.length };
	};
	const retrieve = async (value, tiff = false) => {
		const selected = imageUrl(value, url).href;
		const maxBytes = Math.min(limits.maxBytes, limits.maxTotalBytes - report.bytes);
		if (maxBytes <= 0) throw new Error('Paper exceeds the total image byte limit.');
		const result = await download(selected, { timeout: Math.min(timeout, limits.timeout), maxBytes, tiff, source: url, session });
		const extension = imageExtension(result.bytes, result.contentType, { tiff });
		if (result.bytes.length > maxBytes) throw new Error('Image exceeds the byte limit.');
		return { ...result, extension };
	};
	function recordFailure(error) {
		if (error.paused) {
			report.paused = true;
			if (error.retryAt) report.retryAt = Math.max(report.retryAt ?? 0, error.retryAt);
		}
		return error.message;
	}
	for (const job of jobs) {
		const { url: key, occurrences, index, stem } = job;
		const item = { source: key, status: 'failed', occurrences };
		report.items.push(item);
		try {
			if (invalid.has(key)) throw invalid.get(key);
			if (index >= limits.maxImages) throw new Error('Paper exceeds the unique image limit.');
			const result = await selectDisplayImage(job, retrieve);
			Object.assign(item, await store(stem, result.extension, result),
				{ finalUrl: result.finalUrl ?? result.selectedUrl }, displayDetails(result));
			records.push(await imageRecord(url, item.relativePath, result.selectedUrl, result.bytes, item));
			destinations.addDisplay(job, result, item.relativePath);
			report.downloaded++;
		} catch (cause) {
			item.error = recordFailure(cause);
			report.failed++;
		}
	}
	// Reserve the paper's budget for readable embedded images before downloading
	// companion originals. TIFFs never replace a browser-renderable image.
	let attempted = jobs.length;
	for (const { index, url: key, original: source, stem } of jobs) {
		if (!source || invalid.has(key) || index >= limits.maxImages) continue;
		const item = report.items[index];
		const originals = report.originals ??= { downloaded: 0, failed: 0, bytes: 0 };
		try {
			if (++attempted > limits.maxImages) throw new Error('Paper exceeds the unique image limit.');
			const result = await retrieve(source, true);
			item.original = { source, ...await store(stem, result.extension, result) };
			records.push(await imageRecord(url, item.original.relativePath, source, result.bytes));
			if (item.relativePath) destinations.files.set(source, item.original.relativePath);
			originals.downloaded++;
			originals.bytes += item.original.bytes;
		} catch (cause) {
			item.original = { source, status: 'failed', error: recordFailure(cause) };
			originals.failed++;
			if (item.relativePath) records.push(await imageRecord(url, item.relativePath.replace(/\.[^.]+$/, '.tif'), source));
		}
	}
	markdown = localizeMarkdownImages(markdown, url, index, destinations, figureLinks);
	if (report.failed) report.status = 'partial';
	return { markdown, report, records };
}
