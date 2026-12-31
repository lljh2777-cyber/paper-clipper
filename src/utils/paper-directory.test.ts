import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { parseHTML } from 'linkedom';
import { cliImageResult, assessPaperIdentity } from '../../scripts/fixtures/paper-parity.mjs';
import { inspectArchive } from './archive-inspection';
import { collectImageSources, imageDownloadPlan } from './image-sources.mjs';
import { authorizePaperDirectory, PaperDirectoryError, paperDirectoryFailure, paperFolderName, paperIdentity, savePaperDirectory, WritableDirectory } from './paper-directory';
import { createImageArchive, createImageDownloadSession, ImageArchiveError, prepareImageFiles } from './image-archive';

class Directory {
	kind = 'directory';
	files = new Map<string, string | ArrayBuffer>();
	directories = new Map<string, Directory>();
	permission: PermissionState = 'granted';
	failPaper = false;
	async queryPermission() { return this.permission; }
	async requestPermission() { return this.permission; }
	async *entries() { yield* this.directories.entries(); }
	async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<Directory> {
		if (this.files.has(name)) throw new DOMException('File exists', 'TypeMismatchError');
		if (!this.directories.has(name)) {
			if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
			const child = new Directory(); child.failPaper = this.failPaper;
			this.directories.set(name, child);
		}
		return this.directories.get(name)!;
	}
	async getFileHandle(name: string, options?: { create?: boolean }) {
		if (!options?.create && !this.files.has(name)) throw new DOMException('Missing', 'NotFoundError');
		return { getFile: async () => new File([this.files.get(name)!], name), createWritable: async () => {
			let pending: string | ArrayBuffer = '';
			return {
				write: async (value: string | ArrayBuffer) => { pending = value; },
				close: async () => {
					if (this.failPaper && name === 'paper.md') throw new Error('Disk full');
					this.files.set(name, pending);
				},
				abort: async () => {},
			};
		} };
	}
}
const asHandle = (directory: Directory) => directory as unknown as WritableDirectory;
const identity = { doi: '10.1038/s41592-025-02899-6', published: '2025-10-01' };
const input = { markdown: '# Paper\n\nOriginal English.', title: 'Novae', source: 'https://example.org/article', identity };
beforeEach(() => vi.stubGlobal('navigator', { locks: { request: async (_name: string, callback: () => unknown) => callback() } }));
afterEach(() => vi.unstubAllGlobals());

