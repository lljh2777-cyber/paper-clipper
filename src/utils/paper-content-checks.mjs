import { Marked } from 'marked';
import { bodyOnly, indexMarkdown } from './markdown-images.mjs';
import { compareFormulas } from './paper-math.mjs';

const marked = new Marked({ gfm: true });
const all = (root, selector) => Array.from(root.querySelectorAll(selector));
const hidden = 'nav, aside, footer, pre, code, script, template, style, [hidden], [aria-hidden="true"], .reveal-modal, .c-article-recommendations';
const bibliography = '.ref-list, .references, .References__item, .c-article-references, .biblioentry';
const legends = 'figure, .figure, .fig, figcaption, .caption, .figcaption, .ArticleFigure';
const plain = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const visible = value => value.replace(/\[([^\]\n]+)\]\((?:<[^>\n]*>|[^\n)]*)\)/g, '$1')
	.replace(/<\/?[a-z][^>\n]*>/gi, '').replace(/&(?:nbsp|amp|gt|lt);/gi, '');
const prose = value => plain(visible(value.replace(/\[\^\d+\]/g, '').replace(/(?<!\\)\$[^$\n]+\$/g, '')));

function sourceText(node) {
	const copy = node.cloneNode(true);
	for (const element of all(copy, hidden + ', math, mjx-container, .ref-tip, a[href*="#ref-"], a[href^="#R"]')) {
		if (element.localName === 'a' && !/^\[?\d{1,3}\]?$/.test(element.textContent.trim())) continue;
		element.remove();
	}
	return copy.textContent;
}

function articleRoot(document) {
	return document.querySelector('#artText, #article-context, .ArticleContent, .c-article-body, .main-article-body, .article-body.js-content-body')
		?? document.querySelector('article, .article, .article-body, [role="doc-chapter"]') ?? document.querySelector('main') ?? document.body;
}

// Positions refer to source order. Keep diagnostics bounded and omit article
// text, URLs and publisher-controlled IDs from portable reports.
function record(report, name, items, actual = items.length) {
	if (!items.length) return;
	const positions = [];
	let matched = 0;
	items.forEach((ok, index) => {
		if (ok) matched++;
		else if (positions.length < 6) positions.push(index + 1);
	});
	report[name] = { state: matched === items.length && actual === items.length ? 'pass' : 'attention',
		expected: items.length, matched, actual, ...(positions.length && { positions }) };
}

function sequence(expected, output) {
	let cursor = 0;
	return expected.map(value => {
		const index = output.indexOf(value, cursor);
		if (index < 0) return false;
		cursor = index + (typeof output === 'string' ? value.length : 1);
		return true;
	});
}

function occurrences(expected, output) {
	const counts = new Map();
	for (const key of output) counts.set(key, (counts.get(key) ?? 0) + 1);
	return expected.map(key => {
		if (!counts.get(key)) return false;
		counts.set(key, counts.get(key) - 1);
		return true;
	});
}

function retained(expected, text) {
	const offsets = new Map();
	return expected.map(value => {
		const index = text.indexOf(value, offsets.get(value) ?? 0);
		if (index < 0) return false;
		offsets.set(value, index + value.length);
		return true;
	});
}

function tableCell(text, row = '1', col = '1') {
	return [row ?? '1', col ?? '1', visible(text).normalize('NFKC').replace(/\[\^\d+\]|\s+/g, '')];
}

function cellText(cell) {
	if (!cell.querySelector('.dropBlock__holder, a[href^="#fn:"], [hidden], [aria-hidden="true"]')) return cell.textContent;
	const copy = cell.cloneNode(true);
	all(copy, '.dropBlock__holder, a[href^="#fn:"], [hidden], [aria-hidden="true"]').forEach(node => node.remove());
	return copy.textContent;
}

function htmlTable(table) {
	return all(table, 'tr').filter(row => row.closest('table') === table).map(row =>
		Array.from(row.children).filter(cell => cell.matches('td, th')).map(cell =>
			tableCell(cellText(cell), cell.getAttribute('rowspan'), cell.getAttribute('colspan'))));
}

