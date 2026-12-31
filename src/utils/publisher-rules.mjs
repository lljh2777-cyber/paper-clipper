import { MathMLToLaTeX } from 'mathml-to-latex';
import { plosCitationNumber, plosReferenceTargets } from './plos-citations.mjs';

export const springerNatureHost = /(^|\.)nature\.com$|^link\.springer\.com$|(^|\.)biomedcentral\.com$/;

export function springerReferenceOrdinals(document) {
	const map = new Map();
	let index = 0;
	for (const li of document.querySelectorAll('.c-article-references > li')) {
		index++;
		const id = li.id || [...li.children].find(child => child.tagName === 'P' && /^ref-CR\d+$/.test(child.id))?.id;
		if (id) map.set(id, String(index));
	}
	return map;
}

// Read only explicitly marked, unrendered publisher TeX. The same delimiters
// must be recognized when checking the extracted caption against the page.
const delimiters = [
	['\\(', '\\)', 'inline'],
	['\\[', '\\]', 'block'],
	['$$', '$$', 'block'],
];
function mathJaxSource(element) {
	if (element.children.length || element.closest('pre, code, script, style, textarea, math')) return;
	const value = (element.textContent ?? '').trim();
	const delimiter = delimiters.find(([start, end]) => value.startsWith(start) && value.endsWith(end));
	if (!delimiter) return;
	const latex = value.slice(delimiter[0].length, -delimiter[1].length).trim();
	if (latex) return { latex, display: delimiter[2] };
}

