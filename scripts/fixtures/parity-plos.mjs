import { readFileSync } from 'node:fs';

const doi = '10.1371/journal.pone.0123456';
const source = 'https://journals.plos.org/plosone/article?id=' + doi;
const title = 'Spatial observations across two survey regions';
const id = n => doi + '.g00' + n;
const url = (n, size) => new URL('article/figure/image?' + (['large', 'original'].includes(size) ? 'download&' : '') +
	'size=' + size + '&id=' + id(n), source).href;

function figure(n, caption) {
	const credit = 'https://doi.org/' + id(n);
	return '<div class="figure" data-doi="' + id(n) + '">' +
		'<div class="img-box"><a href="' + url(n, 'medium') + '"><img alt="thumbnail" src="' + url(n, 'inline') + '"></a></div>' +
		'<div class="figure-inline-download">Download: <a href="' + url(n, 'large') + '">PNG</a><a href="' + url(n, 'original') + '">TIFF</a></div>' +
		'<div class="figcaption"><span>Fig ' + n + '.</span> ' + caption + '</div>' +
		'<p class="caption_object"><a href="' + credit + '">' + credit + '</a></p></div>';
}

const cite = n => '<a class="ref-tip" href="#paper.ref00' + n + '">' + n + '</a>';
const entry = n => '<li id="ref' + n + '"><span class="order">' + n + '.</span><a class="link-target" id="paper.ref00' +
	n + '"></a>Survey record ' + n + '.</li>';
const section = (heading, content) => '<div class="toc-section"><h2>' + heading + '</h2>' + content + '</div>';
const prose = region => '<p>' + Array.from({ length: 48 }, (_, i) =>
	'The ' + region + ' survey measured the area and recorded the same boundary at location ' + i + '.').join(' ') + '</p>';
const html = '<!doctype html><html><head><title>' + title + '</title>' +
	'<meta name="citation_doi" content="' + doi + '"><meta name="citation_publication_date" content="2024/05/02">' +
	'<meta name="citation_title" content="' + title + '"><meta name="citation_author" content="A. Surveyor">' +
	'<meta name="citation_journal_title" content="Test Journal"><meta name="description" content="Mapped survey areas.">' +
	'</head><body><main><article><h1>' + title + '</h1>' +
	'<div id="figure-carousel-section"><div class="carousel-item" data-doi="' + id(1) + '"><img src="' + url(1, 'inline') + '"></div></div>' +
	section('Methods', '<p>Both surveys [' + cite(1) + ', ' + cite(2) + '] covered 42 km<sup>2</sup>.</p>' +
		prose('northern') + figure(1, 'Northern survey boundaries.')) +
	section('Results', '<p>The southern area reached 83 km<sup>2</sup> [' + cite(2) + '].</p>' +
		prose('southern') + figure(2, 'Southern area estimates.')) +
	'<h2>References</h2><ol class="references">' + entry(1) + entry(2) + '</ol></article></main></body></html>';

// Distinct image bytes expose substitutions even when the image count stays the same.
const png = size => readFileSync(new URL('../../src/icons/icon' + size + '.png', import.meta.url));
const tiff = Buffer.from('SUkqAAgAAAAJAAABAwABAAAAAQAAAAEBAwABAAAAAQAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAAegAAABUBAwABAAAAAQAAABYBBAABAAAAAQAAABcBBAABAAAAAQAAAAAAAAAA', 'base64');

export function plosFixture(quality) {
	const responses = new Map();
	const expected = new Map();
	for (const n of [1, 2]) {
		const fallback = quality === 'hd' && n === 2;
		const size = quality === 'standard' ? 'inline' : fallback ? 'medium' : 'large';
		if (fallback) responses.set(url(n, 'large'), { status: 403 });
		const large = n === 1 ? png(128) : readFileSync(new URL('../../assets/chrome/icon128-chrome-store.png', import.meta.url));
		const bytes = size === 'large' ? large : png(size === 'medium' || n === 1 ? 48 : 16);
		responses.set(url(n, size), { bytes, type: 'image/png' });
		expected.set('Fig-' + n + '.png', bytes);
		if (quality === 'hd-original') {
			const original = Buffer.from(tiff);
			original[original.length - 1] = n;
			responses.set(url(n, 'original'), { bytes: original, type: 'image/tiff' });
			expected.set('Fig-' + n + '.tif', original);
		}
	}
	return { source, html, title, doi, quality, responses, expected };
}