describe('PLOS high-resolution image archives', () => {
	const doi = '10.1371/journal.pone.0123456';
	const source = 'https://journals.plos.org/plosone/article?id=' + doi;
	const image = (size: string) => new URL('article/figure/image?' + (['large', 'original'].includes(size) ? 'download&' : '') +
		'size=' + size + '&id=' + doi + '.g001', source).href;
	const inline = image('inline'), large = image('large'), medium = image('medium'), original = image('original');
	const doc = parseHTML(`<html><body><div class="figure" data-doi="${doi}.g001">
		<div class="img-box"><a href="${medium}"><img src="${inline}"></a></div>
		<div class="figure-inline-download"><a href="${large}">PNG</a><a href="${original}">TIFF</a></div>
		</div></body></html>`).document;
	const sources = JSON.parse(JSON.stringify(collectImageSources(doc, source)));
	const markdown = `![Fig 1](${inline}) [![thumbnail](${inline})](${medium} "Click for larger image")\n\n[PNG](${large}) [TIFF](${original})`;
	const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDXsAAAAASUVORK5CYII=', 'base64'));
	const tif = Uint8Array.from(Buffer.from('SUkqAAgAAAAJAAABAwABAAAAAQAAAAEBAwABAAAAAQAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAAegAAABUBAwABAAAAAQAAABYBBAABAAAAAQAAABcBBAABAAAAAQAAAAAAAAAA', 'base64'));
	const storage = 'https://corpus-prod.f505aadad1e46610c8f8563037eb3c4b.r2.cloudflarestorage.com/' + doi + '/1/pone.0123456.g001.';
	function mockFrame(options: { largeTarget?: string; originalTarget?: string; corruptTiff?: boolean; denied?: string[] } = {}) {
		const fetcher = vi.fn(async (url: string, _init: RequestInit) => {
			if (options.denied?.includes(url)) return new Response('', { status: 403 });
			const tiff = url === original;
			const target = tiff ? options.originalTarget ?? storage + 'tif' : url === large ? options.largeTarget ?? storage + 'PNG_L'
				: storage + (url === medium ? 'PNG_M' : 'PNG_I');
			const response = new Response(tiff && !options.corruptTiff ? tif : png, { headers: { 'Content-Type': tiff ? 'image/tiff' : 'image/png' } });
			return Object.defineProperties(response, { redirected: { value: true }, url: { value: target } });
		});
		vi.stubGlobal('document', {
			createElement: () => ({ contentWindow: { fetch: fetcher, addEventListener() {} }, remove() {} }),
			body: { append: (frame: { onload(): void }) => frame.onload() },
		});
		vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected unguarded request'); }));
		return fetcher;
	}
	it.each(['standard', 'hd', 'hd-original'] as const)('matches the CLI for %s images, fallbacks and repeated references', async quality => {
		const input = ['\uFEFF---', 'preview: "![ignore](other.png)"', '---', '`![ignore](code.png)`', '',
			'![Fig 1][A] ![thumbnail][a]', '', `[a]: ${inline} "Map"`, '[A]: /wrong.png', ''].join('\r\n');
		const denied = quality === 'hd' ? [large] : [];
		const fetcher = mockFrame({ denied });
		const browser = await prepareImageFiles(input, source, undefined, sources, undefined, {}, [], undefined, undefined, quality);
		const calls: string[] = [];
		const cli = await cliImageResult(input, source, doc, quality, async url => {
			calls.push(url);
			if (denied.includes(url)) throw new Error('Unavailable');
			return url === original ? { bytes: tif, contentType: 'image/tiff' } : { bytes: png, contentType: 'image/png' };
		});
		expect(calls).toEqual(quality === 'standard' ? [inline] : quality === 'hd' ? [large, medium] : [large, original]);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual(calls);
		expect(cli).toMatchObject({ downloaded: 1, occurrences: 2, failed: 0 });
		expect(cli.files['images/Fig-1.png']).toBeDefined();
		expect(Buffer.from(browser.files['paper.md']).toString('utf8')).toBe(cli.markdown);
		expect(JSON.parse(strFromU8(browser.files['image-report.json'])).items[0]).toMatchObject(cli.selection);
		for (const [name, bytes] of Object.entries(cli.files)) expect(Buffer.from(browser.files[name])).toEqual(bytes);
	});
	it('resolves publisher DOI fields consistently with the CLI identity check', () => {
		const content = 'doi: https://doi.org/10.1371%2Fjournal.pone.0123456';
		const meta = [{ property: 'DC.Identifier.DOI', content }];
		const html = `<html><head><meta property="DC.Identifier.DOI" content="${content}"></head></html>`;
		expect(assessPaperIdentity(html, doi)).toMatchObject({ actual: [doi], status: 'passed' });
		expect(paperIdentity(meta, [], source).doi).toBe(doi);
	});
	it('checks a local bundle offline and restores only a missing image through the same guarded downloader', async () => {
		const fetcher = mockFrame();
		const parent = new Directory();
		const saved = await savePaperDirectory(asHandle(parent), { ...input, source, markdown, imageSources: sources, identity: { doi, published: null } });
		const folder = parent.directories.get(saved.folder)!;
		const images = folder.directories.get('images')!;
		const checks = folder.files.get('checks.json');
		const paper = folder.files.get('paper.md');
		const originalFile = images.files.get('Fig-1.tif')!;
		images.files = new Map([['Fig-1.tif', originalFile]]);
		fetcher.mockClear();
		const before = await inspectArchive(asHandle(folder));
		expect(before.repairable).toEqual(['images/Fig-1.png']);
		expect(before.metrics.localLinks).toMatchObject({ matched: 0, expected: 2 });
		expect(fetcher).not.toHaveBeenCalled();
		const after = await inspectArchive(asHandle(folder), true);
		expect(after.status).toBe('pass');
		expect(after.restored).toEqual(before.repairable);
		expect(after.metrics.localLinks).toMatchObject({ matched: 2, expected: 2 });
		expect((await inspectArchive(asHandle(folder), true)).restored).toEqual([]);
		expect(fetcher.mock.calls.map(call => call[0])).toEqual([large]);
		expect(images.files.get('Fig-1.tif')).toBe(originalFile);
		expect(folder.files.get('checks.json')).toBe(checks);
		expect(folder.files.get('paper.md')).toBe(paper);
	});
	it('recovers a TIFF which was unavailable at save time without re-downloading the PNG', async () => {
		mockFrame({ denied: [original] });
		const parent = new Directory();
		const saved = await savePaperDirectory(asHandle(parent), { ...input, source, markdown, imageSources: sources, identity: { doi, published: null } });
		const folder = asHandle(parent.directories.get(saved.folder)!);
		expect(saved.checks.integrity?.missing).toEqual(['images/Fig-1.tif']);
		const fetcher = mockFrame();
		expect((await inspectArchive(folder, true)).restored).toEqual(['images/Fig-1.tif']);
		expect(fetcher.mock.calls.map(call => call[0])).toEqual([original]);
	});
	it('honors the selected quality for folder and ZIP saves even if a caller reuses the session across modes', async () => {
		const fetcher = mockFrame();
		const session = createImageDownloadSession();
		for (const quality of ['standard', 'hd', 'hd-original', 'standard'] as const) {
			const parent = new Directory();
			const paper = { ...input, source, markdown, imageSources: sources, imageQuality: quality, identity: { doi, published: null } };
			const result = await savePaperDirectory(asHandle(parent), paper, undefined, { imageDownloads: session });
			const files = parent.directories.get(result.folder)!.directories.get('images')!.files;
			expect(files.has('Fig-1.tif')).toBe(quality === 'hd-original');
			expect(result.checks.images?.quality).toBe(quality);
			const archive = await createImageArchive(markdown, paper.title, source, undefined, sources, undefined, paper.identity, {}, [], undefined, session, quality);
			const zip = unzipSync(archive.bytes), dir = archive.fileName.slice(0, -4) + '/';
			expect(!!zip[dir + 'images/Fig-1.tif']).toBe(quality === 'hd-original');
			expect(JSON.parse(strFromU8(zip[dir + 'image-report.json']))).toMatchObject({
				quality, items: [{ displaySize: quality === 'standard' ? 'inline' : 'large' }],
			});
		}
		expect(fetcher.mock.calls.map(call => call[0])).toEqual([inline, large, large, original, inline]);
	});
	it('checks declared non-PLOS TIFFs without the PLOS redirect policy and ignores unrelated originals', async () => {
		const page = 'https://www.science.org/doi/10.1126/science.test';
		const small = 'https://www.science.org/cms/asset/aaa/test-f1_small.png';
		const large = 'https://www.science.org/cms/asset/bbb/test-f1.png';
		const original = 'https://www.science.org/cms/asset/ccc/test-f1.tif';
		const get = vi.fn(async (url: string, _options: RequestInit) => new Response(url === original ? tif : png, {
			headers: { 'Content-Type': url === original ? 'image/tiff' : 'image/png' },
		}));
		vi.stubGlobal('fetch', get);
		const md = '![Fig 1](' + small + ')';
		const saved = await prepareImageFiles(md, page, undefined, { [small]: { large, original } });
		expect(saved.files['images/Fig-1.tif']).toEqual(tif);
		expect(get.mock.calls.map(call => call[0])).toEqual([large, original]);
		expect(get.mock.calls[1][1]).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
		const wrong = await prepareImageFiles(md, page, undefined, { [small]: { large, original: original.replace('f1', 'f2') } });
		expect(wrong.files['images/Fig-1.tif']).toBeUndefined();
		expect(get).toHaveBeenCalledTimes(3);
	});
	it('validates serialized hints and never guesses a missing or unrelated original', () => {
		expect(imageDownloadPlan(inline, source, sources).candidates).toEqual([large, medium, inline]);
		expect(imageDownloadPlan(inline, source, {}).candidates).toEqual([inline]);
		const bad = { [inline]: { large: large.replace('g001', 'g002'), medium: medium + '&extra=1', original: original.replace('journals.plos.org', 'other.example') } };
		expect(imageDownloadPlan(inline, source, bad).candidates).toEqual([inline]);
		expect(imageDownloadPlan(inline, source, bad).plos?.original).toBeUndefined();
		expect(imageDownloadPlan(inline, source + '&id=other', sources).plos).toBeUndefined();
	});
	it('saves one local pair per figure in both directory and ZIP with progress, reports and a reusable session', async () => {
		const fetcher = mockFrame();
		const parent = new Directory(), session = createImageDownloadSession();
		const progress = vi.fn();
		const paper = { ...input, source, markdown, imageSources: sources, identity: { doi, published: null } };
		const result = await savePaperDirectory(asHandle(parent), paper, progress, { imageDownloads: session });
		expect(progress.mock.calls).toEqual([[0, 2], [1, 2], [2, 2]]);
		const folder = parent.directories.get(result.folder)!;
		const files = folder.directories.get('images')!.files;
		expect(files.size).toBe(2);
		expect(new Uint8Array(files.get('Fig-1.png') as ArrayBuffer)).toEqual(png);
		expect(new Uint8Array(files.get('Fig-1.tif') as ArrayBuffer)).toEqual(tif);
		const archive = await createImageArchive(markdown, paper.title, source, undefined, sources, undefined, paper.identity, {}, [], undefined, session);
		const zip = unzipSync(archive.bytes);
		const dir = archive.fileName.slice(0, -4) + '/';
		expect(zip[dir + 'images/Fig-1.png']).toEqual(png);
		expect(zip[dir + 'images/Fig-1.tif']).toEqual(tif);
		const md = strFromU8(zip[dir + 'paper.md']);
		expect(md).toContain('![Fig 1](<images/Fig-1.png>) [![thumbnail](<images/Fig-1.png>)](<images/Fig-1.png> "Click for larger image")');
		expect(md).toContain('[PNG](<images/Fig-1.png>) [TIFF](<images/Fig-1.tif>)');
		expect(archive.checks.images).toMatchObject({ downloaded: 1, originalFallbacks: 0, originals: { downloaded: 1, failed: 0, bytes: tif.length } });
		expect(JSON.parse(strFromU8(zip[dir + 'image-report.json'])).items[0]).toMatchObject({ displaySize: 'large', width: 1, height: 1, original: { file: 'images/Fig-1.tif' } });
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([large, original]);
		expect(fetcher.mock.calls[1][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'follow' });
	});
	it('rejects low-resolution redirects and foreign TIFFs without losing the display image', async () => {
		const fetcher = mockFrame({ largeTarget: storage + 'PNG_I', originalTarget: storage.replace('g001', 'g002') + 'tif' });
		const result = await prepareImageFiles(markdown, source, undefined, sources);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([large, medium, original]);
		expect(result.checks.images).toMatchObject({ originalFallbacks: 1, originals: { downloaded: 0, failed: 1 } });
		expect(result.files['images/Fig-1.tif']).toBeUndefined();
		expect(JSON.parse(strFromU8(result.files['image-report.json'])).items[0]).toMatchObject({ displaySize: 'medium', original: { status: 'failed' } });
		expect(strFromU8(result.files['paper.md'])).toContain('[TIFF](' + original + ')');
	});
	it('keeps a user-edited image link pointing to another destination', async () => {
		mockFrame();
		const other = 'https://example.org/edited';
		const result = await prepareImageFiles(markdown.replace(medium, other), source, undefined, sources);
		expect(strFromU8(result.files['paper.md'])).toContain('[![thumbnail](<images/Fig-1.png>)](' + other + ' "Click for larger image")');
	});
	it('uses inline only after both display upgrades fail, rejects disguised TIFFs, and skips removed images', async () => {
		const fetcher = mockFrame({ denied: [large, medium], corruptTiff: true });
		const result = await prepareImageFiles(markdown, source, undefined, sources);
		expect(result.checks.images?.originals?.failed).toBe(1);
		expect(result.files['images/Fig-1.png']).toEqual(png);
		expect(result.files['images/Fig-1.tif']).toBeUndefined();
		await prepareImageFiles('[TIFF](' + original + ')', source, undefined, sources);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([large, medium, inline, original]);
	});
});

