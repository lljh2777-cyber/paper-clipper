import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { marked } from 'marked';
import { assetLimits, collectImages, collectPlosFigures, fetchImage, imageAttachments, imageExtension, isPublicAddress, localizeImages } from './paper-assets.mjs';
import { collectImageSources, imageDownloadCandidates, imageFileStems, recoveryUrl } from '../src/utils/image-sources.mjs';
import { imagePath } from '../src/utils/paper-integrity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDXsAAAAASUVORK5CYII=', 'base64');
const image = { bytes: png, contentType: 'image/png' };
let directory;
before(async () => {
	await mkdir(path.join(root, 'output/browser-fetch/tests'), { recursive: true });
	directory = await mkdtemp(path.join(root, 'output/browser-fetch/tests/assets-'));
});
const options = name => ({ output: path.join(directory, `${name}.md`), url: 'https://publisher.example/article' });

const tiff = { contentType: 'image/tiff', bytes: Buffer.from('SUkqAAgAAAAJAAABAwABAAAAAQAAAAEBAwABAAAAAQAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAAegAAABUBAwABAAAAAQAAABYBBAABAAAAAQAAABcBBAABAAAAAQAAAAAAAAAA', 'base64') };
const plos = 'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0304215';
const figureId = '10.1371/journal.pone.0304215.g001';
const plosUrl = size => new URL('article/figure/image?' + (['large', 'original'].includes(size) ? 'download&' : '') + 'size=' + size + '&id=' + figureId, plos).href;
const figure = `<div class="figure" data-doi="${figureId}">
	<div class="img-box"><a href="${plosUrl('medium')}"><img src="article/figure/image?size=inline&amp;id=${figureId}"></a></div>
	<div class="figure-inline-download"><a href="${plosUrl('large')}">PNG</a><a href="${plosUrl('original')}">TIFF</a></div></div>`;
const plosDoc = (html = figure) => parseHTML('<html><body>' + html + '</body></html>').document;

test('numbered assets use stable safe names, preserve repeated references and keep unrelated images distinct', async () => {
	const input = [
		'![Fig. 4: Atlas](/atlas.png)', '![thumbnail](/atlas.png#zoom)', '![Figure 4](/second.png)',
		'![Table S2](/table.png)', '![Fig 1../../secret](/logo.png)', '![Fig 5](/conflict.png)', '![Fig 6](/conflict.png)',
		'<img alt="Table 1" src="/table-one.png">',
	].join('\n\n');
	const { report, markdown } = await localizeImages(input, options('named'), { download: async () => image });
	assert.equal(report.downloaded, 6);
	assert.deepEqual(collectImages(markdown).map(i => path.basename(i.url)), [
		'Fig-4.png', 'Fig-4.png', 'Fig-4-2.png', 'Table-S2.png', 'image-4.png', 'image-5.png', 'image-5.png', 'Table-1.png',
	]);
});

test('maps responsive figures and extended pages to saved files only, without requesting links', async () => {
	const url = 'https://www.nature.com/articles/synthetic';
	const document = plosDoc('<figure><b id="Fig6">Fig. 6</b><picture><source srcset="/six.webp 2x"><img src="/six.jpg"></picture></figure>' +
		'<div id="Fig7" class="c-article-supplementary__item"><h3><a href="/articles/synthetic/figures/7" data-supp-info-image="/seven.jpg">More</a></h3></div>' +
		'<figure id="Fig8"><img src="/missing.jpg"></figure>');
	const input = ['---', 'source: ' + url + '#Fig6', '---', '[**6b**](#Fig6) [1a][ext] [More](/articles/synthetic/figures/7)',
		'[Other](/other#Fig6) [Missing](#Fig8) `[code](#Fig6)`', '', '![Figure](/six.webp) ![Extended Data Fig. 1](/seven.jpg) ![8](/missing.jpg)',
		'', '[ext]: #Fig7 "Detail"'].join('\r\n');
	const calls = [];
	const { report, markdown } = await localizeImages(input, { ...options('nature'), url, document }, {
		download: async target => {
			calls.push(target);
			if (target.endsWith('/missing.jpg')) throw new Error('HTTP 404');
			return image;
		},
	});
	assert.deepEqual(calls, ['six.webp', 'seven.jpg', 'missing.jpg'].map(name => new URL('/' + name, url).href));
	const [main, extended] = report.items;
	assert.equal(path.basename(main.file), 'image-1.png');
	assert.ok(markdown.includes(`[**6b**](<${main.relativePath}>) [1a](<${extended.relativePath}> "Detail") [More](<${extended.relativePath}>)`));
	assert.ok(markdown.includes('[Other](/other#Fig6) [Missing](#Fig8) `[code](#Fig6)`'));
	assert.ok(markdown.includes('source: ' + url + '#Fig6\r\n'));
	assert.ok(markdown.endsWith('[ext]: #Fig7 "Detail"'));
});

