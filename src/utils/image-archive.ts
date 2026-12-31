import { indexMarkdown, imageDestinations, localizeMarkdownImages } from './markdown-images.mjs';
import { zip, strToU8 } from 'fflate';
import { browserImageCache } from './browser-image-cache';
import { cacheLifetime, type ImageCache } from './image-cache.mjs';
import { accessChallenge, createImageRange, createImageTransfer } from './image-transfer.mjs';
import { createIntegrity, imageRecord, type ImageRecord } from './paper-integrity.mjs';
import { normalizeDoi, paperFolderName, paperTranslationMetadata, type PaperIdentity } from './paper-bundle';
import { plosFigureId, defaultImageQuality, isImageQuality, type ImageQuality, type ImageSources } from './image-sources.mjs';
import { imageLimits, imageTimeout as IMAGE_DOWNLOAD_TIMEOUT_MS, retryDelays as IMAGE_DOWNLOAD_RETRY_DELAYS_MS,
	isRetryableImageStatus, imageExtension, imageJobs, selectDisplayImage, displayDetails, type DisplayImage } from './image-policy.mjs';
import { preparePaperAttachments, type PaperAttachment } from './paper-attachments';
import { unassessedManualExportChecks, markdownSha256, ManualExportCheckContext, ManualExportChecks } from './manual-export-report';

const { file: MAX_IMAGE, total: MAX_TOTAL, count: MAX_FILES } = imageLimits;
export const IMAGE_DOWNLOAD_CONCURRENCY = 3;
export { IMAGE_DOWNLOAD_RETRY_DELAYS_MS, isRetryableImageStatus };
interface ImageRequestFailure { imageNumber: number; url: string; httpStatus?: number; paused?: boolean; retryAt?: number }
type DownloadedImage = DisplayImage & { tiff?: Uint8Array };
interface ImageSelection {
	file: string;
	selection: DownloadedImage['selection'];
	displaySize?: string;
	width?: number;
	height?: number;
	original?: { status: 'downloaded'; file: string; bytes: number } | { status: 'failed'; reason: ImageArchiveError['reason'] };
}
export interface ImageDownloadSession {
	plan?: string;
	completed: Map<string, DownloadedImage>;
	transport: ReturnType<typeof createImageTransfer>;
	cache?: ImageCache;
}
export function createImageDownloadSession(cache = browserImageCache()): ImageDownloadSession {
	return { completed: new Map(), cache, transport: createImageTransfer({ cooldown: cache?.cooldown }) };
}

export class ImageArchiveError extends Error {
	public paused: boolean;
	constructor(public readonly reason: 'unsupported' | 'limit' | 'download', public readonly imageNumber = 0,
		public readonly requests: readonly ImageRequestFailure[] = []) {
		super(reason);
		this.paused = requests.some(item => item.paused);
	}
}
class ImageResponseError extends ImageArchiveError {
	constructor(reason: ImageArchiveError['reason'], public readonly status: number, public readonly retryAfter?: string | null,
		public readonly challenge = false) { super(reason); }
}
function imageUrl(value: string, source: string): string {
	const url = new URL(value, source);
	const host = url.hostname.toLowerCase();
	// No local services, embedded credentials, executable formats or ambient cookies.
	if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
		!host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local') ||
		host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) throw new ImageArchiveError('unsupported');
	url.hash = '';
	return url.href;
}

const plos = 'https://journals.plos.org';
const plosStorage = 'https://corpus-prod.f505aadad1e46610c8f8563037eb3c4b.r2.cloudflarestorage.com';