describe('translation directory', () => {
	it('prepares supplementary files before writes and protects an existing translated archive', async () => {
		const parent = new Directory();
		const attachments = [{ url: 'https://example.org/supplement.csv', label: 'Source data' }];
		const fetcher = vi.fn(async () => new Response('x,y\n1,2', { headers: { 'Content-Type': 'text/csv' } })); vi.stubGlobal('fetch', fetcher);
		const { folder } = await savePaperDirectory(asHandle(parent), { ...input, attachments });
		const bundle = parent.directories.get(folder)!;
		expect(new TextDecoder().decode(bundle.directories.get('supplements')!.files.get('attachment-1-supplement.csv') as ArrayBuffer)).toBe('x,y\n1,2');
		expect(bundle.files.has('supplement-report.json')).toBe(true);
		bundle.files.set('paper.zh-CN.md', 'Keep translation'); const before = [...bundle.files];
		await expect(savePaperDirectory(asHandle(parent), { ...input, attachments })).rejects.toMatchObject({ reason: 'duplicate' });
		expect([...bundle.files]).toEqual(before); expect(fetcher).toHaveBeenCalledOnce();
		const empty = new Directory(); fetcher.mockResolvedValue(new Response('Denied', { status: 403 }));
		await expect(savePaperDirectory(asHandle(empty), { ...input, attachments })).rejects.toMatchObject({ reason: 'blocked' });
		expect(empty.directories.size).toBe(0);
	});
	it('distinguishes permission, image, write and unknown failures without leaking raw details', () => {
		expect(paperDirectoryFailure(new DOMException('Private URL', 'SecurityError')).key).toBe('paperDirectoryError_permission');
		expect(paperDirectoryFailure(new ImageArchiveError('download', 2))).toEqual({ key: 'paperDirectoryError_images', detail: '2' });
		expect(paperDirectoryFailure(new PaperDirectoryError('write', 'folder'))).toEqual({ key: 'paperDirectoryError_write', detail: 'folder' });
		expect(paperDirectoryFailure(new Error('Private URL'))).toEqual({ key: 'paperDirectoryError_unexpected', detail: '' });
	});
	it('normalizes names and DOI metadata without inferring an unknown DOI', () => {
		expect(paperFolderName('Novae', identity, 'id')).toBe('2025_Novae__10.1038_s41592-025-02899-6');
		expect(paperFolderName('../../CON:<bad>', identity, 'id')).not.toMatch(/[<>:"/\\|?*]/);
		expect(paperIdentity([{ name: 'citation_doi', content: 'https://doi.org/10.1234/ABC' }], [], '', '')).toEqual({ doi: '10.1234/abc', published: null });
		expect(paperIdentity([], [], 'https://example.org/10.1234/guess')).toEqual({ doi: null, published: null });
		expect(paperIdentity([], [{ name: 'published', value: '' }], '', '2013-10-24').published).toBe('2013-10-24');
		const issue = [{ name: 'citation_publication_date', content: '2021/12' }];
		expect(paperIdentity(issue, [{ name: 'published', value: '2021-08-04' }], '').published).toBe('2021-08-04');
		expect(paperIdentity(issue, [], '', '2021-08-04').published).toBe('2021-08-04');
		expect(paperIdentity(issue, [], '').published).toBe('2021/12');
		expect(() => paperIdentity([{ name: 'citation_doi', content: '10.1234/a' }], [{ name: 'doi', value: '10.1234/b' }], '')).toThrow('identity');
	});
	it('creates an untranslated bundle with a source fingerprint and independent verification states', async () => {
		const parent = new Directory();
		const { folder } = await savePaperDirectory(asHandle(parent), input);
		const bundle = parent.directories.get(folder)!;
		expect([...bundle.files.keys()]).toEqual(['translation.json', 'checks.json', 'paper.md']);
		expect([...bundle.directories.keys()]).toEqual(['images']);
		expect(new TextDecoder().decode(bundle.files.get('paper.md') as ArrayBuffer)).toBe(input.markdown);
		const metadata = JSON.parse(bundle.files.get('translation.json') as string);
		expect(metadata).toMatchObject({ status: 'not-started', archiveStatus: 'complete', translationFile: 'paper.zh-CN.md', humanReview: 'not-reviewed', acquisition: { completeness: 'not-assessed' } });
		expect(metadata.sourceVersion.value).toMatch(/^[0-9a-f]{64}$/);
		const checks = JSON.parse(new TextDecoder().decode(bundle.files.get('checks.json') as ArrayBuffer));
		expect(checks.artifact.value).toBe(metadata.sourceVersion.value);
		expect(metadata.acquisition).toMatchObject({ checksFile: 'checks.json', completeness: checks.completeness, preservation: checks.preservation, coverage: checks.coverage });
	});
	it('never replaces an existing paper or translation, and refuses a file occupying the folder name', async () => {
		const parent = new Directory();
		const { folder } = await savePaperDirectory(asHandle(parent), input);
		const bundle = parent.directories.get(folder)!;
		bundle.files.set('paper.zh-CN.md', 'Manual translation');
		const before = [...bundle.files];
		await expect(savePaperDirectory(asHandle(parent), { ...input, markdown: 'Changed' })).rejects.toMatchObject({ reason: 'duplicate' });
		expect([...bundle.files]).toEqual(before);
		const other = new Directory(); other.files.set(folder, 'Protected file');
		await expect(savePaperDirectory(asHandle(other), input)).rejects.toMatchObject({ reason: 'exists' });
		expect(other.files.get(folder)).toBe('Protected file');
	});
	it('rejects missing or denied permission before any writes', async () => {
		await expect(authorizePaperDirectory()).rejects.toMatchObject({ reason: 'missing' });
		const parent = new Directory(); parent.permission = 'denied';
		await expect(authorizePaperDirectory(asHandle(parent))).rejects.toMatchObject({ reason: 'permission' });
		await expect(savePaperDirectory(asHandle(parent), input)).rejects.toMatchObject({ reason: 'permission' });
		expect(parent.directories.size).toBe(0);
	});
	it('does not create any files when image preparation fails', async () => {
		const parent = new Directory();
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')));
		await expect(savePaperDirectory(asHandle(parent), { ...input, markdown: '![Figure](https://example.org/a.png)' })).rejects.toMatchObject({ reason: 'download' });
		expect(parent.directories.size).toBe(0);
	});
	it('records a disk failure without claiming completion or deleting partial data', async () => {
		const parent = new Directory(); parent.failPaper = true;
		await expect(savePaperDirectory(asHandle(parent), input)).rejects.toMatchObject({ reason: 'write' });
		const folder = parent.directories.values().next().value!;
		expect(JSON.parse(folder.files.get('translation.json') as string).archiveStatus).toBe('failed');
		expect(folder.files.has('paper.md')).toBe(false);
	});
	it('passes Cell source hints to the downloader and writes the image report beside the note', async () => {
		const small = 'https://www.cell.com/cms/10.1234/test/asset/small/main.assets/gr1.png';
		const large = 'https://www.cell.com/cms/10.1234/test/asset/large/main.assets/gr1_lrg.png';
		const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
		const fetcher = vi.fn(async (_url: string, _options?: RequestInit) => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
		vi.stubGlobal('fetch', fetcher);
		const parent = new Directory();
		const { folder } = await savePaperDirectory(asHandle(parent), { ...input, source: 'https://www.cell.com/cell/fulltext/test', markdown: `![A](${small})`, imageSources: { [small]: large } });
		const bundle = parent.directories.get(folder)!;
		expect(fetcher.mock.calls[0][0]).toBe(large);
		expect([...bundle.directories.get('images')!.files.keys()]).toEqual(['image-1.png']);
		const report = JSON.parse(new TextDecoder().decode(bundle.files.get('image-report.json') as ArrayBuffer));
		expect(report.items[0].selection).toBe('preferred');
	});
	it('recognizes a DOI after renaming its directory, title or year, without downloading or touching translations', async () => {
		const parent = new Directory();
		const { folder } = await savePaperDirectory(asHandle(parent), input);
		const original = parent.directories.get(folder)!;
		original.files.set('paper.zh-CN.md', 'Translation and annotations');
		const metadata = JSON.parse(original.files.get('translation.json') as string);
		metadata.doi = 'https://doi.org/10.1038/S41592-025-02899-6';
		original.files.set('translation.json', JSON.stringify(metadata));
		parent.directories.delete(folder); parent.directories.set('Renamed archive', original);
		const before = [...original.files];
		const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
		await expect(savePaperDirectory(asHandle(parent), { ...input, title: 'Changed title', identity: { ...identity, published: '2026' }, markdown: '![A](https://example.org/image.png)' })).rejects.toMatchObject({ reason: 'duplicate', folder: 'Renamed archive' });
		expect(fetcher).not.toHaveBeenCalled();
		expect([...original.files]).toEqual(before);
		expect(parent.directories.size).toBe(1);
		const saved = await savePaperDirectory(asHandle(parent), { ...input, source: 'https://genomebiology.biomedcentral.com/articles/10.1038/s41592-025-02899-6?utm_source=chatgpt.com#Sec1', title: 'Changed title' }, undefined, { newVersion: true });
		expect(saved.folder).toContain('__v_');
		expect([...original.files]).toEqual(before);
		const version = parent.directories.get(saved.folder)!;
		expect(version.files.has('paper.zh-CN.md')).toBe(false);
		const versionMetadata = JSON.parse(version.files.get('translation.json') as string);
		expect(versionMetadata.previousArchives).toEqual(['Renamed archive']);
		expect(versionMetadata.sourceUrl).toBe('https://genomebiology.biomedcentral.com/articles/10.1038/s41592-025-02899-6');
	});
	it('rechecks DOI inside the write lock to catch a concurrent archive', async () => {
		const parent = new Directory();
		vi.stubGlobal('navigator', { locks: { request: async (_name: string, callback: () => unknown) => {
			const other = new Directory();
			other.files.set('translation.json', JSON.stringify({ schemaVersion: 1, sourceFile: 'paper.md', doi: identity.doi, archiveStatus: 'writing' }));
			parent.directories.set('Concurrent archive', other);
			return callback();
		} } });
		await expect(savePaperDirectory(asHandle(parent), input)).rejects.toMatchObject({ reason: 'duplicate', folder: 'Concurrent archive' });
		expect([...parent.directories.keys()]).toEqual(['Concurrent archive']);
	});
	it('does not guess unknown DOI or recurse, and does not silently skip unreadable metadata', async () => {
		const parent = new Directory();
		const nested = new Directory(); parent.directories.set('Unrelated', nested);
		const hidden = new Directory(); nested.directories.set('Nested', hidden);
		hidden.files.set('translation.json', '{invalid');
		await savePaperDirectory(asHandle(parent), input);
		const unknown = { ...input, identity: { doi: null, published: null } };
		await savePaperDirectory(asHandle(parent), unknown);
		await savePaperDirectory(asHandle(parent), unknown);
		expect(parent.directories.size).toBe(4);
		nested.files.set('translation.json', '{invalid');
		await expect(savePaperDirectory(asHandle(parent), input)).rejects.toMatchObject({ reason: 'index', folder: 'Unrelated' });
		expect(parent.directories.size).toBe(4);
	});
});