test('reads legacy zero-padded image paths alongside sequential filenames', () => {
	for (const file of ['image-001.webp', 'image-1.webp']) {
		assert.deepEqual(imagePath('paper.assets-Ab12Cd/' + file), ['paper.assets-Ab12Cd', file]);
	}
});

test('image quality limits PLOS requests and leaves identical Markdown names and captions in all modes', async () => {
	for (const [quality, sizes] of [['standard', ['inline']], ['hd', ['large']], ['hd-original', ['large', 'original']]]) {
		const calls = [];
		const { markdown, report } = await localizeImages('![Fig 1](' + plosUrl('inline') + ')\n\nLegend.',
			{ ...options(quality), url: plos, document: plosDoc(), imageQuality: quality }, {
				download: async (url, config) => { calls.push(url); return config.tiff ? tiff : image; },
			});
		assert.equal(report.quality, quality);
		assert.deepEqual(calls, sizes.map(plosUrl));
		assert.equal(report.items[0].displaySize, sizes[0]);
		assert.equal(report.originals?.downloaded ?? 0, sizes.length - 1);
		assert.match(markdown, /\/Fig-1.png>\)\n\nLegend\.$/);
	}
});

test('HD keeps a working embedded image when the publisher has no accessible larger copy', async () => {
	const calls = [];
	const { report } = await localizeImages('![Fig 1](' + plosUrl('inline') + ')',
		{ ...options('hd-fallback'), url: plos, document: plosDoc(), imageQuality: 'hd' }, {
			download: async url => { calls.push(url); if (url !== plosUrl('inline')) throw new Error('denied'); return image; },
		});
	assert.deepEqual(calls, ['large', 'medium', 'inline'].map(plosUrl));
	assert.equal(report.items[0].selection, 'original-fallback');
	assert.equal(report.originals, undefined);
});

