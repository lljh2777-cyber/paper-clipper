import { indexMarkdown, imageEdits, applyEdits } from './markdown-images.mjs';
import { zip, strToU8 } from 'fflate';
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
interface ImageRequestFailure { imageNumber: number; url: string; httpStatus?: number }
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
	quality?: ImageQuality;
	completed: Map<string, DownloadedImage>;
	retryAt: Map<string, number>;
}
export function createImageDownloadSession(): ImageDownloadSession {
	return { completed: new Map(), retryAt: new Map() };
}

export class ImageArchiveError extends Error {
	constructor(public readonly reason: 'unsupported' | 'limit' | 'download', public readonly imageNumber = 0,
		public readonly requests: readonly ImageRequestFailure[] = []) { super(reason); }
}
class ImageResponseError extends ImageArchiveError {
	constructor(reason: ImageArchiveError['reason'], public readonly status: number, public readonly retryAfter?: string | null) { super(reason); }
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

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new ImageArchiveError('download'));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new ImageArchiveError('download'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

async function downloadOnce(url: string, source: string, maxBytes: number, batchSignal?: AbortSignal, tiff = false) {
	const timeout = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS);
	const signal = batchSignal ? AbortSignal.any([timeout, batchSignal]) : timeout;
	const options: RequestInit = { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal };
	const request = new URL(url);
	const figure = request.origin === plos && plosFigureId(request, source);
	const size = request.searchParams.get('size');
	if (tiff && (figure ? size !== 'original' || request.searchParams.get('download') !== '' : !/\.tiff?$/i.test(request.pathname))) throw new ImageArchiveError('unsupported');
	if (figure && size === 'original' && !tiff) throw new ImageArchiveError('unsupported');
	if (!figure) return readImage(await fetch(url, options), maxBytes, tiff ? 'tif' : undefined);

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
		return await readImage(response, maxBytes, tiff ? 'tif' : 'png');
	} finally { frame.remove(); }
}

function retryAfterDelay(header: string | null | undefined): number | undefined {
	const value = header?.trim();
	if (!value) return;
	if (/^\d+$/.test(value)) {
		const delay = Number(value) * 1000;
		return Number.isSafeInteger(delay) ? delay : undefined;
	}
	if (!/[A-Za-z]/.test(value)) return;
	const date = Date.parse(value);
	if (Number.isFinite(date)) return Math.max(0, date - Date.now());
}

async function download(url: string, source: string, maxBytes: number, batchSignal: AbortSignal, session: ImageDownloadSession, tiff = false) {
	const origin = new URL(url).origin;
	for (let attempt = 0; ; attempt++) {
		// A 429 cooldown applies to every worker and to fallback URLs on this origin.
		let remaining: number;
		while ((remaining = (session.retryAt.get(origin) ?? 0) - Date.now()) > 0) {
			await sleepWithSignal(Math.min(remaining, 2_147_483_647), batchSignal);
		}
		if (batchSignal.aborted) throw new ImageArchiveError('download');
		try {
			return await downloadOnce(url, source, maxBytes, batchSignal, tiff);
		} catch (error) {
			const responseError = error instanceof ImageResponseError ? error : undefined;
			const status = responseError?.status;
			const limited = status === 429;
			const backoff = IMAGE_DOWNLOAD_RETRY_DELAYS_MS[Math.min(attempt, IMAGE_DOWNLOAD_RETRY_DELAYS_MS.length - 1)];
			if (limited && !batchSignal.aborted) {
				const delay = retryAfterDelay(responseError?.retryAfter) ?? backoff;
				session.retryAt.set(origin, Math.max(session.retryAt.get(origin) ?? 0, Date.now() + delay));
			}
			const retryable = !(error instanceof ImageArchiveError) || error.reason === 'download' && status !== undefined && isRetryableImageStatus(status);
			if (batchSignal.aborted || !retryable || attempt >= IMAGE_DOWNLOAD_RETRY_DELAYS_MS.length) throw error;
			if (!limited) await sleepWithSignal(backoff, batchSignal);
		}
	}
}