type ImageRange = ReturnType<typeof createImageRange>;
async function downloadOnce(url: string, source: string, maxBytes: number, range: ImageRange, batchSignal?: AbortSignal, tiff = false) {
	const timeout = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS);
	const signal = batchSignal ? AbortSignal.any([timeout, batchSignal]) : timeout;
	const options: RequestInit = { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal, headers: range.headers() };
	const request = new URL(url);
	const figure = request.origin === plos && plosFigureId(request, source);
	const size = request.searchParams.get('size');
	if (tiff && (figure ? size !== 'original' || request.searchParams.get('download') !== '' : !/\.tiff?$/i.test(request.pathname))) throw new ImageArchiveError('unsupported');
	if (figure && size === 'original' && !tiff) throw new ImageArchiveError('unsupported');
	if (!figure) return readImage(await fetch(url, options), maxBytes, range, tiff ? 'tif' : undefined);

	// Fetch hides Location on manual redirects. The frame's CSP checks every
	// network hop before it is sent, including intermediate redirects.
	const frame = document.createElement('iframe');
	frame.hidden = true;
	frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src ${plos} ${plosStorage}">`;
	try {
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(new ImageArchiveError('download'));
			frame.onload = () => { signal.removeEventListener('abort', abort); resolve(); };
			signal.addEventListener('abort', abort, { once: true });
			document.body.append(frame);
		});
		const client = frame.contentWindow as (Window & typeof globalThis) | null;
		if (!client) throw new TypeError('Image download frame unavailable');
		let cspBlocked = false;
		client.addEventListener('securitypolicyviolation', () => { cspBlocked = true; });
		let response: Response;
		try {
			response = await client.fetch(url, { ...options, redirect: 'follow', cache: 'no-store' });
		} catch (error) {
			if (cspBlocked) throw new ImageArchiveError('download');
			await new Promise(resolve => setTimeout(resolve, 0));
			if (cspBlocked) throw new ImageArchiveError('download');
			throw error;
		}
		if (response.redirected) {
			const target = new URL(response.url);
			// PLOS uses separate storage objects for inline, medium, large and TIFF.
			// Never accept a thumbnail redirect as the high-resolution copy.
			const suffix = tiff ? 'tif' : 'PNG_' + size![0].toUpperCase();
			const asset = /^\/(10\.1371\/journal\.[a-z]+\.\d+)\/\d+\/([^/]+)\.(PNG_[IML]|tif)$/i.exec(target.pathname);
			if (target.origin !== plosStorage || !asset || asset[1] !== figure.replace(/\.g\d+$/, '') ||
				'10.1371/journal.' + asset[2] !== figure || asset[3].toLowerCase() !== suffix.toLowerCase()) {
				await response.body?.cancel();
				throw new ImageArchiveError('download');
			}
		}
		return await readImage(response, maxBytes, range, tiff ? 'tif' : 'png');
	} finally { frame.remove(); }
}

async function download(url: string, source: string, maxBytes: number, batchSignal: AbortSignal, session: ImageDownloadSession,
	tiff = false, expectedHash?: string) {
	const cached = await session.cache?.get(source, url, tiff, maxBytes, expectedHash);
	if (cached) {
		session.transport.stats.hits++;
		return cached;
	}
	const range = createImageRange();
	const result = await session.transport.transfer(url, () => downloadOnce(url, source, maxBytes, range, batchSignal, tiff), { signal: batchSignal });
	if (!expectedHash) await session.cache?.save(source, url, tiff, result);
	return result;
}