test('publisher declarations select matching figures only, including after a serialized handoff', () => {
	const fixtures = [
		['https://www.sciencedirect.com/science/article/pii/S123456789', 'https://ars.els-cdn.com/content/image/1-s2.0-S123456789-gr1.jpg',
			'https://ars.els-cdn.com/content/image/1-s2.0-S123456789-gr1_lrg.jpg'],
		['https://www.science.org/doi/10.1126/science.example', 'https://www.science.org/cms/asset/id-a/science.example-f1_small.jpeg',
			'https://www.science.org/cms/asset/id-b/science.example-f1.jpeg'],
		['https://onlinelibrary.wiley.com/doi/full/10.1002/test.23', 'https://onlinelibrary.wiley.com/cms/asset/id-a/test23-fig-0001-m.png',
			'https://onlinelibrary.wiley.com/cms/asset/id-b/test23-fig-0001.png'],
		['https://pmc.ncbi.nlm.nih.gov/articles/PMC1234/', 'https://cdn.ncbi.nlm.nih.gov/pmc/blobs/9a/aa11/study-F1.jpg',
			'https://cdn.ncbi.nlm.nih.gov/pmc/blobs/9a/bb22/study-F1.png'],
	];
	for (const [page, small, large] of fixtures) {
		const doc = plosDoc('<figure><div class="image-container"><img src="' + small + '"></div><a href="' + large + '">Download high resolution image</a></figure>');
		const hints = JSON.parse(JSON.stringify(collectImageSources(doc, page)));
		assert.deepEqual(imageDownloadCandidates(small, page, hints), [large, small]);
		assert.deepEqual(imageDownloadCandidates(small, page, hints, 'standard'), [small]);
		assert.deepEqual(imageDownloadCandidates(small, page, {}, 'hd'), [small]);
		for (const bad of [large.replace(/1(?=(?:_lrg)?\.\w+$)/, '2'), large + '?Signature=private', large.replace(new URL(large).hostname, 'other.example'),
			large.replace('https:', 'http:'), large.replace(/\.\w+$/, '.html')]) {
			assert.deepEqual(imageDownloadCandidates(small, page, { [small]: { large: bad } }), [small]);
		}
		assert.deepEqual(imageDownloadCandidates(small, page.replace(new URL(page).hostname, 'publisher.example'), hints), [small]);
		assert.deepEqual(imageDownloadCandidates(small + '?token=signed', page, hints), [small + '?token=signed']);
	}
	const [page, small, large] = fixtures[0];
	assert.deepEqual(imageDownloadCandidates(small, page.replace('S123456789', 'S9999'), { [small]: { large } }), [small]);
	const [pmc, blob, target] = fixtures[3];
	assert.deepEqual(imageDownloadCandidates(blob, pmc, { [blob]: { large: target.replace('/9a/', '/8b/') } }), [blob]);
});

test('Copernicus selects declared print, web and thumbnail PNGs in order and binds recovery to the article and label', () => {
	const base = 'https://essd.copernicus.org/articles/15/1/2023/essd-15-1-2023';
	const page = base + '.html', fig = base + '-f01', webOnly = base + '-f02', table = base + '-t01';
	const doc = plosDoc('<a class="figure-link" href="' + fig + '-web.png"><img src="' + fig + '-thumb.png" ' +
		'data-printversion="essd-15-1-2023-f01.png"></a>' +
		'<a class="figure-link" href="' + webOnly + '-web.png"><img src="' + webOnly + '-thumb.png"></a>' +
		'<a class="table-link" href="' + table + '.png"><img src="' + table + '-thumb.png"></a>');
	const hints = JSON.parse(JSON.stringify(collectImageSources(doc, page)));
	for (const [prefix, stem, variants] of [[fig, 'Fig-1', ['', '-web']], [webOnly, 'Fig-2', ['-web']], [table, 'Table-1', ['']]]) {
		const small = prefix + '-thumb.png';
		const expected = [...variants.map(size => prefix + size + '.png'), small];
		assert.equal(imageFileStems([{ url: small }], page).get(small), stem);
		for (const quality of ['hd', 'hd-original']) assert.deepEqual(imageDownloadCandidates(small, page, hints, quality), expected);
		assert.deepEqual(imageDownloadCandidates(small, page, hints, 'standard'), [small]);
		assert.deepEqual(imageDownloadCandidates(small, page, {}), [small]);
		for (const url of expected) assert.equal(recoveryUrl(url, page, 'images/' + stem + '.png', false), url);
	}
	const small = fig + '-thumb.png';
	for (const bad of [table, webOnly, fig.replace('/1/', '/2/'), fig.replace('essd.', 'other.')].map(s => s + '.png')
		.concat(fig + '.png?signed=1')) {
		assert.deepEqual(imageDownloadCandidates(small, page, { [small]: { large: bad, medium: bad } }), [small]);
		assert.equal(recoveryUrl(bad, page, 'images/Fig-1.png', false), undefined);
	}
});