function outputView(document, markdown) {
	const body = bodyOnly(markdown).replace(/\r\n?/g, '\n');
	const { nodes, images } = indexMarkdown(body);
	const tables = [], headings = [], tableCitations = [];
	let cursor = 0, text = '';
	// Scan real Markdown nodes so a fenced example or an image's alt text
	// cannot stand in for missing prose, citations or figure legends.
	for (const node of nodes) {
		const { start, end } = node.position;
		if (start.offset < cursor) continue;
		if (node.type === 'heading') headings.push(plain(visible(body.slice(start.offset, end.offset))));
		if (!['code', 'inlineCode', 'image', 'imageReference'].includes(node.type) &&
			!(node.type === 'html' && /^(?:<!--|<(?:table|script|style|pre|template)\b)/i.test(node.value))) continue;
		text += body.slice(cursor, start.offset) + '\n';
		cursor = end.offset;
	}
	text += body.slice(cursor);
	const definitions = new Map();
	text = text.replace(/^\[\^([^\]\n]+)\]:[ \t]*([^\n]*(?:\n(?: {4}|\t)[^\n]*)*)/gm, (_, number, content) => {
		if (!definitions.has(number)) definitions.set(number, []);
		definitions.get(number).push(plain(visible(content)));
		return '';
	});
	if (/<table\b|\|/i.test(body)) {
		marked.walkTokens(marked.lexer(body), token => {
			if (token.type === 'table') {
				tables.push([token.header, ...token.rows].map(row => row.map(cell => tableCell(cell.text))));
			} else if (token.type === 'html' && /^<table\b/i.test(token.text)) {
				const template = document.createElement('template');
				template.innerHTML = token.text;
				for (const table of all(template.content, 'table')) {
					if (table.closest(hidden)) continue;
					tableCitations.push(...all(table, 'a[href^="#R"]').map(link => link.getAttribute('href').slice(1)));
					tables.push(htmlTable(table));
				}
			}
		});
	}
	const references = text.search(/^#{1,6}\s+(?:references|bibliography)\s*$/im);
	const content = references < 0 ? text : text.slice(0, references);
	return { text, content, headings, tables, tableCitations, images, definitions, words: prose(content), full: plain(visible(text)) };
}