export function springerCaptionForCheck(paragraph, refMap = new Map()) {
	const copy = paragraph.cloneNode(true);
	for (const element of copy.querySelectorAll('.mathjax-tex')) {
		const tex = mathJaxSource(element);
		if (!tex) continue;
		const marker = tex.display === 'inline' ? '$' : '$$';
		element.textContent = marker + tex.latex + marker;
	}
	for (const link of copy.querySelectorAll('a[data-test="citation-ref"][href*="#ref-CR"]')) {
		const match = link.getAttribute('href')?.match(/#(ref-CR(\d+))$/);
		const label = link.textContent?.trim() ?? '';
		if (match && label !== match[2] && /^\d{4}[a-z]?$/.test(label)) {
			link.before(copy.ownerDocument.createTextNode(label));
			link.textContent = refMap.get(match[1]) ?? match[2];
		}
	}
	return copy;
}

// Copernicus renders main section titles as mobile accordion controls and
// uses real h2 elements for the first level of subsections.
function copernicusSection(header) {
	const title = header.querySelector('.h1');
	title.querySelector('.triangleWrapper')?.remove();
	const heading = (node, level) => {
		const result = node.ownerDocument.createElement('h' + level);
		if (node.id) result.id = node.id;
		result.append(...node.childNodes);
		return result;
	};
	for (const sub of header.parentElement.querySelectorAll('h2, h3, h4, h5')) {
		sub.replaceWith(heading(sub, Number(sub.tagName[1]) + 1));
	}
	header.replaceWith(heading(title, 2));
}

function copernicusFigure(link) {
	const box = link.parentElement;
	const img = link.querySelector('img');
	const label = box.querySelector('.caption-number')?.textContent.trim().replace(/\s+/g, ' ');
	if (label && (!img.getAttribute('alt') || /^https?:\/\//.test(img.getAttribute('alt')))) img.setAttribute('alt', label);
	link.replaceWith(img);
	for (const controls of box.querySelectorAll(':scope > .downloads')) controls.remove();
}

// Run the same rules on browser DOM and linkedom. Lazily clone only on the
// first change: source checks and HD/original selection need the untouched page.
export function normalizePublisherMarkup(source, url, { inPlace = false, only } = {}) {
	let document = source;
	const normalizations = {};
	let mathMLCount = 0;
	const count = name => { normalizations[name] = (normalizations[name] ?? 0) + 1; };
	function apply(name, selector, transform) {
		if (only && only !== name) return;
		const nodes = Array.from(document.querySelectorAll(selector));
		let targets = nodes;
		for (const [index, node] of nodes.entries()) {
			const edit = transform(node);
			if (!edit) continue;
			if (document === source && !inPlace) {
				document = source.cloneNode(true);
				targets = Array.from(document.querySelectorAll(selector));
			}
			edit(targets[index]);
			if (name === 'mathML') mathMLCount++;
			else count(name);
		}
	}

	apply('mathJaxTex', '.mathjax-tex', element => {
		const tex = mathJaxSource(element);
		if (!tex) return;
		return target => {
			const math = document.createElement('math');
			math.setAttribute('xmlns', 'http://www.w3.org/1998/Math/MathML');
			math.setAttribute('display', tex.display);
			math.setAttribute('data-latex', tex.latex);
			math.textContent = tex.latex;
			target.replaceChildren(math);
		};
	});
	let host;
	try { host = new URL(url).hostname; } catch { /* Math can also be normalized without a URL. */ }
	const frontiers = /(^|\.)frontiersin\.org$/.test(host);
	apply('mathML', 'math', math => {
		if (math.closest('pre, code, script, style, textarea') || math.hasAttribute('data-latex') ||
			math.hasAttribute('alttext') || math.hasAttribute('data-math') ||
			math.querySelector('annotation, mlabeledtr') ||
			math.parentElement?.querySelector('script[type^="math/tex"]')) return;
		const dots = [...math.querySelectorAll('mo')].filter(node => node.textContent.trim() === '\u22ef');
		const nested = math.querySelector('mtable mtable');
		if ((!dots.length && !nested) || math.textContent.includes('\u2026')) return;
		// The existing converter emits unsupported \\hdots for U+22EF. Keep the
		// original MathML and supply equivalent TeX only when every alias is accounted for.
		// Pre-convert nested tables before HTML cleanup can flatten their structure.
		// Frontiers uses nonbreaking spaces in mtext. Browser HTML serializers
		// emit a named entity that the XML converter reads as literal TeX.
		const xml = math.outerHTML;
		const latex = MathMLToLaTeX.convert(frontiers ? xml.replaceAll('&nbsp;', '&#160;') : xml);
		const aliases = [...latex.matchAll(/\\hdots(?![a-zA-Z])/g)];
		if (aliases.length !== dots.length) return;
		if (dots.length) count('mathMLEllipses');
		if (nested) count('mathMLTables');
		return target => target.setAttribute('data-latex', latex.replace(/\\hdots(?![a-zA-Z])/g, '\\cdots'));
	});

	if (/^[a-z][a-z0-9-]*\.copernicus\.org$/.test(host)) {
		apply('publisherSections', '.article > .sec > .header-element', header => {
			if (header.querySelector('.h1')?.textContent.trim()) return copernicusSection;
		});
		apply('publisherFigures', '.article .fig > a.figure-link, .article .table-wrap > a.table-link', link => {
			if (!link.textContent.trim() && link.querySelectorAll('img').length === 1) return copernicusFigure;
		});
		apply('publisherNavigation', '.article > .header-block', header => {
			const copies = [...header.querySelectorAll('.citation-header')];
			if (copies.length > 1 && copies.every(node => node.textContent.trim() === copies[0].textContent.trim())) {
				return target => target.replaceWith(target.querySelector('.citation-header'));
			}
		});
		apply('publisherNavigation', '#page_colum_left_container .old-articleNavigation, #page_colum_left_container .articleNavigation',
			() => target => target.remove());
	}
	const plos = host === 'journals.plos.org';
	if (plos || frontiers) {
		const targets = plos ? plosReferenceTargets(document) : null;
		apply('publisherLinks', plos ? 'a.ref-tip[href]' : 'a.ArticleReference[href]', link => {
			const href = link.getAttribute('href');
			if (targets) {
				const number = plosCitationNumber(link, targets);
				if (!number || targets.get(href) === number) return;
			} else if (!href?.startsWith('#') || href.length === 1 || !link.textContent?.trim() || link.closest('pre, code')) return;
			return target => {
				target.setAttribute('href', new URL(href, url).href);
				target.classList.remove('ref-tip', 'ArticleReference');
			};
		});
	}
	if (frontiers) {
		// Keep the publication history together. Isolated short dates can
		// otherwise be mistaken for navigation during article extraction.
		apply('publisherNavigation', '.Summary > .Summary__dates', dates => {
			const rows = [...dates.children];
			if (!rows.length || !rows.every(row => row.children.length === 2 && row.firstElementChild.matches('p.h5') &&
				row.lastElementChild.matches('p') && !row.querySelector('p > *'))) return;
			const entries = rows.map(row => row.firstElementChild.textContent.trim() + ': ' + row.lastElementChild.textContent.trim());
			return target => {
				const paragraph = document.createElement('p');
				paragraph.textContent = entries.join(' · ');
				target.replaceWith(paragraph);
			};
		});
		// A browser capture may already have unwrapped the Crossmark button.
		apply('publisherFigures', 'img.CrossmarkUpdates__img', () => target => {
			const button = target.closest('button.CrossmarkUpdates');
			const label = target.nextElementSibling;
			if (!button && label?.tagName === 'P' && label.textContent.trim() === 'Check for updates') label.remove();
			(button ?? target).remove();
		});
		apply('publisherFigures', '.ArticleFigure button.ArticleFigure__figureButton', button => {
			if (button.querySelector('figure')) return target => target.replaceWith(...target.childNodes);
		});
	}
	if (host === 'link.springer.com') {
		// Prefer the declared PNG/JPEG over the same picture transcoded to WebP.
		apply('publisherFigures', 'figure picture source[type="image/webp"]', node => {
			const src = node.closest('picture')?.querySelector('img')?.getAttribute('src');
			if (src && /^(?:https:)?\/\/media\.springernature\.com\/[^?#]+\.(?:png|jpe?g)$/i.test(src) &&
				node.getAttribute('srcset') === src + '?as=webp') return target => target.replaceWith(...target.childNodes);
		});
	}
	if (host === 'link.springer.com' || host === 'f1000research.com') {
		const title = document.querySelector('head meta[name="citation_title"]')?.getAttribute('content')?.trim();
		if (title) {
			// Search previews can be truncated or include a journal suffix.
			apply('publisherTitle', 'head title, head meta[property="og:title"]', node => {
				const preview = (node.getAttribute('content') ?? node.textContent).trim();
				const prefix = preview.split(/\.{3}|…/)[0].trim();
				if (!preview.startsWith(title + ' - ') && !preview.startsWith(title + ' | ') &&
					!(prefix && prefix !== preview && title.startsWith(prefix))) return;
				return target => {
					if (target.tagName === 'TITLE') target.textContent = title;
					else target.setAttribute('content', title);
				};
			});
		}
	}
	return { document, normalizations, mathMLCount };
}