test('the largest declared responsive variant and a same-figure TIFF are separate, optional downloads', async () => {
	const page = 'https://onlinelibrary.wiley.com/doi/full/10.1002/test.23';
	const small = 'https://onlinelibrary.wiley.com/cms/asset/a/test23-fig-0001-m.png';
	const large = 'https://onlinelibrary.wiley.com/cms/asset/c/test23-fig-0001.png';
	const original = large.replace('/c/', '/d/').replace('.png', '.tif');
	const doc = plosDoc('<figure><img src="' + small + '" srcset="' + small + ' 300w, ' + large.replace('/c/', '/b/') +
		' 600w, ' + large + ' 2100w"><a href="' + original + '">TIFF</a></figure>');
	const hints = collectImageSources(doc, page);
	assert.deepEqual(hints[small], { large, original });
	assert.deepEqual(hints[large], { original });
	const calls = [];
	const { report } = await localizeImages('![Fig 2](' + small + ')', { ...options('wiley'), url: page, document: doc }, {
		download: async (url, config) => { calls.push(url); return config.tiff ? tiff : image; },
	});
	assert.deepEqual(calls, [large, original]);
	assert.equal(report.originals.downloaded, 1);
	assert.equal(path.basename(report.items[0].original.file), 'Fig-2.tif');
});

test('Frontiers IPX and Springer Nature upgrades keep article identifiers and signed URLs intact', () => {
	const page = 'https://www.frontiersin.org/journals/genetics/articles/10.3389/fgene.2022.1068075/full';
	const full = 'https://www.frontiersin.org/files/Articles/1068075/xml-images/fgene-13-1068075-g001.webp';
	const thumb = 'https://www.frontiersin.org/api/ipx/w=340&f=webp/' + full;
	assert.deepEqual(imageDownloadCandidates(thumb, page), [full, thumb]);
	assert.deepEqual(imageDownloadCandidates(thumb, page, {}, 'standard'), [thumb]);
	for (const invalid of [thumb.replace(full, full.replace('www.frontiersin.org', 'other.example')), thumb + '?token=keep',
		thumb.replace('1068075/', '1234567/'), thumb.replace('g001', 'e001')]) {
		assert.deepEqual(imageDownloadCandidates(invalid, page), [invalid]);
	}
	const medium = 'https://media.springernature.com/m685/springer-static/image/art%3A10.1038%2Fsample/MediaObjects/1.png';
	assert.deepEqual(imageDownloadCandidates(medium, 'https://www.nature.com/articles/sample'), [medium.replace('/m685/', '/full/'), medium]);
	assert.deepEqual(imageDownloadCandidates(medium, page, {}, 'standard'), [medium]);
});

test('PLOS upgrades only explicit links for the same publisher, paper and numbered figure', () => {
	const links = collectPlosFigures(plosDoc(), plos);
	assert.deepEqual(links.get(plosUrl('inline')), { large: plosUrl('large'), medium: plosUrl('medium'), original: plosUrl('original') });
	for (const bad of [plos.replace('plos.org', 'plos.org.example'), plos.replace('0304215', '0304216')]) {
		assert.equal(collectPlosFigures(plosDoc(), bad).size, 0);
	}
	assert.equal(collectPlosFigures(plosDoc(figure.replaceAll('.g001', '.e001')), plos).size, 0);
	for (const bad of [plosUrl('large').replace('.g001', '.g002'), plosUrl('large').replace('plosone', 'plosbiology'),
		plosUrl('large') + '&key=extra', plosUrl('large').replace('journals.plos.org', '127.0.0.1')]) {
		assert.equal(collectPlosFigures(plosDoc(figure.replace(plosUrl('large'), bad)), plos).get(plosUrl('inline')).large, undefined);
	}
});