function checkProse(root, view, report) {
	// Bare page fragments may be only a byline or a landing-page excerpt.
	if (root.localName === 'body' && root.querySelectorAll('h2').length < 2) return;
	const exclude = [hidden, legends, bibliography, 'button, form, table, .table-wrap, .supplementary-material, .articleinfo, .downloads, .fn, .author-notes, .associated-data, .Summary'].join(', ');
	const blocks = all(root, 'p, h2, .c-article-references');
	const references = blocks.findIndex(node => node.matches('.c-article-references') ||
		node.matches('h2') && !node.closest(hidden) && /^(?:references|bibliography)$/i.test(node.textContent.trim()));
	const paragraphs = (references < 0 ? blocks : blocks.slice(0, references)).filter(node =>
		node.matches('p') && !node.closest(exclude) && !node.matches('.ref, .siDoi, .footnote-compatibility, .c-article-author-affiliation') &&
		!(node.previousElementSibling?.matches('img.CrossmarkUpdates__img') && node.textContent.trim() === 'Check for updates') &&
		!node.closest('.c-article-supplementary__item, .c-bibliographic-information, .c-article-author-list, .c-article-authors, .c-article-related-content'));
	const expected = paragraphs.map(node => plain(sourceText(node))).filter(text => text.length >= 12);
	record(report, 'paragraphs', sequence(expected, view.words));
	// Labels and indices repeated in legends must consume their own matches,
	// otherwise an intact caption could hide a missing occurrence in prose.
	const captions = all(root, 'figcaption, .caption, .figcaption, .c-article-section__figure-description, .figure > p:not([class])')
		.filter(node => !node.closest(hidden + ', .associated-data'));
	const blocksWithLabels = [...paragraphs, ...captions];
	// Some publishers render unlinked author-year citations. Only compare
	// explicit surname + et al. + year labels, never infer a target from a year.
	if (root.querySelector('p.ref[id]')) {
		const labels = blocksWithLabels.flatMap(node => Array.from(node.textContent.matchAll(
			/[\p{L}’'-]+\s+et al\.,?\s*(?:\(\s*)?(?:19|20)\d\d[a-z]?/gu), match => plain(match[0])));
		record(report, 'citations', retained(labels, view.words));
	}
	const headings = all(root, 'h2, h3, .h1-special, .sec > .header-element').filter(node => !node.closest(exclude))
		.map(node => plain(node.textContent)).filter(value => /^(?:\d+)?(?:abstract|introduction|background|materials?(?:andmethods)?|methods?(?:andmaterials)?|results(?:anddiscussion)?|discussion|conclusions?|summary|摘要|引言|方法|结果|讨论|结论)$/.test(value));
	record(report, 'sections', sequence(headings, view.headings));
	const scripts = Array.from(new Set(blocksWithLabels.flatMap(p => all(p, 'sup, sub'))))
		.filter(node => !node.closest('a, math, mjx-container, [hidden]') && !node.querySelector('a'))
		.map(node => node.localName + ':' + node.textContent.trim())
		.filter(item => /[\p{L}\p{N}]/u.test(item.slice(4)) && !/\d\s*[KMGT]?B,\s*\w+\)/i.test(item));
	const saved = Array.from(view.content.matchAll(/<(sup|sub)>([^\n]*?)<\/\1>/gi), m => m[1].toLowerCase() + ':' + visible(m[2]).replace(/[*_]/g, '').trim());
	record(report, 'scripts', occurrences(scripts, saved));
}

function checkFigures(root, view, report) {
	const figures = all(root, 'figure, .fig, .figure').filter(node => node.querySelector('img') &&
		!node.closest(hidden + ', .carousel-item, .c-article-supplementary__item') && !node.parentElement?.closest('figure, .fig, .figure'));
	const captions = figures.flatMap(node => all(node, 'figcaption, .caption, .figcaption, .obj_head, .c-article-section__figure-description'))
		.map(node => plain(sourceText(node))).filter(Boolean);
	record(report, 'captions', retained(captions, view.words));
	const assets = new Set();
	const numbered = figures.map(node => {
		const image = node.querySelector('img');
		const src = image.getAttribute('data-viewer-src') || image.getAttribute('data-src') ||
			image.getAttribute('data-srcset') || image.getAttribute('srcset') || image.getAttribute('src');
		assets.add(src && !/^(?:data|about):/i.test(src) ? src : image);
		const label = image.getAttribute('alt') ?? '';
		const title = (node.querySelector('.caption-number') ?? node.querySelector('figcaption, .caption, .figcaption, .obj_head, .fig-label'))?.textContent ?? '';
		return (label.match(/^fig(?:ure)?\.?\s*(\d+)\b/i) ?? title.trim().match(/^fig(?:ure)?\.?\s*(\d+)\b/i))?.[1];
	});
	const images = view.images.filter(image => !/^table\s*\d+/i.test(image.alt));
	const output = images.map(image => (image.alt.match(/^fig(?:ure)?\.?\s*(\d+)\b/i) ??
		image.url.match(/\/Fig-(\d+)\./i))?.[1]);
	const distinct = new Set(images.map(image => image.url));
	// A shared source file still needs a link at each figure position. Repeated
	// output links cannot compensate for distinct assets missing from the page.
	const shared = figures.length - assets.size;
	const count = Math.min(images.length, distinct.size + shared, figures.length);
	const matches = occurrences(numbered.filter(Boolean), output.filter(Boolean));
	const labeled = output.some(Boolean);
	let index = 0;
	record(report, 'figures', numbered.map((key, i) => key && labeled ? matches[index++] : i < count), count);
}

function checkBibliography(root, view, report) {
	const entries = all(root, '.ref-list li, .c-article-references__text, .References__item, .ref-content .mixed-citation, p.ref[id], [role="doc-biblioentry"]')
		.filter(node => !node.closest(hidden));
	if (!entries.length) return;
	const links = all(root, 'a[href*="#"]').filter(node => !node.closest(hidden + ', ' + bibliography));
	const footnotes = new Map();
	const referenced = new Set(links.map(link => link.getAttribute('href').split('#').pop()));
	const identifiers = new Set(), used = new Set();
	const inline = [];
	const expected = entries.map((entry, index) => {
		const id = entry.id || entry.querySelector('a[name]')?.getAttribute('name') || '';
		identifiers.add(id);
		const detail = entry.querySelector('cite, .citation, .References__content > p, .mixed-citation') ?? entry;
		const copy = detail.cloneNode(true);
		all(copy, '.citation-links, .reflinks, .label, .pubmed, .google-scholar').forEach(n => n.remove());
		const expected = plain(copy.textContent);
		if (!expected) return false;
		const numbered = /^ref-CR\d+$|^ref-\d+$/.test(id) || /^R\d+$/.test(id) && entry.querySelector('.label');
		if (numbered && referenced.has(id)) {
			const label = plain(entry.querySelector('.label')?.textContent ?? '');
			for (const [number, values] of view.definitions) {
				if (used.has(number) || !/^\d+$/.test(number) || values.length !== 1) continue;
				if (!values[0].startsWith(label + expected)) continue;
				footnotes.set(id, number);
				used.add(number);
				return true;
			}
			return false;
		}
		inline.push({ index, expected });
		return false;
	});
	retained(inline.map(entry => entry.expected), view.full).forEach((ok, i) => { expected[inline[i].index] = ok; });
	record(report, 'references', expected);
	const linked = links.map(link => link.getAttribute('href').split('#').pop()).filter(id => identifiers.has(id) && id);
	if (footnotes.size || linked.some(id => /^ref-/.test(id))) {
		const cited = Array.from(view.content.matchAll(/(?<!\\)\[\^(\d+)\](?!:)/g), m => m[1]);
		const targets = linked.map(id => footnotes.get(id));
		record(report, 'citations', occurrences(targets, cited), cited.length);
	} else if (linked.length) {
		const cited = [...Array.from(view.content.matchAll(/\]\(<?#([-\w.]+)>?\)/g), m => m[1]), ...view.tableCitations];
		const targets = cited.filter(id => identifiers.has(id));
		record(report, 'citations', occurrences(linked, targets), targets.length);
	} else {
		const labels = all(root, '.xref-bibr, .ArticleReference__scrollTarget').flatMap(node => {
			if (node.matches('.xref-bibr')) return [plain(node.textContent)];
			let next = node.nextSibling;
			while (next?.nodeType === 8) next = next.nextSibling;
			const label = next?.textContent?.match(/^([^;()\n]*?\b(?:19|20)\d{2}[a-z]?)/)?.[1];
			return label ? [plain(label)] : [];
		}).filter(Boolean);
		record(report, 'citations', retained(labels, view.words));
	}
}

export function compareArticle(document, markdown) {
	const root = articleRoot(document);
	if (!root) return {};
	const report = {};
	const view = outputView(document, markdown);
	checkProse(root, view, report);
	checkFigures(root, view, report);
	checkBibliography(root, view, report);
	const tables = all(root, 'table').filter(table => !table.closest(hidden + ', .disp-formula, .display-formula, [role="presentation"]') &&
		!table.querySelector('table') && table.querySelector('tr > td, tr > th'));
	const source = tables.map(table => JSON.stringify(htmlTable(table)));
	record(report, 'tables', sequence(source, view.tables.map(rows => JSON.stringify(rows))), view.tables.length);
	const formulas = compareFormulas(root, markdown);
	if (formulas) record(report, 'formulas', sequence(formulas.source, formulas.output), formulas.output.length);
	return report;
}
