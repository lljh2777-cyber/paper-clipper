import { afterEach, describe, expect, it, vi } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { createImageArchive, createImageDownloadSession, prepareImageFiles } from './image-archive';
import { paperFolderName } from './paper-bundle';
import { markdownSha256 } from './manual-export-report';

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
function mockFetch() {
	const fetcher = vi.fn(async (_url: string, _options?: RequestInit) => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
	vi.stubGlobal('fetch', fetcher);
	return fetcher;
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('manual image ZIP', () => {
	it('localizes figure citations only when their mapped image was archived, preserving labels and unrelated links', async () => {
		mockFetch();
		const source = 'https://www.nature.com/articles/test';
		const input = '---\nsource: https://www.nature.com/articles/test#Fig1\n---\nSee [**1b**](https://www.nature.com/articles/test#Fig1) and [panel][fig].\n\n![Figure](https://example.org/a.png)\n\n[fig]: #Fig1 "Panel"\n\n[Other](https://www.nature.com/articles/other#Fig1) [Missing](#Fig2) ` [code](#Fig1) `';
		const result = await createImageArchive(input, 'Paper', source, undefined, {}, undefined, undefined,
			{ [`${source}#Fig1`]: 'https://example.org/a.png', [`${source}#Fig2`]: 'https://example.org/missing.png' });
		const files = unzipSync(result.bytes);
		const md = strFromU8(files[`${result.fileName.slice(0, -4)}/paper.md`]);
		expect(md).toContain('source: https://www.nature.com/articles/test#Fig1');
		expect(md).toContain('[**1b**](<images/image-1.png>)');
		expect(md).toContain('[panel](<images/image-1.png> "Panel")');
		expect(md).toContain('[Other](https://www.nature.com/articles/other#Fig1) [Missing](#Fig2) ` [code](#Fig1) `');
	});
	it('preserves frontmatter and prose, localizes inline/reference images, deduplicates signed URLs', async () => {
		const fetcher = mockFetch();
		const input = '---\r\ncustom: keep\r\n---\r\n# Paper\n\n![A](https://cdn.example.org/a?Expires=42&Signature=secret "Caption")\n\n![B][fig]\n\n[fig]: https://cdn.example.org/a?Expires=42&Signature=secret\n\n`![code](https://other.example.org/x)`';
		const result = await createImageArchive(input, '../../CON', 'https://example.org/paper');
		const files = unzipSync(result.bytes);
		const md = strFromU8(files[Object.keys(files).find(key => key.endsWith('/paper.md'))!]);
		expect(md).toContain('---\r\ncustom: keep\r\n---\r\n# Paper');
		expect(md).toContain('![A](<images/image-1.png> "Caption")');
		expect(md).toContain('![B](<images/image-1.png>)');
		expect(md).toContain('`![code](https://other.example.org/x)`');
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(fetcher.mock.calls[0]).toEqual(['https://cdn.example.org/a?Expires=42&Signature=secret', expect.objectContaining({ credentials: 'omit', redirect: 'error' })]);
		expect(Object.keys(files)).toHaveLength(5);
		expect(Object.keys(files).every(key => !key.split('/').includes('..'))).toBe(true);
		expect(result.fileName).not.toMatch(/[\\/]/);
	});
	it('resolves relative addresses and keeps edits and caption text', async () => {
		mockFetch();
		const result = await createImageArchive('Edited\n![x](/a.png)\nFigure 1. Caption', 'Paper', 'https://example.org/article');
		const files = unzipSync(result.bytes);
		expect(strFromU8(files[Object.keys(files).find(key => key.endsWith('/paper.md'))!])).toBe('Edited\n![x](<images/image-1.png>)\nFigure 1. Caption');
	});
	it.each(['http://127.0.0.1/x', 'http://localhost/x', 'http://192.168.1.2/x', 'file:///tmp/x', 'data:image/png;base64,AA', 'https://user:pass@example.org/a'])('rejects unsupported address %s before requesting', async url => {
		const fetcher = mockFetch();
		await expect(createImageArchive(`![x](${url})`, 'Paper', 'https://example.org')).rejects.toMatchObject({ reason: 'unsupported' });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it('rejects HTML media rather than silently leaving remote images', async () => {
		mockFetch();
		await expect(createImageArchive('<img src="https://example.org/a">', 'Paper', 'https://example.org')).rejects.toMatchObject({ reason: 'unsupported' });
	});
	it('rejects login HTML even when mislabeled as an image', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Login</html>', { headers: { 'Content-Type': 'image/png' } })));
		await expect(createImageArchive('![x](https://example.org/a)', 'Paper', 'https://example.org')).rejects.toMatchObject({ reason: 'unsupported', imageNumber: 1 });
	});
	it('fails atomically when a later image cannot be fetched', async () => {
		const fetcher = vi.fn(async (url: string) => {
			if (url.endsWith('/b')) throw new Error('private URL should not leak');
			return new Response(png, { headers: { 'Content-Type': 'image/png' } });
		});
		vi.stubGlobal('fetch', fetcher);
		await expect(createImageArchive('![x](https://example.org/a)\n![y](https://example.org/b)', 'Paper', 'https://example.org')).rejects.toMatchObject({ reason: 'download', imageNumber: 2, message: 'download' });
	});
	it('rejects oversized responses and too many images', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response(png, { headers: { 'Content-Length': String(21 * 1024 * 1024) } })));
		await expect(createImageArchive('![x](https://example.org/a)', 'Paper', 'https://example.org')).rejects.toMatchObject({ reason: 'limit' });
		await expect(createImageArchive(Array.from({ length: 201 }, (_, i) => `![x](https://example.org/${i})`).join('\n'), 'Paper', 'https://example.org')).rejects.toMatchObject({ reason: 'limit' });
	});
	it('exports image-free notes without network requests', async () => {
		const fetcher = mockFetch();
		const result = await createImageArchive('My note', 'Paper', 'https://example.org');
		expect(result.imageCount).toBe(0);
		const files = unzipSync(result.bytes);
		const root = result.fileName.slice(0, -4);
		expect(root).toMatch(/^unknown_Paper__[0-9a-f-]+$/);
		expect(Object.keys(files).sort()).toEqual(['checks.json', 'images/', 'paper.md', 'translation.json'].map(name => `${root}/${name}`));
		expect(fetcher).not.toHaveBeenCalled();
	});
	it('uses shared directory naming and hashes the localized source for translation', async () => {
		mockFetch();
		const identity = { doi: 'https://doi.org/10.1234/EXAMPLE', published: '2026-10-15' };
		const result = await createImageArchive('![A](https://example.org/a.png)', 'A short title', 'https://example.org', undefined, {}, undefined, identity);
		const files = unzipSync(result.bytes);
		const root = result.fileName.slice(0, -4);
		const metadata = JSON.parse(strFromU8(files[`${root}/translation.json`]));
		const checks = JSON.parse(strFromU8(files[`${root}/checks.json`]));
		expect(root).toBe(paperFolderName('A short title', { ...identity, doi: '10.1234/example' }, metadata.id));
		expect(metadata).toMatchObject({ schemaVersion: 1, doi: '10.1234/example', published: identity.published,
			sourceFile: 'paper.md', translationFile: 'paper.zh-CN.md', status: 'not-started', archiveStatus: 'complete',
			acquisition: { checksFile: 'checks.json', images: 1, completeness: checks.completeness, preservation: checks.preservation, coverage: checks.coverage } });
		expect(metadata.sourceVersion).toEqual({ algorithm: 'sha256', value: await markdownSha256(strFromU8(files[`${root}/paper.md`])) });
		expect(metadata.sourceVersion.value).toBe(checks.artifact.value);
		expect(files[`${root}/paper.zh-CN.md`]).toBeUndefined();
	});
	it('rejects invalid explicit DOI before downloading images', async () => {
		const fetcher = mockFetch();
		await expect(createImageArchive('![A](https://example.org/a.png)', 'Paper', 'https://example.org', undefined, {}, undefined,
			{ doi: '../bad', published: null })).rejects.toThrow('Invalid paper DOI');
		expect(fetcher).not.toHaveBeenCalled();
	});
	it.each(['image', 'esm'])('prefers full-size Nature %s images and records the chosen source', async kind => {
		const fetcher = mockFetch();
		const small = `https://media.springernature.com/lw685/springer-static/${kind}/art%3A10.1234%2Ftest/MediaObjects/Fig1.png`;
		const markdown = `![Figure 1](${small})\n\nOriginal caption.`;
		const prepared = await prepareImageFiles(markdown, 'https://www.nature.com/articles/test');
		expect(fetcher.mock.calls[0][0]).toBe(small.replace('/lw685/', '/full/'));
		expect(strFromU8(prepared.files['paper.md'])).toBe('![Figure 1](<images/Fig-1.png>)\n\nOriginal caption.');
		expect(JSON.parse(strFromU8(prepared.files['image-report.json'])).items).toEqual([{ file: 'images/Fig-1.png', selection: 'preferred' }]);
	});
	it.each(['denied', 'invalid-image', 'oversize'])('falls back once and records %s high-resolution failures', async failure => {
		const fetcher = mockFetch();
		const small = 'https://www.cell.com/cms/10.1234/test/asset/small/main.assets/gr1.png';
		const large = 'https://www.cell.com/cms/10.1234/test/asset/large/main.assets/gr1_lrg.png';
		fetcher.mockResolvedValueOnce(failure === 'denied' ? new Response('Denied', { status: 403 }) :
			failure === 'invalid-image' ? new Response('Login', { headers: { 'Content-Type': 'image/png' } }) :
			new Response(png, { headers: { 'Content-Length': String(21 * 1024 * 1024) } }));
		const prepared = await prepareImageFiles(`![A](${small})\n![B](${small})`, 'https://www.cell.com/cell/fulltext/test', undefined, { [small]: large });
		expect(fetcher.mock.calls.map(call => call[0])).toEqual([large, small]);
		expect(prepared.imageCount).toBe(1);
		expect(prepared.files['images/image-1.png']).toEqual(png);
		expect(JSON.parse(strFromU8(prepared.files['image-report.json'])).items[0].selection).toBe('original-fallback');
	});
	it('retries transient errors and 503 responses on preferred images without unnecessary fallback', async () => {
		const small = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1186%2Fs13059-019-1713-4/MediaObjects/Fig4.png';
		const large = small.replace('/lw685/', '/full/');
		const fetcher = vi.fn()
			.mockRejectedValueOnce(new TypeError('fetch failed'))
			.mockResolvedValueOnce(new Response('Busy', { status: 503 }))
			.mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': 'image/png' } }));
		vi.stubGlobal('fetch', fetcher);
		const prepared = await prepareImageFiles(`![Fig 4](${small})`, 'https://link.springer.com/article/10.1186/s13059-019-1713-4');
		expect(fetcher.mock.calls.map(call => call[0])).toEqual([large, large, large]);
		expect(prepared.checks.images?.originalFallbacks).toBe(0);
		expect(JSON.parse(strFromU8(prepared.files['image-report.json'])).items[0].selection).toBe('preferred');
	});
	it.each(['seconds', 'HTTP date'])('waits for 429 Retry-After in %s before requesting the asset again', async kind => {
		const current = new Date('2026-11-28T08:00:00Z');
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		vi.setSystemTime(current);
		const retryAfter = kind === 'seconds' ? '2' : new Date(current.getTime() + 2000).toUTCString();
		let started!: () => void;
		const firstRequest = new Promise<void>(resolve => { started = resolve; });
		const fetcher = mockFetch();
		fetcher.mockImplementationOnce(async () => {
			started();
			return new Response('Busy', { status: 429, headers: { 'Retry-After': retryAfter } });
		});
		const pending = prepareImageFiles('![Figure](https://example.org/figure)', 'https://example.org/paper');
		await firstRequest;
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(1999);
		expect(fetcher).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).imageCount).toBe(1);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
	it.each([429, 503, 403, 200])('stops before fallback on a long cooldown or HTML challenge (%i)', async status => {
		const small = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1234%2Ftest/MediaObjects/Fig1.png';
		const fetcher = mockFetch();
		const limited = status === 429 || status === 503;
		fetcher.mockResolvedValueOnce(new Response('Unavailable', { status, headers: limited ?
			{ 'Retry-After': '3600' } : { 'Content-Type': 'text/html' } }));
		await expect(prepareImageFiles(`![Figure](${small})`, 'https://www.nature.com/articles/test')).rejects.toMatchObject({
			reason: 'download', paused: true, requests: [{ httpStatus: status, paused: true, retryAt: limited ? expect.any(Number) : undefined }],
		});
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([small.replace('/lw685/', '/full/')]);
	});
	it('retries a truncated 200 response before marking the file complete', async () => {
		const fetcher = mockFetch();
		fetcher.mockResolvedValueOnce(new Response(png.slice(0, -1), {
			headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length) },
		}));
		const result = await prepareImageFiles('![A](https://example.org/a.png)', 'https://example.org/paper');
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(result.files['images/image-1.png']).toEqual(png);
	});
	it.each([206, 200])('resumes a stable range or replaces the prefix on HTTP %i', async status => {
		const fetcher = mockFetch();
		const etag = '"v1"';
		const headers = { 'Content-Type': 'image/png', 'Accept-Ranges': 'bytes', 'Content-Length': String(png.length), etag };
		fetcher.mockResolvedValueOnce(new Response(png.slice(0, 5), { headers }));
		fetcher.mockResolvedValueOnce(status === 206 ? new Response(png.slice(5), { status, headers: {
			...headers, 'Content-Length': '4', 'Content-Range': 'bytes 5-8/9',
		} }) : new Response(png, { headers: { ...headers, etag: '"v2"' } }));
		const result = await prepareImageFiles('![A](https://example.org/a.png)', 'https://example.org/paper');
		expect(fetcher.mock.calls[1][1]?.headers).toEqual({ Range: 'bytes=5-', 'If-Range': etag });
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(result.files['images/image-1.png']).toEqual(png);
	});
	it('pauses queued same-origin jobs after repeated 429s, then resumes only missing images', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		const page = 'https://example.org/paper';
		const urls = ['ok', 'busy', 'later'].map(name => 'https://example.org/' + name);
		const session = createImageDownloadSession();
		const fetcher = mockFetch();
		let recover = false;
		fetcher.mockImplementation(async url => url === urls[1] && !recover
			? new Response('Busy', { status: 429, headers: { 'Retry-After': '1' } })
			: new Response(png, { headers: { 'Content-Type': 'image/png' } }));
		const markdown = urls.map(url => `![Image](${url})`).join('\n');
		const run = () => prepareImageFiles(markdown, page, undefined, {}, undefined, {}, [], undefined, session);
		const first = expect(run()).rejects.toMatchObject({ reason: 'download', paused: true, imageNumber: 2 });
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		await vi.advanceTimersByTimeAsync(2000);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([urls[0], urls[1], urls[1]]);
		await vi.advanceTimersByTimeAsync(2000);
		await first;
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([urls[0], urls[1], urls[1], urls[1]]);
		recover = true;
		fetcher.mockClear();
		const retry = run();
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		await vi.advanceTimersByTimeAsync(500);
		expect((await retry).imageCount).toBe(3);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual(urls.slice(1));
	});

	it('honors the last 429 cooldown when the user retries a failed save', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		vi.setSystemTime(new Date('2026-11-28T08:00:00Z'));
		const session = createImageDownloadSession();
		const url = 'https://example.org/rate-limited.gif';
		const run = (progress?: () => void) => prepareImageFiles(`![Figure](${url})`, url, progress, {}, undefined, {}, [], undefined, session);
		let started!: () => void;
		const firstRequest = new Promise<void>(resolve => { started = resolve; });
		const fetcher = vi.fn(async () => {
			started();
			return new Response('Busy', { status: 429, headers: { 'Retry-After': '1' } });
		});
		vi.stubGlobal('fetch', fetcher);
		const failed = expect(run()).rejects.toMatchObject({ requests: [{ url, httpStatus: 429 }] });
		await firstRequest;
		await vi.advanceTimersByTimeAsync(2000);
		await failed;
		expect(fetcher).toHaveBeenCalledTimes(3);
		fetcher.mockImplementationOnce(async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
		let resumed!: () => void;
		const retryStarted = new Promise<void>(resolve => { resumed = resolve; });
		const retry = run(resumed);
		await retryStarted;
		await vi.advanceTimersByTimeAsync(999);
		expect(fetcher).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect((await retry).imageCount).toBe(1);
		expect(fetcher).toHaveBeenCalledTimes(4);
	});
	it('resumes only a failed bioRxiv extended figure and retains downloaded formula images', async () => {
		const page = 'https://www.biorxiv.org/content/10.64898/2026.05.05.123456v1.full';
		const formula = 'https://www.biorxiv.org/sites/default/files/highwire/biorxiv/early/2026/05/05/2026.05.05.123456/embed/graphic-6.gif';
		const medium = 'https://www.biorxiv.org/content/biorxiv/early/2026/05/05/2026.05.05.123456/F6.medium.gif';
		const large = medium.replace('.medium.gif', '.large.jpg');
		const gif = new TextEncoder().encode('GIF89a');
		let recover = false;
		const fetcher = vi.fn(async (url: string) => url === large || url === medium && !recover
			? new Response('Unavailable', { status: url === large ? 404 : 403 })
			: new Response(gif, { headers: { 'Content-Type': 'image/gif' } }));
		vi.stubGlobal('fetch', fetcher);
		const session = createImageDownloadSession();
		const markdown = `![Formula](${formula})\n\n![Extended Data Fig. 2](${medium})`;
		const save = () => createImageArchive(markdown, 'Preprint', page, undefined, { [medium]: large }, undefined, undefined, {}, [], undefined, session);
		await expect(save()).rejects.toMatchObject({ reason: 'download', imageNumber: 2, requests: [
			{ imageNumber: 2, url: large, httpStatus: 404 }, { imageNumber: 2, url: medium, httpStatus: 403 },
		] });
		recover = true;
		fetcher.mockClear();
		const result = await save();
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([large, medium]);
		const files = unzipSync(result.bytes);
		const folder = result.fileName.slice(0, -4);
		expect(files[`${folder}/images/image-1.gif`]).toEqual(gif);
		expect(files[`${folder}/images/Extended-Fig-2.gif`]).toEqual(gif);
		expect(strFromU8(files[`${folder}/paper.md`])).toBe('![Formula](<images/image-1.gif>)\n\n![Extended Data Fig. 2](<images/Extended-Fig-2.gif>)');
		expect(result.checks.images?.originalFallbacks).toBe(1);
	});
	it('does not retry 403/404 or validation failures before falling back', async () => {
		const small = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1186%2Fs12859-024-05935-y/MediaObjects/Fig2.png';
		const large = small.replace('/lw685/', '/full/');
		const fetcher = vi.fn()
			.mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
			.mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': 'image/png' } }));
		vi.stubGlobal('fetch', fetcher);
		const prepared = await prepareImageFiles(`![Fig 2](${small})`, 'https://link.springer.com/article/10.1186/s12859-024-05935-y');
		expect(fetcher.mock.calls.map(call => call[0])).toEqual([large, small]);
		expect(prepared.checks.images?.originalFallbacks).toBe(1);
	});
	it('downloads distinct origins concurrently while preserving deterministic numbering and optional citation.bib', async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const resolvers: Record<string, () => void> = {};
		const fetcher = vi.fn((url: string) => new Promise<Response>(resolve => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			const body = new Uint8Array([...png, Number(url.slice(-1))]);
			resolvers[url] = () => {
				inFlight--;
				resolve(new Response(body, { headers: { 'Content-Type': 'image/png' } }));
			};
		}));
		vi.stubGlobal('fetch', fetcher);
		const address = (n: number) => `https://cdn${n}.example.org/${n}`;
		const markdown = Array.from({ length: 6 }, (_, i) => `![Img ${i + 1}](${address(i + 1)})`).join('\n');
		const pending = createImageArchive(markdown, 'Paper', 'https://example.org', undefined, {}, undefined,
			{ doi: '10.1234/conc', published: '2026-01-01' }, {}, [], '@article{key2026, title = {Paper}}\n');
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
		expect(maxInFlight).toBe(3);
		// Resolve out of order: 3, 2, 1, then 6, 5, 4.
		for (const index of [3, 2, 1]) resolvers[address(index)]();
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(6));
		for (const index of [6, 5, 4]) resolvers[address(index)]();
		const archive = await pending;
		const files = unzipSync(archive.bytes);
		const root = archive.fileName.slice(0, -4);
		expect(files[`${root}/images/image-1.png`][png.length]).toBe(1);
		expect(files[`${root}/images/image-5.png`][png.length]).toBe(5);
		expect(files[`${root}/images/image-6.png`][png.length]).toBe(6);
		expect(strFromU8(files[`${root}/citation.bib`])).toBe('@article{key2026, title = {Paper}}\n');
	});
});