test('PLOS embeds a declared PNG, keeps a separate TIFF once and preserves the two occurrences', async () => {
	const calls = [];
	const src = plosUrl('inline');
	const input = `![Fig 1](${src}) [![thumbnail](${src})](${plosUrl('medium')} "Preview")\n\n[PNG](${plosUrl('large')}) [TIFF](${plosUrl('original')})`;
	const reportAndText = await localizeImages(input,
		{ ...options('plos'), url: plos, document: plosDoc() }, {
			download: async (url, config) => { calls.push(url); return config.tiff ? tiff : image; },
		});
	const { report, markdown } = reportAndText;
	assert.deepEqual(calls, [plosUrl('large'), plosUrl('original')]);
	assert.equal(report.downloaded, 1);
	assert.equal(report.bytes, png.length + tiff.bytes.length);
	assert.deepEqual(report.originals, { downloaded: 1, failed: 0, bytes: tiff.bytes.length });
	const [item] = report.items;
	assert.equal(item.displaySize, 'large');
	assert.equal(path.basename(item.file), 'Fig-1.png');
	assert.equal(path.basename(item.original.file), 'Fig-1.tif');
	assert.deepEqual([item.width, item.height], [1, 1]);
	assert.deepEqual(collectImages(markdown).map(i => i.url), [item.relativePath, item.relativePath]);
	assert.ok(markdown.includes(`[![thumbnail](<${item.relativePath}>)](<${item.relativePath}> "Preview")`));
	assert.ok(markdown.endsWith(`[PNG](<${item.relativePath}>) [TIFF](<${item.original.relativePath}>)`));
	assert.deepEqual(await readFile(item.file), png);
	assert.deepEqual(await readFile(item.original.file), tiff.bytes);
	assert.equal(imageAttachments(item).length, 2);
	assert.throws(() => imageAttachments({ ...item, original: { ...item.original, file: '../other.tif' } }), /companion path/);
	assert.throws(() => imageExtension(tiff.bytes, 'image/tiff'), /Unsupported/);
	assert.throws(() => imageExtension(tiff.bytes.subarray(0, 15), 'image/tiff', { tiff: true }), /Truncated/);
});

test('PLOS falls back to declared medium or inline and reports failed or over-budget TIFFs separately', async () => {
	for (const allowed of ['medium', 'inline']) {
		const calls = [];
		const input = `[![A](${plosUrl('inline')})][preview] [TIFF](${plosUrl('original')})\n\n[preview]: ${plosUrl('medium')}`;
		const { report, markdown } = await localizeImages(input, { ...options('plos-fallback'), url: plos, document: plosDoc() }, {
			limits: { ...assetLimits, maxTotalBytes: allowed === 'inline' ? png.length : assetLimits.maxTotalBytes },
			download: async url => {
				calls.push(url);
				if (url === plosUrl('original')) return { bytes: png, contentType: 'image/tiff' };
				if (url !== plosUrl(allowed)) throw new Error('HTTP 404');
				return image;
			},
		});
		assert.deepEqual(calls, ['large', 'medium', allowed === 'medium' ? 'original' : 'inline'].map(plosUrl));
		assert.equal(report.items[0].displaySize, allowed);
		const file = report.items[0].relativePath;
		const wrapper = allowed === 'medium' ? `(<${file}>)` : '[preview]';
		assert.ok(markdown.startsWith(`[![A](<${file}>)]${wrapper} [TIFF](${plosUrl('original')})`));
		assert.equal(report.originals.failed, 1);
		assert.match(report.items[0].original.error, allowed === 'inline' ? /byte limit/ : /Invalid TIFF/);
		assert.equal(report.status, 'complete');
		assert.equal(report.bytes, png.length);
		assert.deepEqual(await readdir(report.directory), ['Fig-1.png']);
	}
});