async function readImage(response: Response, maxBytes: number, range: ImageRange, expected?: 'png' | 'tif') {
	const contentType = response.headers.get('content-type') ?? '';
	const challenge = accessChallenge(response.status, contentType, response.headers.get('cf-mitigated'));
	let body;
	try { if (!challenge) body = range.open(response.status, name => response.headers.get(name)); }
	catch (error) { await response.body?.cancel(); throw error; }
	if (!body || !response.body) {
		await response.body?.cancel();
		throw new ImageResponseError('download', response.status, response.headers.get('Retry-After'), challenge);
	}
	const length = response.headers.get('content-length');
	if (Number(length) > maxBytes) {
		await response.body.cancel();
		throw new ImageResponseError('limit', response.status);
	}
	const reader = response.body.getReader();
	body.lifetime = Math.min(body.lifetime ?? Infinity, cacheLifetime(response.headers.get('cache-control'), response.headers.get('age')));
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			body.size += value.length;
			if (body.size > maxBytes) throw new ImageResponseError('limit', response.status);
			body.chunks.push(value);
		}
	} finally { await reader.cancel(); }
	if (body.total != null && body.total !== body.size) throw new Error('Incomplete image response.');
	const bytes = new Uint8Array(body.size);
	let offset = 0;
	for (const chunk of body.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
	let extension: string;
	try { extension = imageExtension(bytes, contentType, { tiff: expected === 'tif' }); }
	catch { throw new ImageResponseError('unsupported', response.status); }
	if (expected && extension !== expected) throw new ImageResponseError('unsupported', response.status);
	return { bytes, extension, contentType, lifetime: body.lifetime };
}

export function inspectArchiveMarkdown(markdown: string, source: string) {
	if (markdown.length > 5 * 1024 * 1024) throw new ImageArchiveError('limit');
	const { frontmatter, tree, nodes, definitions, images } = indexMarkdown(markdown);
	for (const node of nodes) {
		// Fail explicitly instead of promising an offline archive with unhandled embeds.
		if (node.type === 'text' && node.value.includes('![[')) throw new ImageArchiveError('unsupported');
		if (node.type === 'html' && /<(?:img|picture|svg|video|audio|iframe|object|embed)\b|\b(?:src|srcset|style)\s*=/i.test(node.value)) throw new ImageArchiveError('unsupported');
	}
	for (const image of images) image.url = imageUrl(image.url, source);
	const urls = [...new Set(images.map(image => image.url))];
	if (urls.length > MAX_FILES) throw new ImageArchiveError('limit');
	return { frontmatter, tree, nodes, definitions, images, urls };
}

