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
		const latex = MathMLToLaTeX.convert(math.outerHTML);
		const aliases = [...latex.matchAll(/\\hdots(?![a-zA-Z])/g)];
		if (aliases.length !== dots.length) return;
		if (dots.length) count('mathMLEllipses');
		if (nested) count('mathMLTables');
		return target => target.setAttribute('data-latex', latex.replace(/\\hdots(?![a-zA-Z])/g, '\\cdots'));
	});

	let host;
	try { host = new URL(url).hostname; } catch { /* Math can also be normalized without a URL. */ }
	const frontiers = /(^|\.)frontiersin\.org$/.test(host);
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
		apply('publisherFigures', '.ArticleFigure button.ArticleFigure__figureButton', button => {
			if (button.querySelector('figure')) return target => target.replaceWith(...target.childNodes);
		});
	}
	return { document, normalizations, mathMLCount };
}
