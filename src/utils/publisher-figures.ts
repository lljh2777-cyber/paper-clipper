import { normalizePublisherMarkup, springerNatureHost, springerReferenceOrdinals } from './publisher-rules.mjs';
import { plosBibliography, plosCitationNumber } from './plos-citations.mjs';
import { prepareMath } from './paper-math.mjs';
import { cellCitation } from './cell-citations.mjs';
import { citationPublicationDay } from './publication-date';
import { preprintArticleSelector, prepareHighWirePreprint } from './biorxiv';
import { isHighWirePreprintHost, plosFigureId } from './image-sources.mjs';

const descriptionSelector = 'figure .c-article-section__figure-description';
const citationSelector = '.reference-citations a.reference-citations__ctrl[data-xml-rid]';
const cellLegendSelector = 'figure.graphic figcaption .figure__caption__text__content';
const bibliographySelector = '.biblioentry .citations[id]';
const extendedImageSelector = '.c-article-supplementary__item h3 a[data-supp-info-image]';

function springerFullSizeLinks(document: Document): Element[] {
	return Array.from(document.querySelectorAll('figure .c-article-section__figure-link'))
		.filter(box => Boolean(box.querySelector('a[data-track-action="view figure"]')) && /^Full size image$/i.test(box.textContent?.trim() ?? ''));
}

function springerRecommendationSections(document: Document): Element[] {
	return Array.from(document.querySelectorAll('section.c-article-recommendations'))
		.filter(section => /Similar content being viewed by others/i.test(section.querySelector('h2, h3')?.textContent ?? ''));
}

function springerSupplementaryLinks(document: Document, url: string): Array<{ heading: Element; href: string; label: string }> {
	const results: Array<{ heading: Element; href: string; label: string }> = [];
	for (const link of Array.from(document.querySelectorAll('.c-article-supplementary__item h3 a[data-test="supp-info-link"][href]'))) {
		if ((link.getAttribute('data-supp-info-image') ?? '').trim()) continue;
		const heading = link.closest('h3');
		if (!heading || heading.textContent?.trim() !== link.textContent?.trim()) continue;
		try {
			const target = new URL(link.getAttribute('href')!, url);
			if (!/^https?:$/.test(target.protocol) || target.username || target.password) continue;
			const clone = link.cloneNode(true) as Element;
			clone.querySelectorAll('svg').forEach(node => node.remove());
			const label = (clone.textContent ?? '').replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
			if (!label) continue;
			results.push({ heading, href: target.href, label });
		} catch { /* Ignore invalid supplementary URLs. */ }
	}
	return results;
}

function springerPunctuationEmphasis(document: Document): Element[] {
	return Array.from(document.querySelectorAll('.c-article-body i, .c-article-body em, .c-article-body b, .c-article-body strong'))
		.filter(el => {
			if (el.children.length || el.closest('pre, code, math, .mathjax-tex, mjx-container')) return false;
			const value = el.textContent ?? '';
			return Boolean(value) && /^[.,;:()[\]{}\s]+$/.test(value);
		});
}