async function readImage(response: Response, maxBytes: number, expected?: 'png' | 'tif'): Promise<{ bytes: Uint8Array; extension: string }> {
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new ImageResponseError('download', response.status, response.headers.get('Retry-After'));
	}
	if (Number(response.headers.get('content-length')) > maxBytes) {
		await response.body.cancel();
		throw new ImageResponseError('limit', response.status);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > maxBytes) throw new ImageResponseError('limit', response.status);
			chunks.push(value);
		}
	} finally { await reader.cancel(); }
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
	const contentType = response.headers.get('content-type') ?? '';
	let extension: string;
	try { extension = imageExtension(bytes, contentType, { tiff: expected === 'tif' }); }
	catch { throw new ImageResponseError('unsupported', response.status); }
	if (expected && extension !== expected) throw new ImageResponseError('unsupported', response.status);
	return { bytes, extension };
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
	// A retry may reuse bytes only for the same resolution policy.
	if (session.quality !== quality) session.completed.clear();
	session.quality = quality;
	const { frontmatter, nodes, definitions, images, urls } = inspectArchiveMarkdown(markdown, source);
	const checks = checkContext?.inputSha256 === await markdownSha256(markdown) ? checkContext.report : unassessedManualExportChecks();
	const files: Record<string, Uint8Array> = Object.create(null);
	const destinations = new Map<string, string>();
	const plosPreviews = new Map<string, string>();
	const selections: ImageSelection[] = [];
	const jobs = imageJobs(images, source, imageSources, quality);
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
							requests.push({ imageNumber, url: candidate, httpStatus: error instanceof ImageResponseError ? error.status : undefined });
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
		for (const { url, stem, plos } of jobs) {
			const item = session.completed.get(url)!;
			const destination = `images/${stem}.${item.extension}`;
			files[destination] = item.bytes;
			destinations.set(url, destination);
			const selection: ImageSelection = { file: destination, ...displayDetails(item) };
			if (plos && item.displaySize) {
				if (plos.medium && item.displaySize !== 'inline') plosPreviews.set(url, plos.medium);
				const display = item.displaySize === 'large' ? plos.large : item.displaySize === 'medium' ? plos.medium : undefined;
				if (display) destinations.set(display, destination);
			}
			selections.push(selection);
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
					destinations.set(original, file);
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
	for (const [url, destination] of supplements.destinations) destinations.set(url, destination);
	const escape = (text: string) => text.replace(/[\\[\]"]/g, '\\$&').replace(/\r?\n/g, ' ');
	const edits = imageEdits(images, destinations);
	for (const node of nodes) {
		if (node.type !== 'link' && node.type !== 'linkReference') continue;
		const definition = node.type === 'link' ? node : definitions.get(node.identifier);
		if (!definition || !node.children.length || node.position?.start.offset === undefined || node.position.end.offset === undefined) continue;
		const start = frontmatter.length + node.position.start.offset, end = frontmatter.length + node.position.end.offset;
		const embedded = images.find(image => image.start >= start && image.end <= end);
		if (embedded) {
			// PLOS wraps the inline figure in a link to a smaller remote preview.
			// Only edit that wrapper's destination, keeping the image edit separate.
			const preview = plosPreviews.get(embedded.url);
			if (preview && node.type === 'link' && node.children.length === 1 && embedded.start === start + 1) {
				let href: string;
				try { href = new URL(node.url, source).href; } catch { continue; }
				if (href === preview) {
					const title = node.title ? ` "${escape(node.title)}"` : '';
					edits.push({ start: embedded.end, end, replacement: `](<${destinations.get(embedded.url)}>${title})` });
				}
			}
			continue;
		}
		let destination: string | undefined;
		try {
			const url = new URL(definition.url, source).href;
			const target = Object.prototype.hasOwnProperty.call(figureLinks, url) ? figureLinks[url] : url;
			destination = destinations.get(imageUrl(target, source));
		} catch { continue; }
		if (!destination) continue;
		const first = node.children[0].position?.start.offset, last = node.children[node.children.length - 1].position?.end.offset;
		if (first === undefined || last === undefined) continue;
		const label = markdown.slice(frontmatter.length + first, frontmatter.length + last);
		edits.push({ start, end, replacement: `[${label}](<${destination}>${definition.title ? ` "${escape(definition.title)}"` : ''})` });
	}
	markdown = applyEdits(markdown, edits);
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
	return async (url: string, source: string, maxBytes: number, tiff: boolean) =>
		(await download(url, source, maxBytes, controller.signal, session, tiff)).bytes;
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