test('selects only supported high-resolution sources without guessing Cell asset IDs or altering signed queries', () => {
	const page = 'https://www.cell.com/cell/fulltext/test';
	const small = '/cms/10.1234/test/asset/small/main.assets/gr1.png';
	const large = '/cms/10.1234/test/asset/different-id/main.assets/gr1_lrg.png?Signature=test';
	const doc = parseHTML(`<html><body><figure><img src="${small}" data-viewer-src="${large}"></figure></body></html>`).document;
	const before = doc.toString();
	const sources = collectImageSources(doc, page);
	assert.deepEqual(imageDownloadCandidates(small, page, sources), [new URL(large, page).href, new URL(small, page).href]);
	assert.equal(doc.toString(), before);
	assert.deepEqual(imageDownloadCandidates(small, page), [new URL(small, page).href]);
	assert.equal(Object.keys(collectImageSources(doc, 'https://cell.com.example.org/article')).length, 0);
	for (const bad of ['http://127.0.0.1/large.png', 'https://other.example/large.png', large.replace('gr1_lrg', 'gr2_lrg'), large.replace('10.1234/test', '10.1234/other')]) {
		const hints = { [new URL(small, page).href]: new URL(bad, page).href };
		assert.deepEqual(imageDownloadCandidates(small, page, hints), [new URL(small, page).href]);
	}
	const nature = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1234%2Ftest/MediaObjects/Fig1.png';
	assert.deepEqual(imageDownloadCandidates(nature + '?as=webp', page), [nature.replace('/lw685/', '/full/') + '?as=webp', nature + '?as=webp']);
	const extended = nature.replace('/image/', '/esm/');
	assert.deepEqual(imageDownloadCandidates(extended, page), [extended.replace('/lw685/', '/full/'), extended]);
	for (const untouched of [nature + '?Signature=keep', nature.replace('media.springernature.com', 'media.springernature.com.example.org'), nature.replace('/lw685/', '/full/'), 'https://images.example.org/a.png']) {
		assert.deepEqual(imageDownloadCandidates(untouched, page), [untouched]);
	}
});

test('downloads the preferred image or one original fallback with unchanged Markdown context', async () => {
	const small = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1234%2Ftest/MediaObjects/Fig1.png';
	const large = small.replace('/lw685/', '/full/');
	for (const fallback of [false, true]) {
		const calls = [];
		const result = await localizeImages(`Caption. ![A](${small}) and ![B](${small})`, options(`resolution-${fallback}`), {
			download: async url => { calls.push(url); if (fallback && url === large) throw new Error('HTTP 403'); return image; },
		});
		assert.deepEqual(calls, fallback ? [large, small] : [large]);
		assert.equal(result.report.items[0].selection, fallback ? 'original-fallback' : 'preferred');
		assert.equal(result.report.items[0].finalUrl, fallback ? small : large);
		assert.equal(result.report.downloaded, 1);
		assert.equal(result.report.items[0].occurrences, 2);
		assert.match(result.markdown, /^Caption\. /);
		assert.deepEqual(await readFile(result.report.items[0].file), png);
	}
});

test('finds Markdown, reference and HTML images without interpreting code, frontmatter or plain links as images', () => {
	const markdown = '---\ncover: "![metadata](https://ignore.example/meta)"\n---\n' +
		'[![a *label*](<https://images.example/a(1).png> "title")](https://keep.example)\n' +
		'![Ref][shared] and ![shared][] and ![shared]\n\n[shared]: /b.png "Reference title"\n\n' +
		'`![code](https://ignore.example/code)`\n\n```md\n![fenced](https://ignore.example/fence)\n```\n\n' +
		'<table><tr><td><img alt="raw" src="/c.png?x=1&amp;y=2" srcset="/big.png 2x"></td></tr></table>\n\n' +
		'<pre><img src="/ignore.png"></pre>\n\n![Escaped \\[alt\\]](https://images.example/d.png)';
	const images = collectImages(markdown);
	assert.equal(images.length, 6);
	assert.equal(images[0].url, 'https://images.example/a(1).png');
	assert.equal(images[1].title, 'Reference title');
	assert.equal(images[4].url, '/c.png?x=1&y=2');
	assert.equal(markdown.slice(images[4].start, images[4].end), 'src="/c.png?x=1&amp;y=2"');
});