function springerAuthorYearCitations(document: Document): Element[] {
	return Array.from(document.querySelectorAll('a[data-test="citation-ref"][href*="#ref-CR"]')).filter(link => {
		if (link.querySelector('sup')) return false;
		const match = link.getAttribute('href')?.match(/#ref-CR(\d+)$/);
		const label = link.textContent?.trim() ?? '';
		return Boolean(match && label !== match[1] && /^\d{4}[a-z]?$/.test(label));
	});
}

function springerTableLinks(document: Document, url: string): Array<{ box: Element; figure: Element; href: string; text: string }> {
	const results: Array<{ box: Element; figure: Element; href: string; text: string }> = [];
	for (const box of Array.from(document.querySelectorAll('.c-article-table'))) {
		const figure = box.querySelector('figure');
		const hideWrapper = box.querySelector('.u-hide-print');
		const link = hideWrapper?.querySelector('a[data-test="table-link"][href]');
		const label = link?.textContent?.trim() ?? '';
		if (!figure || !hideWrapper || !link || !label) continue;
		try {
			const target = new URL(link.getAttribute('href')!, url);
			if (!/^https?:$/.test(target.protocol) || target.username || target.password) continue;
			results.push({ box: hideWrapper, figure, href: target.href, text: label });
		} catch { /* Ignore invalid table URLs. */ }
	}
	return results;
}

// Work on the extraction copy only. The original page still carries the
// publisher's large PNG and original TIFF links for the download stage.
function preparePlosFigures(document: Document, url: string): void {
	const bodyIds = new Set<string>();
	const idFor = (href: string | null, sizes: string[]) => {
		if (!href) return;
		try {
			const target = new URL(href, url);
			if (!target.username && !target.password && sizes.includes(target.searchParams.get('size') ?? '')) {
				return plosFigureId(target, url);
			}
		} catch { /* Leave unknown links intact. */ }
	};

	for (const figure of Array.from(document.querySelectorAll('.figure[data-doi]'))) {
		if (figure.closest('pre, code, #figure-carousel-section')) continue;
		const images = figure.querySelectorAll(':scope > .img-box img[src]');
		if (images.length !== 1) continue;
		const img = images[0];
		const id = idFor(img.getAttribute('src'), ['inline', 'medium', 'large']);
		if (!id || id !== figure.getAttribute('data-doi')) continue;
		bodyIds.add(id);

		const link = img.closest('a[href]');
		if (link && link.firstElementChild === img && link.children.length === 1 && !link.textContent?.trim() &&
			idFor(link.getAttribute('href'), ['medium', 'large']) === id) link.replaceWith(img);
		for (const controls of Array.from(figure.querySelectorAll(':scope > .figure-inline-download'))) {
			const links = Array.from(controls.querySelectorAll('a[href]'));
			if (!links.length || !links.every(a => idFor(a.getAttribute('href'), ['large', 'original']) === id)) continue;
			const rest = controls.cloneNode(true) as Element;
			rest.querySelectorAll('a[href]').forEach(a => a.remove());
			if (/^(?:download\s*:?)?$/i.test(rest.textContent?.trim() ?? '') && !rest.querySelector('img, math, table')) controls.remove();
		}

		const number = Number(id.split('.g').pop());
		if (!Number.isSafeInteger(number) || number < 1) continue;
		if (/^(?:thumbnail|image)?$/i.test(img.getAttribute('alt')?.trim() ?? '')) img.setAttribute('alt', 'Fig ' + number);
		img.classList.remove('thumbnail');
		const caption = figure.querySelector(':scope > .figcaption');
		const label = caption?.querySelector(':scope > span:first-child');
		const text = label?.textContent?.trim() ?? '';
		const n = /^Fig(?:ure)?\.?\s*(\d+)\.?$/i.exec(text);
		if (!caption || !label || label.children.length || !n || Number(n[1]) !== number) continue;
		const bold = document.createElement('strong');
		const credit = figure.querySelector(':scope > p.caption_object');
		const doi = credit?.querySelector('a[href]');
		const target = doi?.getAttribute('href')?.trim();
		if (credit && doi && target && /^https?:\/\/doi\.org\//i.test(target) &&
			target.replace(/^https?:\/\/doi\.org\//i, '') === id && credit.children.length === 1 &&
			credit.textContent?.trim() === target && !doi.children.length) {
			doi.textContent = text;
			bold.append(doi);
			credit.remove();
		} else bold.textContent = text;

		// A bare number may be followed by an empty anchor and a separate legend.
		// Keep rich caption nodes (panel labels, citations, math and superscripts).
		const bare = caption.textContent?.trim() === text;
		label.replaceWith(bold, document.createTextNode(' '));
		if (bare) {
			let next = caption.nextElementSibling;
			if (next?.matches('p.caption_target') && !next.textContent?.trim()) next = next.nextElementSibling;
			if (next?.matches('p:not([class])') && next.textContent?.trim()) {
				caption.append(...Array.from(next.childNodes));
				next.remove();
			}
		}
		caption.setAttribute('data-defuddle', 'true');
	}

	// The reader's cover check ignores URL queries. PLOS serves every
	// figure at one path, so even an og:image for Fig 7 can suppress Fig 1.
	if (bodyIds.size) {
		for (const meta of Array.from(document.querySelectorAll('head meta[property="og:image"], head meta[property="twitter:image"], head meta[name="twitter:image"]'))) {
			if (idFor(meta.getAttribute('content'), ['inline', 'medium', 'large', 'original'])) meta.remove();
		}
	}

	// Strip duplicate navigation thumbnails only when the corresponding
	// figure survives in the body. Never deduplicate scientific prose by URL.
	for (const gallery of Array.from(document.querySelectorAll('#figure-carousel-section'))) {
		const seen = new Set(bodyIds);
		let removed = 0;
		for (const slide of Array.from(gallery.querySelectorAll('.carousel-item[data-doi]'))) {
			const images = slide.querySelectorAll('img[src]');
			if (images.length !== 1 || slide.textContent?.trim()) continue;
			const id = idFor(images[0].getAttribute('src'), ['inline']);
			if (!id || id !== slide.getAttribute('data-doi')) continue;
			if (seen.has(id)) { slide.remove(); removed++; }
			else seen.add(id);
		}
		if (removed && !gallery.querySelector('img, table, math, a[href]') &&
			/^(?:figures)?$/i.test(gallery.textContent?.trim() ?? '')) gallery.remove();
	}
}

function preparePlosReferences(document: Document, url: string): void {
	const targets = new Map<string, { id: string; number: string }>();
	for (const { entry, order, href, number } of plosBibliography(document)) {
		if (!entry.id || !order || !number || !href) continue;
		targets.set(href, { id: entry.id, number });
		order.remove();
		// PLOS mixes bare citation text with a list of lookup controls. Defuddle
		// copies only element children when rebuilding a footnote containing blocks.
		// Keep the citation inline, including its emphasis and real lookup links.
		for (const tools of Array.from(entry.querySelectorAll(':scope > ul.reflinks, :scope > ul.find-nolinks'))) {
			const links = Array.from(tools.querySelectorAll('a[href]')).filter(link => {
				const href = link.getAttribute('href')!.trim();
				if (!href || href.startsWith('#')) return false;
				try { return /^https?:$/.test(new URL(href, url).protocol); }
				catch { return false; }
			});
			tools.replaceWith(...links.flatMap(link => [document.createTextNode(' '), link]));
		}
		for (const paragraph of Array.from(entry.querySelectorAll(':scope > p'))) {
			paragraph.replaceWith(...Array.from(paragraph.childNodes), document.createTextNode(' '));
		}
	}
	for (const link of Array.from(document.querySelectorAll('a.ref-tip[href]'))) {
		const target = targets.get(link.getAttribute('href')!);
		if (!target || plosCitationNumber(link, targets) !== target.number) continue;
		link.setAttribute('href', '#' + target.id);
		link.classList.remove('ref-tip');
	}
}

// When numbered links become footnotes, the extractor discards unlinked
// siblings or gives them the literal identifier "undefined". Keep their
// printed labels in the bibliography without inventing citation targets.
function preserveUnlinkedReferences(document: Document): void {
	const cited = new Set(Array.from(document.querySelectorAll('a[href^="#"]'), link => link.getAttribute('href')!.slice(1)));
	for (const list of Array.from(document.querySelectorAll('article .ref-list ul, #article-context .ref-list ul, #article-context .ref-list ol'))) {
		const entries = Array.from(list.children).map(entry => ({
			entry, id: entry.id || entry.querySelector('a[name^="ref-"]')?.getAttribute('name') || '',
		}));
		if (!entries.some(({ id }) => cited.has(id)) || !entries.every(({ entry, id }) =>
			/^(R|ref-)\d+$/.test(id) && entry.querySelector(':scope > .label') && entry.querySelector('cite, .citation'))) continue;
		const footer = list.closest('#article-context .generated-article-footer');
		const remaining = document.createDocumentFragment();
		const heading = list.closest('.back-section')?.querySelector('h2');
		for (const { entry, id } of entries) {
			if (cited.has(id)) continue;
			if (footer && heading && !remaining.firstChild) remaining.append(heading);
			const paragraph = document.createElement('p');
			paragraph.setAttribute('data-defuddle', 'true');
			entry.querySelectorAll('a[name]:empty').forEach(anchor => anchor.remove());
			paragraph.append(...Array.from(entry.childNodes));
			remaining.append(paragraph);
			entry.remove();
		}
		(footer ?? list).before(remaining);
	}
}

function preparePmc(document: Document): void {
	preserveUnlinkedReferences(document);
	// Some captures put all sections directly under article. Group the
	// scientific body so a short final bibliography survives footer cleanup.
	for (const article of Array.from(document.querySelectorAll('article'))) {
		const headings = Array.from(article.children).filter(node => node.matches('h2'));
		if (headings.length < 2 || !headings.some(node => /^references$/i.test(node.textContent?.trim() ?? ''))) continue;
		const body = document.createElement('div');
		body.className = 'main-article-body';
		headings[0].before(body);
		while (body.nextSibling) body.append(body.nextSibling);
	}
	// HTML parsers in browsers insert an implicit colgroup. Linkedom keeps
	// bare columns, which otherwise changes the HTML of merged-cell tables.
	for (const column of Array.from(document.querySelectorAll('article table > col'))) {
		if (column.parentElement?.tagName !== 'TABLE') continue;
		const group = document.createElement('colgroup');
		column.before(group);
		group.append(column);
		while (group.nextElementSibling?.tagName === 'COL') {
			const next = group.nextElementSibling;
			while (group.nextSibling !== next) group.append(group.nextSibling!);
			group.append(next);
		}
	}
	// Only remove the header byline when every displayed name is already in
	// citation metadata. Do not remove affiliations, author notes or body prose.
	const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
	const authors = new Set(Array.from(document.querySelectorAll('meta[name="citation_author"]'))
		.map(meta => normalize(meta.getAttribute('content') ?? '')).filter(Boolean));
	for (const group of Array.from(document.querySelectorAll('article > section[aria-label="Article citation and metadata"] .front-matter .ameta > .cg'))) {
		const names = Array.from(group.querySelectorAll(':scope > a > .name, :scope > .name')).map(name => normalize(name.textContent ?? ''));
		const remainder = group.cloneNode(true) as Element;
		remainder.querySelectorAll('a:has(.name), .name, sup, [hidden]').forEach(node => node.remove());
		if (names.length && names.every(name => authors.has(name)) && /^[\s,;]*$/.test(remainder.textContent ?? '')) group.remove();
	}
	for (const figure of Array.from(document.querySelectorAll('article figure.fig'))) {
		const titles = Array.from(figure.children).filter(el => el.matches('h2.obj_head, h3.obj_head, h4.obj_head, h5.obj_head, h6.obj_head'));
		if (titles.length !== 1 || !figure.querySelector('img') || !titles[0].textContent?.trim()) continue;
		// PMC puts the title outside figcaption. Defuddle rebuilds the figure
		// from its image and caption, so preserve this title as an adjacent block.
		const title = document.createElement('p');
		title.setAttribute('data-defuddle', 'true');
		if (titles[0].id) title.id = titles[0].id;
		title.append(...Array.from(titles[0].childNodes));
		figure.before(title);
		titles[0].remove();
		for (const control of Array.from(figure.children).filter(el => el.matches('.p.text-right'))) {
			const link = control.firstElementChild;
			if (control.children.length === 1 && link?.matches('a') && control.textContent?.trim() === 'Open in a new tab' &&
				figure.id && link.getAttribute('href') === `figure/${figure.id}/`) control.remove();
		}
		// Keep panel paragraphs, sub/superscripts and links as rich content.
		const caption = Array.from(figure.children).find(el => el.matches('figcaption'));
		if (caption) {
			const content = document.createElement('div');
			content.setAttribute('data-defuddle', 'true');
			content.append(...Array.from(caption.childNodes));
			figure.after(content);
			caption.remove();
		}
	}
}

function prepareCellFigures(document: Document): void {
	for (const legend of Array.from(document.querySelectorAll(cellLegendSelector))) {
		const figure = legend.closest('figure');
		if (!figure?.querySelector('img') || !legend.textContent?.trim()) continue;
		// The caption is already in the source, inside a collapsed accordion.
		// Move only its scientific content out of the hidden UI on our copy.
		const content = document.createElement('div');
		// Use Defuddle's extractor-content marker only for this identified legend;
		// short scientific phrases containing "related" are not navigation.
		content.setAttribute('data-defuddle', 'true');
		content.append(...Array.from(legend.childNodes));
		figure.after(content);
		legend.closest('.accordion')?.remove();
		legend.remove();
	}
}

function prepareCellBibliography(document: Document): void {
	for (const entry of Array.from(document.querySelectorAll(bibliographySelector))) {
		if (!/^bib\d+$/.test(entry.id) || !entry.querySelector('.citation-content')) continue;
		const citation = entry.cloneNode(true) as Element;
		citation.querySelector('.citation-content > .label')?.remove();
		// Defuddle emits multiline footnotes without continuation indentation.
		// A bibliography entry can be one rich paragraph without losing its links.
		for (const block of Array.from(citation.querySelectorAll('div, p')).reverse()) {
			block.replaceWith(...Array.from(block.childNodes), document.createTextNode(' '));
		}
		const paragraph = document.createElement('p');
		paragraph.append(...Array.from(citation.childNodes));
		entry.replaceChildren(paragraph);
	}
}

function prepareNatureExtendedImages(document: Document, url: string): void {
	const article = new URL(url);
	for (const link of Array.from(document.querySelectorAll(extendedImageSelector))) {
		const item = link.closest('.c-article-supplementary__item')!;
		try {
			const target = new URL(link.getAttribute('href') ?? '', article);
			const image = new URL(link.getAttribute('data-supp-info-image')!, article);
			if (!/^Extended Data Fig\.\s*\d+\b/i.test(link.textContent?.trim() ?? '') ||
				target.origin !== article.origin || !target.pathname.startsWith(`${article.pathname.replace(/\/$/, '')}/figures/`) ||
				image.protocol !== 'https:' || image.hostname !== 'media.springernature.com' || image.port || image.username || image.password ||
				!/^\/(?:lw\d+|full)\/springer-static\/(?:image|esm)\/.+\/MediaObjects\/.+\.(?:png|jpe?g|webp)$/i.test(image.pathname)) continue;
			if (!item.querySelector('img')) {
				const figure = document.createElement('figure');
				const img = document.createElement('img');
				img.src = image.href;
				img.alt = link.textContent?.trim() ?? '';
				figure.appendChild(img);
				link.closest('h3')!.after(figure);
			}
			link.removeAttribute('data-supp-info-image');
		} catch { /* Leave unfamiliar links intact, without inventing image URLs. */ }
	}
}

function prepareCellCitations(document: Document): void {
	for (const wrapper of Array.from(document.querySelectorAll('.reference-citations'))) {
		const citation = cellCitation(wrapper);
		if (!citation) continue;
		const { control, holder, target, authorYear } = citation;

		// Cell stores a duplicate reference preview beside each inline marker.
		// Restore its bibliography link before Defuddle sees the hidden block content.
		const link = document.createElement('a');
		link.setAttribute('href', `#${target}`);
		if (control.id) link.id = control.id;
		if (authorYear) {
			// Retain the author's label, adding a numeric marker for Defuddle's
			// existing footnote conversion. Do not expand the hidden preview.
			const label = document.createElement('span');
			label.append(...Array.from(control.childNodes));
			control.before(label);
			const marker = document.createElement('sup');
			marker.textContent = target.slice(3);
			link.append(marker);
		} else link.append(...Array.from(control.childNodes));
		control.replaceWith(link);
		holder.remove();
		wrapper.replaceWith(...Array.from(wrapper.childNodes));
	}
}

export function prepareDocumentForExtraction(source: Document, url: string): Document {
	let document = source;
	function editable(): Document {
		if (document === source) document = source.cloneNode(true) as Document;
		return document;
	}
	if (document.querySelector('mjx-container, math:not([data-latex])')) {
		prepareMath(editable());
	}
	document = normalizePublisherMarkup(document, url, { inPlace: document !== source }).document;
	let hostname: string;
	try {
		hostname = new URL(url).hostname;
	} catch { return document; }
	// Defuddle reads Open Graph and schema.org dates, but skips Highwire
	// citation tags. Expose the publisher's calendar date on the parsing copy.
	if (!document.querySelector('head meta[property="article:published_time" i][content]:not([content=""])')) {
		const published = citationPublicationDay(document, hostname);
		if (published) {
			const copy = editable();
			const tag = copy.createElement('meta');
			tag.setAttribute('property', 'article:published_time');
			tag.setAttribute('content', published);
			copy.head.prepend(tag);
		}
	}
	if (isHighWirePreprintHost(hostname) && document.querySelectorAll(preprintArticleSelector).length === 1) {
		const prepared = editable();
		prepareHighWirePreprint(prepared, url);
		return prepared;
	}
	if (hostname === 'journals.plos.org' && document.querySelector('.figure[data-doi], ol.references > li[id] > a.link-target[id]')) {
		const prepared = editable();
		preparePlosFigures(prepared, url);
		preparePlosReferences(prepared, url);
		return prepared;
	}
	if (hostname === 'pmc.ncbi.nlm.nih.gov') {
		if (!document.querySelector('article .front-matter .ameta > .cg, article figure.fig .obj_head, article table > col, article .ref-list ul > li[id], article > h2')) return document;
		const prepared = editable();
		preparePmc(prepared);
		return prepared;
	}
	if (hostname === 'f1000research.com' && document.querySelector('#article-context .ref-list a[name^="ref-"]')) {
		// Footnotes inside headings are stripped. Keep cited legends as prose.
		for (const title of Array.from(editable().querySelectorAll('#article-context .fig .caption h3'))) {
			if (!title.querySelector('sup a[href^="#ref-"]')) continue;
			const paragraph = document.createElement('p');
			paragraph.append(...Array.from(title.childNodes));
			title.replaceWith(paragraph);
		}
		for (const block of Array.from(document.querySelectorAll('#article-context .generated-article-footer .back-section'))) {
			if (/^acknowledg(e)?ments$/i.test(block.querySelector('h2')?.textContent?.trim() ?? '')) {
				block.closest('.generated-article-footer')!.before(block);
			}
		}
		preserveUnlinkedReferences(document);
		return document;
	}
	if (hostname === 'academic.oup.com' && document.querySelector('.ref-content .mixed-citation .article-title')) {
		// A field per div splits references into tiny blocks, and the page-title
		// filter drops .article-title. Keep inline markup and DOI links together.
		for (const citation of Array.from(editable().querySelectorAll('.ref-content .mixed-citation'))) {
			const paragraph = document.createElement('p');
			paragraph.setAttribute('data-defuddle', 'true');
			citation.querySelectorAll('.citation-links').forEach(control => control.remove());
			for (const field of Array.from(citation.querySelectorAll('div, p'))) {
				field.replaceWith(...Array.from(field.childNodes));
			}
			paragraph.append(...Array.from(citation.childNodes));
			const wrapper = citation.closest('.js-splitview-ref-item');
			if (wrapper && wrapper.querySelectorAll('.mixed-citation').length === 1) wrapper.replaceWith(paragraph);
			else citation.replaceWith(paragraph);
		}
		return document;
	}
	if (/(^|\.)cell\.com$/.test(hostname)) {
		if (!document.querySelector([citationSelector, cellLegendSelector, `${bibliographySelector} .citation-content`].join(', '))) return document;
		const prepared = editable();
		prepareCellCitations(prepared);
		prepareCellFigures(prepared);
		prepareCellBibliography(prepared);
		return prepared;
	}
	if (!springerNatureHost.test(hostname)) return document;
	const hasSpringerChanges = Boolean(
		document.querySelector(`${descriptionSelector}, ${extendedImageSelector}, .c-article-header a[href^="#Aff"], a[data-track-action="equation anchor"][href*="#Equ"], ul.c-article-references`) ||
		springerAuthorYearCitations(document).length ||
		springerTableLinks(document, url).length ||
		springerFullSizeLinks(document).length ||
		springerRecommendationSections(document).length ||
		springerSupplementaryLinks(document, url).length ||
		springerPunctuationEmphasis(document).length
	);
	if (!hasSpringerChanges) return document;
	const prepared = editable();
	// On author-year SpringerLink/EMBO articles with UL references, header #Aff
	// links and equation anchors otherwise trigger Defuddle's generic footnote pass.
	for (const link of Array.from(prepared.querySelectorAll('.c-article-header a[href^="#Aff"], a[data-track-action="equation anchor"][href*="#Equ"]'))) {
		link.replaceWith(prepared.createTextNode(link.textContent ?? ''));
	}
	for (const emphasis of springerPunctuationEmphasis(prepared)) {
		emphasis.replaceWith(prepared.createTextNode(emphasis.textContent ?? ''));
	}
	// Convert unordered reference lists to <ol> with IDs on <li> so Defuddle preserves
	// numbered citations cleanly without turning equation/affiliation blocks into footnotes.
	for (const ul of Array.from(prepared.querySelectorAll('ul.c-article-references'))) {
		const ol = prepared.createElement('ol');
		for (const attr of Array.from(ul.attributes)) ol.setAttribute(attr.name, attr.value);
		for (const li of Array.from(ul.children)) {
			if (!li.id) {
				const p = Array.from(li.children).find(child => child.tagName === 'P' && /^ref-CR/.test(child.id));
				if (p) {
					li.id = p.id;
					p.removeAttribute('id');
				}
			}
			ol.append(li);
		}
		ul.replaceWith(ol);
	}
	const refOrdinals = springerReferenceOrdinals(prepared);
	for (const link of springerAuthorYearCitations(prepared)) {
		const match = link.getAttribute('href')?.match(/#(ref-CR(\d+))$/);
		const labelText = link.textContent?.trim() ?? '';
		if (!match || !labelText) continue;
		const label = prepared.createElement('span');
		label.textContent = labelText;
		link.before(label);
		const sup = prepared.createElement('sup');
		sup.textContent = refOrdinals.get(match[1]) ?? match[2];
		link.replaceChildren(sup);
	}
	for (const { box, figure, href, text: label } of springerTableLinks(prepared, url)) {
		const p = prepared.createElement('p');
		const anchor = prepared.createElement('a');
		anchor.setAttribute('href', href);
		anchor.textContent = label;
		p.append(anchor);
		figure.after(p);
		box.remove();
	}
	for (const linkBox of springerFullSizeLinks(prepared)) {
		linkBox.remove();
	}
	for (const section of springerRecommendationSections(prepared)) {
		section.remove();
	}
	for (const { heading, href, label } of springerSupplementaryLinks(prepared, url)) {
		const p = prepared.createElement('p');
		p.setAttribute('data-defuddle', 'true');
		const anchor = prepared.createElement('a');
		anchor.setAttribute('href', href);
		const download = label.match(/^(.+?)\s*\((download [^)]+)\)$/i);
		if (download) {
			const strong = prepared.createElement('strong');
			strong.textContent = download[1];
			anchor.textContent = download[2];
			p.append(strong, prepared.createTextNode(' ('), anchor, prepared.createTextNode(')'));
		} else {
			const strong = prepared.createElement('strong');
			anchor.textContent = label;
			strong.append(anchor);
			p.append(strong);
		}
		heading.replaceWith(p);
	}
	prepareNatureExtendedImages(prepared, url);
	for (const description of Array.from(prepared.querySelectorAll(descriptionSelector))) {
		const figure = description.closest('figure');
		if (!figure?.querySelector('img') || description.closest('figcaption') || !description.textContent?.trim()) continue;
		// A separator inside emphasis after a number produces invalid CommonMark
		// (7<i>, GENE</i> becomes 7*, GENE*). Keep the separator outside the
		// italic label on our copy, without changing text or the scientific value.
		for (const emphasis of Array.from(description.querySelectorAll('i, em'))) {
			const first = emphasis.firstChild;
			if (first?.nodeType !== 3) continue;
			const prefix = first.textContent?.match(/^[,;:]\s+/)?.[0];
			if (!prefix || !emphasis.textContent?.slice(prefix.length).trim()) continue;
			emphasis.before(prepared.createTextNode(prefix));
			first.textContent = first.textContent!.slice(prefix.length);
		}
		// Defuddle replaces grouped citation superscripts with adjacent footnotes,
		// dropping separators. Keep the original separators between single refs.
		for (const sup of Array.from(description.querySelectorAll('sup'))) {
			const links = Array.from(sup.children);
			if (links.length < 2 || !links.every(link => {
				if (link.tagName !== 'A' || !link.hasAttribute('href')) return false;
				try {
					const target = new URL(link.getAttribute('href')!, url), article = new URL(url);
					return target.origin === article.origin && target.pathname === article.pathname &&
					/^#ref-CR\d+$/.test(target.hash) && link.textContent?.trim() === target.hash.slice(7);
				} catch { return false; }
			}) || Array.from(sup.childNodes).some(node => node.nodeType !== 1 && (node.nodeType !== 3 || !/^[\s,]*$/.test(node.textContent ?? '')))) continue;
			sup.replaceWith(...Array.from(sup.childNodes).map(node => {
				if (node.nodeType !== 1) return node;
				const reference = prepared.createElement('sup');
				reference.appendChild(node);
				return reference;
			}));
		}
		// Defuddle keeps only the first figcaption when rebuilding a figure.
		// Move Nature's separate legend after the figure, retaining its rich content.
		description.classList.remove('c-article-section__figure-description');
		figure.after(description);
	}
	return prepared;
}