export async function prepareImageFiles(markdown: string, source: string,
	onProgress: (done: number, total: number) => void = () => {}, imageSources: ImageSources = {},
	checkContext?: ManualExportCheckContext, figureLinks: Record<string, string> = {}, attachments: PaperAttachment[] = [], bibtex?: string,
	session = createImageDownloadSession(), quality: ImageQuality = defaultImageQuality): Promise<{ files: Record<string, Uint8Array>; imageCount: number; checks: ManualExportChecks }> {
	if (!isImageQuality(quality)) throw new ImageArchiveError('unsupported');
	session.transport.resume();
	const index = inspectArchiveMarkdown(markdown, source);
	const { images, urls } = index;
	const checks = checkContext?.inputSha256 === await markdownSha256(markdown) ? checkContext.report : unassessedManualExportChecks();
	const files: Record<string, Uint8Array> = Object.create(null);
	const destinations = imageDestinations();
	const selections: ImageSelection[] = [];
	const jobs = imageJobs(images, source, imageSources, quality);
	const plan = JSON.stringify([source, quality, jobs]);
	if (session.plan !== plan) session.completed.clear();
	session.plan = plan;
	const originals = jobs.filter(job => job.original);
	const originalCounts = { downloaded: 0, failed: 0, bytes: 0 };
	const pending = jobs.filter(({ url }) => !session.completed.has(url));
	const steps = jobs.length + originals.length;
	let completed = urls.length - pending.length;
	let total = urls.reduce((bytes, url) => bytes + (session.completed.get(url)?.bytes.length ?? 0), 0);
	onProgress(completed, steps);
	if (urls.length > 0) {
		const controller = new AbortController();
		let next = 0;
		const errors: ImageArchiveError[] = [];

		async function worker() {
			while (true) {
				if (controller.signal.aborted) return;
				const item = pending[next++];
				if (!item) return;
				const { index, url } = item;
				const imageNumber = index + 1;
				try {
					const remaining = MAX_TOTAL - total;
					if (remaining <= 0) throw new ImageArchiveError('limit', imageNumber);
					const requests: ImageRequestFailure[] = [];
					const result = await selectDisplayImage(item, async candidate => {
						try {
							return await download(imageUrl(candidate, source), source, Math.min(MAX_IMAGE, remaining), controller.signal, session);
						} catch (error) {
							const response = error as { status?: number; paused?: boolean; retryAt?: number };
							requests.push({ imageNumber, url: candidate, httpStatus: response.status,
								...(response.paused && { paused: true, retryAt: response.retryAt }) });
							throw new ImageArchiveError(error instanceof ImageArchiveError ? error.reason : 'download', imageNumber, requests);
						}
					}, controller.signal);
					if (controller.signal.aborted) return;
					if (total + result.bytes.length > MAX_TOTAL) throw new ImageArchiveError('limit', imageNumber);
					total += result.bytes.length;
					session.completed.set(url, result);
					completed++;
					onProgress(completed, steps);
				} catch (error) {
					if (controller.signal.aborted) return;
					const failure = error instanceof ImageArchiveError ? error : new ImageArchiveError('download', imageNumber);
					errors.push(failure);
					if (failure.reason !== 'download') controller.abort();
				}
			}
		}

		await Promise.all(Array.from({ length: Math.min(IMAGE_DOWNLOAD_CONCURRENCY, pending.length) }, () => worker()));
		if (errors.length) {
			errors.sort((a, b) => a.imageNumber - b.imageNumber);
			const first = errors.find(error => error.reason !== 'download') ?? errors[0];
			throw new ImageArchiveError(first.reason, first.imageNumber, errors.flatMap(error => error.requests));
		}
		for (const job of jobs) {
			const item = session.completed.get(job.url)!;
			const destination = `images/${job.stem}.${item.extension}`;
			files[destination] = item.bytes;
			destinations.addDisplay(job, item, destination);
			selections.push({ file: destination, ...displayDetails(item) });
		}

		// Finish every required display image before spending remaining space on
		// companion TIFFs. Reuse the save session's concurrency and rate limits.
		let nextOriginal = 0;
		async function originalWorker() {
			while (nextOriginal < originals.length) {
				const position = nextOriginal++;
				const { index, url, stem } = originals[position];
				const original = originals[position].original!;
				const item = session.completed.get(url)!;
				try {
					const remaining = MAX_TOTAL - total;
					if (urls.length + position >= MAX_FILES || remaining <= 0) throw new ImageArchiveError('limit');
					const bytes = item.tiff ?? (await download(original, source, Math.min(MAX_IMAGE, remaining), controller.signal, session, true)).bytes;
					if (total + bytes.length > MAX_TOTAL) throw new ImageArchiveError('limit');
					item.tiff = bytes;
					total += bytes.length;
					const file = `images/${stem}.tif`;
					files[file] = bytes;
					destinations.files.set(original, file);
					selections[index].original = { status: 'downloaded', file, bytes: bytes.length };
					originalCounts.downloaded++;
					originalCounts.bytes += bytes.length;
				} catch (error) {
					selections[index].original = { status: 'failed', reason: error instanceof ImageArchiveError ? error.reason : 'download' };
					originalCounts.failed++;
				}
				onProgress(++completed, steps);
			}
		}
		await Promise.all(Array.from({ length: Math.min(IMAGE_DOWNLOAD_CONCURRENCY, originals.length) }, () => originalWorker()));
	}
	const supplements = await preparePaperAttachments(attachments);
	Object.assign(files, supplements.files);
	for (const [url, destination] of supplements.destinations) destinations.files.set(url, destination);
	markdown = localizeMarkdownImages(markdown, source, index, destinations, figureLinks);
	files['paper.md'] = strToU8(markdown);
	const records: ImageRecord[] = [];
	for (const { index, url, original, stem } of jobs) {
		const item = session.completed.get(url)!;
		records.push(await imageRecord(source, selections[index].file, item.selectedUrl, item.bytes, selections[index]));
		if (original) records.push(await imageRecord(source, 'images/' + stem + '.tif', original, item.tiff));
	}
	const finalChecks: ManualExportChecks = { ...checks,
		integrity: await createIntegrity(source, quality, checks === checkContext?.report ? checkContext.content : undefined, markdown, records),
		...(supplements.count ? { attachments: { selected: supplements.count, downloaded: supplements.count, scope: 'http-type-signature', contentSafety: 'not-assessed' as const } } : {}),
		images: { status: 'passed', quality, scope: 'referenced-images-http-mime-signature', downloaded: urls.length,
			transfer: { ...session.transport.stats },
			originalFallbacks: selections.filter(item => item.selection === 'original-fallback' || item.selection === 'medium-fallback').length,
			...(originals.length ? { originals: originalCounts } : {}) },
	};
	const { source: origin, files: entries, ...summary } = finalChecks.integrity!;
	const urlsByPath = Object.fromEntries(entries.filter(f => f.url).map(f => [f.path, f.url]));
	const recovery = Object.keys(urlsByPath).length ? { source: origin, urls: urlsByPath } : undefined;
	files['checks.json'] = strToU8(JSON.stringify({ ...finalChecks,
		integrity: { ...summary, recoveryFile: recovery && 'image-report.json', files: entries.map(({ url, ...file }) => file) },
		artifact: { file: 'paper.md', algorithm: 'sha256', value: await markdownSha256(markdown) },
	}, null, 2) + '\n');
	if (recovery || selections.some(item => quality !== defaultImageQuality || item.selection !== 'original' || item.displaySize || item.original)) files['image-report.json'] = strToU8(JSON.stringify({
		schemaVersion: 1, quality, policy: quality === 'standard' ? 'embedded' : 'prefer-publisher-high-resolution', items: selections, recovery,
	}, null, 2) + '\n');
	if (bibtex?.trim()) {
		files['citation.bib'] = strToU8(bibtex.endsWith('\n') ? bibtex : bibtex + '\n');
	}
	return { files, imageCount: urls.length, checks: finalChecks };
}