test('deduplicates sources, writes real bytes, preserves surrounding text and links, and keeps original code and TeX', async () => {
	const url = 'https://images.example/a.png?x=1&y=2';
	const markdown = `Text $x_i + \\alpha$ before [![a](${url} "title")](https://publisher.example/large).\r\n` +
		`\r\n![ref][same]\r\n\r\n[same]: ${url} "reference"\r\n[ordinary][same]\r\n` +
		'\r\n`![code](' + url + ')`\r\n\r\n' + `<table>\r\n<tr><td><img alt='z' src='${url.replace('&', '&amp;')}' srcset='https://images.example/other 2x' width='42'></td></tr>\r\n</table>\r\n`;
	const calls = [];
	const result = await localizeImages(markdown, options('paper space'), { download: async url => { calls.push(url); return image; } });
	assert.deepEqual(calls, [url]);
	assert.equal(result.report.occurrences, 3);
	assert.equal(result.report.downloaded, 1);
	assert.equal(result.report.failed, 0);
	const asset = result.report.items[0];
	assert.equal(asset.occurrences, 3);
	assert.deepEqual(await readFile(asset.file), png);
	assert.ok(asset.relativePath.includes('%20'));
	assert.ok(!result.markdown.includes('srcset='));
	assert.ok(result.markdown.includes('Text $x_i + \\alpha$ before'));
	assert.ok(result.markdown.includes('](https://publisher.example/large).\r\n'));
	assert.ok(result.markdown.includes(`[same]: ${url} "reference"`));
	assert.ok(result.markdown.includes('`![code](' + url + ')`'));
	assert.ok(result.markdown.includes("width='42'"));
	const doc = parseHTML(`<html><body>${marked.parse(result.markdown)}</body></html>`).document;
	assert.deepEqual([...doc.querySelectorAll('img')].map(img => img.getAttribute('src')), Array(3).fill(asset.relativePath));
	assert.equal(doc.querySelector('a[href="' + asset.relativePath + '"]').textContent, 'ordinary');
});

test('retains failed URLs verbatim, limits unique images/bytes, and does not create directories when none succeed', async () => {
	const markdown = '![a](https://images.example/a) ![b](https://images.example/b) ![c](https://images.example/c)';
	const first = await localizeImages(markdown, options('failure'), { download: async () => { throw new Error('Image HTTP 403.'); } });
	assert.equal(first.markdown, markdown);
	assert.equal(first.report.status, 'partial');
	assert.equal(first.report.failed, 3);
	assert.equal(first.report.directory, undefined);
	const limits = { ...assetLimits, maxImages: 2, maxTotalBytes: png.length };
	let calls = 0;
	const second = await localizeImages(markdown, options('limit'), { limits, download: async () => { calls++; return image; } });
	assert.equal(calls, 1);
	assert.equal(second.report.downloaded, 1);
	assert.equal(second.report.failed, 2);
	assert.equal((await readdir(second.report.directory)).length, 1);
	const tooLarge = await localizeImages('![a](https://images.example/a)', options('oversize'), {
		limits: { ...assetLimits, maxBytes: 1 }, download: async () => image,
	});
	assert.equal(tooLarge.report.downloaded, 0);
	assert.match(tooLarge.report.items[0].error, /byte limit/);
});

test('new runs never replace old attachments, including when all later downloads fail', async () => {
	const markdown = '![a](https://images.example/a)';
	const first = await localizeImages(markdown, options('repeat'), { download: async () => image });
	const timestamp = (await stat(first.report.items[0].file)).mtimeMs;
	const second = await localizeImages(markdown, options('repeat'), { download: async () => image });
	assert.notEqual(second.report.directory, first.report.directory);
	await localizeImages(markdown, options('repeat'), { download: async () => { throw new Error('offline'); } });
	assert.deepEqual(await readFile(first.report.items[0].file), png);
	assert.equal((await stat(first.report.items[0].file)).mtimeMs, timestamp);
});

test('rejects non-public addresses, credential URLs and unsupported schemes before download', async () => {
	for (const address of ['127.0.0.1', '10.1.1.1', '192.168.1.1', '169.254.169.254', '100.64.1.1', '224.1.1.1',
		'::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2001:db8::1', '2002:7f00:1::1', 'not-an-ip']) assert.equal(isPublicAddress(address), false, address);
	for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);
	const urls = ['http://127.1/a', 'http://0x7f000001/a', 'http://[::1]/a', 'https://user:pass@images.example/a', 'file:///private.png', 'blob:https://images.example/id', 'data:image/svg+xml,svg'];
	const result = await localizeImages(urls.map(url => `![](${url})`).join('\n'), options('unsafe'), { download: async () => { assert.fail('must not fetch'); } });
	assert.equal(result.report.failed, 7);
	assert.equal(result.report.downloaded, 0);
});

test('validates image MIME and magic bytes instead of URL suffix or Content-Disposition', () => {
	assert.equal(imageExtension(png, 'image/png; charset=binary'), 'png');
	assert.equal(imageExtension(Buffer.from('GIF89aabcdef'), 'image/gif'), 'gif');
	assert.equal(imageExtension(Buffer.from('RIFF0000WEBP0000'), 'image/webp'), 'webp');
	for (const [bytes, type] of [[Buffer.from('<html>login</html>'), 'image/png'], [png, 'text/html'], [Buffer.from('<svg/>'), 'image/svg+xml'], [Buffer.alloc(0), 'image/jpeg']]) {
		assert.throws(() => imageExtension(bytes, type));
	}
});

test('HTTP transport enforces status, MIME, stream size, timeout, redirect limits and redirect address validation', async () => {
	let receivedHeaders;
	let flakyHits = 0;
	let deniedHits = 0;
	const server = createServer((request, response) => {
		receivedHeaders = request.headers;
		if (request.url === '/png') response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Disposition': 'attachment; filename="../../outside.exe"' }).end(png);
		else if (request.url === '/flaky') {
			if (++flakyHits === 1) response.writeHead(503).end('busy');
			else response.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
		} else if (request.url === '/redirect') response.writeHead(302, { Location: '/png' }).end();
		else if (request.url === '/private') response.writeHead(302, { Location: 'http://127.0.0.1/private' }).end();
		else if (request.url === '/loop') response.writeHead(302, { Location: '/loop' }).end();
		else if (request.url === '/denied') { deniedHits++; response.writeHead(403).end('denied'); }
		else if (request.url === '/html') response.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Login</html>');
		else if (request.url === '/fake') response.writeHead(200, { 'Content-Type': 'image/png' }).end('<html>Login</html>');
		else if (request.url === '/large') { response.writeHead(200, { 'Content-Type': 'image/png' }); response.write(png); response.end(png); }
		else if (request.url === '/length') response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': 1000000 }).end(png);
		else if (request.url === '/slow') { /* The client must time out without receiving any response. */ }
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://images.example:${server.address().port}`;
	const lookup = (_host, options, callback) => options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
	try {
		const fetched = await fetchImage(`${base}/redirect`, { lookup });
		assert.deepEqual(fetched.bytes, png);
		assert.equal(fetched.finalUrl, `${base}/png`);
		const retried = await fetchImage(`${base}/flaky`, { lookup });
		assert.deepEqual(retried.bytes, png);
		assert.equal(flakyHits, 2);
		assert.equal(receivedHeaders.cookie, undefined);
		assert.equal(receivedHeaders.authorization, undefined);
		for (const [route, pattern] of [['/private', /Private/], ['/loop', /redirect limit/], ['/denied', /HTTP 403/], ['/html', /Content-Type/], ['/fake', /bytes do not match/]]) {
			await assert.rejects(fetchImage(base + route, { lookup }), pattern);
		}
		assert.equal(deniedHits, 1);
		for (const route of ['/large', '/length']) await assert.rejects(fetchImage(base + route, { lookup, maxBytes: png.length }), /byte limit/);
		await assert.rejects(fetchImage(base + '/slow', { lookup, timeout: 30 }), /abort/i);
		await assert.rejects(fetchImage(`http://localhost:${server.address().port}/png`), /private or reserved/);
	} finally {
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
	}
});