export function repairDownloader() {
	const session = createImageDownloadSession();
	const controller = new AbortController();
	return async (url: string, source: string, maxBytes: number, tiff: boolean, expectedHash?: string) =>
		(await download(url, source, maxBytes, controller.signal, session, tiff, expectedHash)).bytes;
}

export async function createImageArchive(markdown: string, title: string, source: string,
	onProgress: (done: number, total: number) => void = () => {}, imageSources: ImageSources = {},
	checkContext?: ManualExportCheckContext, identity: PaperIdentity = { doi: null, published: null }, figureLinks: Record<string, string> = {}, attachments: PaperAttachment[] = [], bibtex?: string,
	session?: ImageDownloadSession, quality?: ImageQuality): Promise<{ bytes: Uint8Array; fileName: string; imageCount: number; checks: ManualExportChecks }> {
	const doi = normalizeDoi(identity.doi);
	if (identity.doi && !doi) throw new Error('Invalid paper DOI');
	identity = { ...identity, doi };
	const prepared = await prepareImageFiles(markdown, source, onProgress, imageSources, checkContext, figureLinks, attachments, bibtex, session, quality);
	const id = crypto.randomUUID();
	const root = paperFolderName(title, identity, id);
	const metadata = await paperTranslationMetadata({ title, source, identity }, prepared, id);
	metadata.archiveStatus = 'complete';
	prepared.files['translation.json'] = strToU8(JSON.stringify(metadata, null, 2) + '\n');
	prepared.files['images/'] = new Uint8Array();
	const files = Object.fromEntries(Object.entries(prepared.files).map(([name, bytes]) => [`${root}/${name}`, bytes]));
	const bytes = await new Promise<Uint8Array>((resolve, reject) => zip(files, { level: 0 }, (error, result) => error ? reject(error) : resolve(result)));
	return { bytes, fileName: `${root}.zip`, imageCount: prepared.imageCount, checks: prepared.checks };
}
