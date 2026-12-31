function imageUrl(value, base) {
	try {
		const url = new URL(value, base);
		if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
		url.hash = '';
		return url;
	} catch { return null; }
}

// A saved-page hint crosses the extension's message boundary. Check the page,
// figure, size and download parameters both at capture and at download time.
export function plosFigureId(url, source) {
	const page = imageUrl(source);
	if (!page || page.origin !== 'https://journals.plos.org' || !/^\/plos[a-z]+\/article$/.test(page.pathname) ||
		page.searchParams.getAll('id').length !== 1 || url.origin !== page.origin ||
		url.pathname !== page.pathname + '/figure/image') return;
	const params = url.searchParams;
	const id = params.get('id') ?? '';
	const match = /^(10\.1371\/journal\.[a-z]+\.\d+)\.g\d+$/.exec(id);
	if (match && page.searchParams.get('id') === match[1] && params.getAll('id').length === 1 &&
		params.getAll('size').length === 1 && /^(inline|medium|large|original)$/.test(params.get('size')) &&
		(params.size === 2 || (params.size === 3 && params.get('download') === ''))) return id;
}

const declaredUrl = (value, source) => value ? imageUrl(value, source)?.href ?? '' : '';

function declaredImages(figure, source) {
	const values = [];
	for (const element of Array.from(figure.querySelectorAll('img, picture > source'))) {
		for (const attr of ['src', 'data-src']) values.push(declaredUrl(element.getAttribute(attr), source));
		for (const attr of ['srcset', 'data-srcset']) {
			// Split URL/descriptor pairs, retaining commas inside a URL. Reject
			// unfamiliar descriptors instead of inventing an image address.
			let remaining = element.getAttribute(attr) ?? '';
			while (remaining) {
				remaining = remaining.replace(/^[\s,]+/, '');
				const token = remaining.match(/^\S+/)?.[0];
				if (!token) break;
				remaining = remaining.slice(token.length);
				let descriptor = '';
				if (!token.endsWith(',')) {
					const comma = remaining.indexOf(',');
					descriptor = (comma < 0 ? remaining : remaining.slice(0, comma)).trim();
					remaining = comma < 0 ? '' : remaining.slice(comma + 1);
				}
				if (descriptor && !/^(?:\d+w|(?:\d+(?:\.\d+)?|\.\d+)x)\s*$/.test(descriptor)) continue;
				values.push(declaredUrl(token.replace(/,+$/, ''), source));
			}
		}
	}
	return new Set(values.filter(Boolean));
}

// Use explicit DOM associations and the images actually in the edited Markdown;
// never infer figure numbers from image order or guess CDN filenames.
export function figureLinksForImages(document, source, occurrences, preferredImages) {
	const page = declaredUrl(source, source);
	if (!page || !occurrences.length) return {};
	const images = new Set(occurrences.map(image => declaredUrl(image.url, source)).filter(Boolean));
	const idCounts = new Map();
	for (const element of Array.from(document.querySelectorAll('[id]'))) idCounts.set(element.id, (idCounts.get(element.id) ?? 0) + 1);
	const candidates = new Map();
	const add = (url, image) => {
		const values = candidates.get(url) ?? new Set();
		values.add(image); candidates.set(url, values);
	};
	const nature = /(^|\.)nature\.com$|^link\.springer\.com$|(^|\.)biomedcentral\.com$/.test(new URL(page).hostname);
	const selector = nature ? 'figure, .c-article-supplementary__item:has(h3 a[data-supp-info-image])' : 'figure';
	for (const figure of Array.from(document.querySelectorAll(selector))) {
		if (figure.querySelectorAll('img').length > 1) continue;
		const declared = declaredImages(figure, source);
		for (const original of [...declared]) {
			const preferred = preferredImages[original];
			if (typeof preferred === 'string') declared.add(preferred);
			else if (preferred?.large) declared.add(preferred.large);
		}
		const extended = nature ? figure.querySelector('h3 a[data-supp-info-image]') : null;
		if (extended) declared.add(declaredUrl(extended.getAttribute('data-supp-info-image'), source));
		const matches = [...declared].filter(url => images.has(url));
		if (matches.length !== 1) continue;
		for (const element of [figure, ...Array.from(figure.querySelectorAll('[id]'))]) {
			if (!element.id || idCounts.get(element.id) !== 1) continue;
			const url = new URL(page); url.hash = element.id;
			add(url.href, matches[0]);
		}
		// Extended figures use a separate figure page as well as an article ID.
		if (extended?.getAttribute('href')) {
			const target = declaredUrl(extended.getAttribute('href'), source);
			if (target.startsWith(`${page.replace(/\/$/, '')}/figures/`)) add(target, matches[0]);
		}
	}
	return Object.fromEntries([...candidates].filter(([, values]) => values.size === 1).map(([url, values]) => [url, [...values][0]]));
}

// Copernicus uses the same journal, volume, start page and year in both
// the article path and each asset name. Never synthesize an image URL.
function copernicusArticle(page) {
	if (page?.protocol !== 'https:' || page.port || !/^[a-z][a-z0-9-]*\.copernicus\.org$/.test(page.hostname)) return;
	const match = /^(\/articles\/(\d+)\/(\d+)\/(\d{4})\/)([^/]*)$/.exec(page.pathname);
	if (!match) return;
	const name = [page.hostname.split('.')[0], match[2], match[3], match[4]].join('-');
	if (!match[5] || match[5] === name + '.html') return match[1] + name + '-';
}

function copernicusStem(url, page) {
	const prefix = copernicusArticle(page);
	if (!prefix || url.origin !== page.origin || url.search || !url.pathname.startsWith(prefix)) return;
	const match = /^([ft])(\d{2,5})(?:-(?:thumb|web))?\.png$/.exec(url.pathname.slice(prefix.length));
	if (match && Number(match[2])) return (match[1] === 'f' ? 'Fig-' : 'Table-') + Number(match[2]);
}

// Keep names independent of download order and server-supplied filenames.
// Validated publisher identifiers take precedence over placeholder alt text.
export function imageFileStems(images, source) {
	const labels = new Map();
	const page = imageUrl(source);
	for (const { url, alt } of images) {
		const target = imageUrl(url, source);
		if (!target) continue;
		const id = plosFigureId(target, source);
		const number = id && Number(id.split('.g').pop());
		let stem = Number.isSafeInteger(number) && number > 0 ? 'Fig-' + number : copernicusStem(target, page);
		if (!stem) {
			const label = /^(extended data\s+)?(fig(?:ure)?\.?|table)\s*(s?)([1-9]\d{0,4})([a-z]?)(?=$|\s|[.:](?:\s|$))/i.exec(alt?.trim() ?? '');
			if (!label) continue;
			const [, extended, type, supplement, digits, panel] = label;
			stem = (extended ? 'Extended-' : '') + (/^table$/i.test(type) ? 'Table-' : 'Fig-') +
				supplement.toUpperCase() + digits + panel.toLowerCase();
		}
		// A URL with contradictory labels has no unambiguous name.
		if (labels.has(target.href) && labels.get(target.href) !== stem) stem = null;
		labels.set(target.href, stem);
	}
	const stems = new Map();
	const counts = new Map();
	for (const [key, stem] of labels) {
		if (!stem) continue;
		const count = (counts.get(stem) ?? 0) + 1;
		counts.set(stem, count);
		stems.set(key, count === 1 ? stem : stem + '-' + count);
	}
	return stems;
}

function plosLink(value, page, id, size) {
	const url = typeof value === 'string' && value && imageUrl(value, page);
	if (url && plosFigureId(url, page) === id && url.searchParams.get('size') === size &&
		url.searchParams.has('download') === (size === 'large' || size === 'original')) return url.href;
}

export function collectPlosFigures(document, source) {
	const figures = new Map();
	const page = imageUrl(source);
	if (page?.origin !== 'https://journals.plos.org') return figures;
	for (const figure of document.querySelectorAll('.figure[data-doi]')) {
		const id = figure.getAttribute('data-doi');
		const img = figure.querySelector('.img-box img[src]');
		const inline = plosLink(img?.getAttribute('src'), page, id, 'inline');
		if (!inline) continue;
		const links = { medium: plosLink(img.closest('a')?.getAttribute('href'), page, id, 'medium') };
		for (const anchor of figure.querySelectorAll('.figure-inline-download a[href]')) {
			const href = anchor.getAttribute('href');
			links.large ??= plosLink(href, page, id, 'large');
			links.original ??= plosLink(href, page, id, 'original');
		}
		figures.set(inline, links);
	}
	return figures;
}

// Only accept a classic TIFF as a companion to a display image. Check the
// byte order, magic and first directory bounds without decoding arbitrary pixels.
export function validateTiff(bytes, contentType) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (contentType.split(';')[0].trim().toLowerCase() !== 'image/tiff' || bytes.length < 14 ||
		![0x49492a00, 0x4d4d002a].includes(view.getUint32(0))) throw new Error('Invalid TIFF original.');
	const little = bytes[0] === 0x49;
	const offset = view.getUint32(4, little);
	if (offset < 8 || offset + 6 > bytes.length) throw new Error('Invalid TIFF directory.');
	const count = view.getUint16(offset, little);
	if (!count || offset + 6 + 12 * count > bytes.length) throw new Error('Truncated TIFF directory.');
}

function cellLargeImage(original, preferred, page) {
	const source = imageUrl(original, page), target = imageUrl(preferred, page);
	if (!source || !target || source.origin !== page.origin || target.origin !== page.origin) return false;
	const pattern = /^(\/cms\/.+\/asset\/)[^/]+\/main\.assets\/([a-z0-9]+)(_lrg)?\.(jpe?g|png|webp)$/i;
	const small = source.pathname.match(pattern), large = target.pathname.match(pattern);
	return !!(small && large && !small[3] && large[3] && small[1] === large[1] && small[2] === large[2]);
}

export const preprintFigureSelector = '.fig.type-figure';
export const isHighWirePreprintHost = hostname => /^(?:www\.)?(?:bio|med)rxiv\.org$/.test(hostname);

export function preprintFigureSource(figure, page) {
	const image = [...figure.querySelectorAll('.fig-inline-img img.fragment-image')].find(img => !img.closest('noscript'));
	for (const attribute of ['data-src', 'src']) {
		const value = image?.getAttribute(attribute);
		const url = value && imageUrl(value, page);
		if (url) return url.href;
	}
	return null;
}

function preprintLargeImage(original, preferred, page) {
	const source = imageUrl(original, page), target = imageUrl(preferred, page);
	const publisher = page.hostname.replace(/^www\./, '').split('.')[0];
	return !!(source && target && source.origin === page.origin && target.origin === page.origin &&
		!source.search && !target.search && source.pathname.startsWith(`/content/${publisher}/`) &&
		/^\/content\/(?:bio|med)rxiv\/early\/\d{4}\/\d{2}\/\d{2}\/[\d.]+\/F\d+\.medium\.gif$/.test(source.pathname) &&
		target.pathname === source.pathname.replace(/\.medium\.gif$/, '.large.jpg'));
}

// A mode controls requests, never the captured HTML or an existing archive.
export const defaultImageQuality = 'hd-original';
export function isImageQuality(value) {
	return value === 'standard' || value === 'hd' || value === defaultImageQuality;
}

// A checks file may come from somebody else's ZIP. Never treat it as a list
// of arbitrary URLs, or keep a CDN redirect or a signed request for replay.
export function recoverySource(value) {
	const page = imageUrl(value);
	if (!page || page.protocol !== 'https:' || page.port || page.href.length > 1500) return;
	if (page.hostname === 'journals.plos.org') {
		const id = page.searchParams.get('id');
		if (!/^\/plos[a-z]+\/article$/.test(page.pathname) || !/^10\.1371\/journal\.[a-z]+\.\d+$/.test(id)) return;
		return page.origin + page.pathname + '?id=' + id;
	}
	if (publisherFor(page) || isHighWirePreprintHost(page.hostname) || /^(?:www\.)?(?:cell\.com|nature\.com|link\.springer\.com)$/.test(page.hostname)) {
		return page.origin + page.pathname;
	}
}

export function recoveryUrl(value, source, file, tiff) {
	const page = imageUrl(recoverySource(source)), url = imageUrl(value);
	if (!page || !url || url.protocol !== 'https:' || url.port || url.href.length > 2000) return;
	if (page.hostname === 'journals.plos.org') {
		const id = plosFigureId(url, page.href), size = url.searchParams.get('size');
		if (id && (size === 'original') === tiff && file.split('/').pop().split('.')[0] === 'Fig-' + Number(id.split('.g').pop()))
			return plosLink(url.href, page, id, size);
		return;
	}
	if (tiff !== /\.tiff?$/i.test(url.pathname)) return;
	const publisher = publisherFor(page);
	const key = figureKey(url, page, publisher);
	if (publisher === 'copernicus') return key && file.split('/').pop() === key + '.png' ? url.href : undefined;
	if (key) return url.href;
	if (tiff || url.search) return;
	if (url.origin === page.origin && (
		(isHighWirePreprintHost(page.hostname) && /^\/content\/(?:bio|med)rxiv\/early\/\d{4}\/\d{2}\/\d{2}\/[\d.]+\/F\d+\.(?:medium\.gif|large\.jpg)$/.test(url.pathname)) ||
		(/^(?:www\.)?cell\.com$/.test(page.hostname) && /^\/cms\/.+\/asset\/[^/]+\/main\.assets\/[a-z0-9_]+\.(jpe?g|png|webp)$/i.test(url.pathname))
	)) return url.href;
	if (/^(?:www\.nature\.com|nature\.com|link\.springer\.com)$/.test(page.hostname) && url.origin === 'https://media.springernature.com' &&
		/^\/(?:full|lw\d+|m\d+)\/springer-static\/(?:image|esm)\/.+\/MediaObjects\/[^/]+\.(png|jpe?g|webp)$/i.test(url.pathname)) return url.href;
}

function publisherFor(page) {
	if (page?.protocol !== 'https:' || page.port) return;
	if (/^(?:www\.)?frontiersin\.org$/.test(page.hostname)) return 'frontiers';
	if (/^(?:www\.)?sciencedirect\.com$/.test(page.hostname)) return 'elsevier';
	if (/^(?:www\.)?science\.org$/.test(page.hostname)) return 'science';
	if (/^(?:[a-z0-9-]+\.)?onlinelibrary\.wiley\.com$/.test(page.hostname)) return 'wiley';
	if (page.hostname === 'pmc.ncbi.nlm.nih.gov') return 'pmc';
	if (copernicusArticle(page)) return 'copernicus';
}

// Validate both the image in Markdown and each candidate again on the
// receiving side. An untrusted hint must not change the article or figure.
// No filename guessing for publisher-specific asset IDs, blobs or signed URLs.
function figureKey(url, page, publisher) {
	if (!url || url.protocol !== 'https:' || url.port || url.search) return;
	const path = url.pathname;
	const name = path.split('/').pop();
	if (!/^[a-z0-9][a-z0-9_.-]*\.(?:jpe?g|png|webp|gif|avif|tiff?)$/i.test(name)) return;
	const stem = name.replace(/\.[^.]+$/, '').replace(/(?:[._-](?:lrg|large|small|thumb|full|medium|hires|sml|[sm]))$/i, '');
	switch (publisher) {
		case 'copernicus': return copernicusStem(url, page);
		case 'frontiers': {
			if (url.origin !== page.origin) return;
			const article = /\/articles\/10\.3389\/[^/]*\.(\d+)(?:\/|$)/i.exec(page.pathname);
			const match = /^\/files\/Articles\/(\d+)\/xml-images\/[^/]+-g\d+\.\w+$/i.exec(path);
			if (match && article?.[1] === match[1]) return match[1] + '/' + stem;
			return;
		}
		case 'elsevier': {
			const pii = /\/(?:article|article\/abs)\/pii\/([a-z0-9]+)(?:\/|$)/i.exec(page.pathname)?.[1];
			if (pii && url.hostname === 'ars.els-cdn.com' && path === '/content/image/' + name &&
				stem.startsWith('1-s2.0-' + pii + '-') && /-(?:gr|fig|fx|ga)\d+[a-z]?$/i.test(stem)) return stem;
			return;
		}
		case 'science':
		case 'wiley': {
			if (url.origin !== page.origin) return;
			const doi = /\/doi\/(?:full\/|epdf\/|abs\/)?(10\.\d+\/[^/]+)/i.exec(page.pathname)?.[1];
			if (!doi) return;
			const asset = /^\/cms\/asset\/[a-z0-9-]+\/[^/]+$/i.test(path);
			if (asset || path.startsWith('/cms/' + doi + '/asset/') || path.startsWith('/doi/' + doi + '/images/')) return stem;
			return;
		}
		case 'pmc': {
			const pmcid = /^\/articles\/(PMC\d+)(?:\/|$)/.exec(page.pathname)?.[1];
			if (!pmcid) return;
			if (url.origin === page.origin && path === '/articles/' + pmcid + '/bin/' + name) return stem;
			if (url.hostname === 'cdn.ncbi.nlm.nih.gov' && /^\/pmc\/blobs\/[a-z0-9]+\/[a-z0-9]+\/[^/]+$/i.test(path)) return stem;
		}
	}
}

// Frontiers puts the complete unscaled URL inside its responsive IPX URL.
function frontiersFullImage(url, page) {
	if (publisherFor(page) !== 'frontiers' || url.origin !== page.origin || url.search) return;
	const match = /^\/api\/ipx\/w=\d+(?:&f=(?:webp|png|jpe?g|avif))?\/(https:\/\/.+)$/i.exec(url.pathname);
	const full = match && imageUrl(match[1]);
	if (full && figureKey(full, page, 'frontiers') && !/\.tiff?$/i.test(full.pathname)) return full.href;
}

function declaredVariant(url, target, page, publisher, tiff) {
	if (!target || target.href === url.href || /\.tiff?$/i.test(target.pathname) !== tiff) return false;
	const key = figureKey(url, page, publisher);
	if (!key || key !== figureKey(target, page, publisher)) return false;
	if (publisher === 'copernicus') return /-(thumb|web)\.png$/.test(url.pathname) &&
		!target.pathname.endsWith('-thumb.png') && !(url.pathname.endsWith('-web.png') && target.pathname.endsWith('-web.png'));
	if (publisher === 'pmc' && url.origin === target.origin && url.pathname.split('/')[3] !== target.pathname.split('/')[3]) return false;
	return tiff || !/(?:\/(?:small|thumb(?:nail)?)\/|[._-](?:thumb|small|sml|[sm])\.\w+$)/i.test(target.pathname);
}

function collectDeclaredFigures(document, page, publisher, sources) {
	const selector = publisher === 'copernicus' ? 'img[data-printversion], a.figure-link img, a.table-link img' :
		'figure img, .figure img, .fig img, .image-container img';
	for (const img of document.querySelectorAll(selector)) {
		if (img.closest('pre, code, math, noscript, .inline-formula, .disp-formula')) continue;
		const box = img.closest('figure, .figure, .fig') ?? img.closest('.image-container');
		const url = ['data-src', 'src'].map(attr => img.getAttribute(attr))
			.filter(Boolean).map(value => imageUrl(value, page)).find(target => figureKey(target, page, publisher));
		if (!url) continue;
		const hints = {};
		if (publisher === 'copernicus') {
			const link = img.closest('a.figure-link, a.table-link');
			for (const value of [img.getAttribute('data-printversion'), link?.getAttribute('href'), img.getAttribute('data-webversion')]) {
				const target = value && imageUrl(value, page);
				if (!declaredVariant(url, target, page, publisher, false)) continue;
				if (target.pathname.endsWith('-web.png')) hints.medium ??= target.href;
				else hints.large ??= target.href;
			}
			if (hints.large || hints.medium) sources[url.href] = hints;
			continue;
		}
		const consider = value => {
			const target = value && imageUrl(value, page);
			if (declaredVariant(url, target, page, publisher, true)) hints.original ??= target.href;
			else if (declaredVariant(url, target, page, publisher, false)) hints.large ??= target.href;
		};
		for (const node of [img, img.closest('a'), box]) {
			if (!node) continue;
			for (const attr of ['data-large-src', 'data-lg-src', 'data-full-src', 'data-zoom-src', 'data-zoom-image',
				'data-hi-res-src', 'data-high-res-src', 'data-large-image', 'data-original']) {
				consider(node.getAttribute(attr));
			}
		}
		for (const link of box.querySelectorAll('a[href]')) {
			const href = link.getAttribute('href');
			if (link.contains(img) || /download|larger|full.size|high.res|\.tiff?\s|_lrg\./i.test(href + ' ' + link.textContent.trim()) ||
				link.hasAttribute('download')) consider(href);
		}
		// Only use explicit width/density descriptors. A thumbnail must never
		// displace an existing full-size image when it is already in Markdown.
		const responsive = [img, ...Array.from(img.closest('picture')?.querySelectorAll('source[srcset]') ?? [])];
		for (const node of responsive) {
			const sizes = [...(node.getAttribute('srcset') ?? '').matchAll(/(?:^|,)\s*([^,\s]+)\s+(\d+(?:\.\d+)?)(w|x)(?=\s*(?:,|$))/g)];
			const current = sizes.find(m => imageUrl(m[1], page)?.href === url.href);
			const unit = current?.[3] ?? (img.hasAttribute('width') ? 'w' : 'x');
			const min = Number(current?.[2] ?? (unit === 'x' ? 1 : img.getAttribute('width')));
			for (const m of sizes.filter(m => m[3] === unit && Number(m[2]) > min).sort((a, b) => Number(b[2]) - Number(a[2]))) consider(m[1]);
		}
		if (hints.large || hints.original) sources[url.href] = hints;
		// The reader can already have selected the large responsive candidate.
		if (hints.large && hints.original) sources[hints.large] = { original: hints.original };
	}
}

// Keep publisher-declared URLs intact: Cell's large image has a different asset
// ID, so changing a filename alone would invent an address that may not exist.
export function collectImageSources(document, source) {
	const sources = Object.create(null);
	const page = imageUrl(source);
	if (!page) return sources;
	if (page.origin === 'https://journals.plos.org') return Object.fromEntries(collectPlosFigures(document, source));
	const publisher = publisherFor(page);
	if (publisher) {
		collectDeclaredFigures(document, page, publisher, sources);
		return sources;
	}
	if (isHighWirePreprintHost(page.hostname)) {
		for (const figure of document.querySelectorAll(`.article.fulltext-view ${preprintFigureSelector}`)) {
			const original = preprintFigureSource(figure, page);
			const preferred = figure.querySelector('a.highwire-figure-link-newtab[href]')?.getAttribute('href');
			if (original && preferred && preprintLargeImage(original, preferred, page)) sources[original] = imageUrl(preferred, page).href;
		}
		return sources;
	}
	if (!/(^|\.)cell\.com$/.test(page.hostname)) return sources;
	for (const img of document.querySelectorAll('figure img[src][data-viewer-src]')) {
		const original = img.getAttribute('src'), preferred = img.getAttribute('data-viewer-src');
		if (cellLargeImage(original, preferred, page)) sources[imageUrl(original, page).href] = imageUrl(preferred, page).href;
	}
	return sources;
}

export function imageDownloadPlan(original, source, sources = {}, quality = defaultImageQuality) {
	if (!isImageQuality(quality)) throw new Error('Unknown image quality.');
	const url = imageUrl(original, source), page = imageUrl(source);
	if (!url) return { candidates: [original] };
	const hint = sources && Object.prototype.hasOwnProperty.call(sources, url.href) && sources[url.href];
	const hd = quality !== 'standard', originals = quality === 'hd-original';
	const id = plosFigureId(url, source);
	if (id && plosLink(url.href, source, id, 'inline')) {
		const links = hd && hint && typeof hint === 'object' ? hint : {};
		const plos = {
			large: plosLink(links.large, source, id, 'large'),
			medium: plosLink(links.medium, source, id, 'medium'),
			original: originals ? plosLink(links.original, source, id, 'original') : undefined,
		};
		return { candidates: [plos.large, plos.medium, url.href].filter(Boolean), plos, original: plos.original };
	}
	if (!hd) return { candidates: [url.href] };
	const publisher = publisherFor(page);
	if (publisher) {
		const large = typeof hint?.large === 'string' && imageUrl(hint.large, page);
		if (publisher === 'copernicus') {
			const medium = typeof hint?.medium === 'string' && imageUrl(hint.medium, page);
			const candidates = [large, medium].filter(target => declaredVariant(url, target, page, publisher, false))
				.map(target => target.href);
			return { candidates: [...new Set([...candidates, url.href])] };
		}
		const tiff = originals && typeof hint?.original === 'string' && imageUrl(hint.original, page);
		const preferred = frontiersFullImage(url, page) ||
			(declaredVariant(url, large, page, publisher, false) && large.href);
		const companion = declaredVariant(url, tiff, page, publisher, true) ? tiff.href : undefined;
		if (preferred || companion) return {
			candidates: preferred ? [preferred, url.href] : [url.href],
			original: companion,
		};
	}
	return { candidates: standardCandidates(original, source, sources) };
}

export function imageDownloadCandidates(original, source, sources = {}, quality = defaultImageQuality) {
	return imageDownloadPlan(original, source, sources, quality).candidates;
}

function standardCandidates(original, source, sources) {
	const url = imageUrl(original, source), page = imageUrl(source);
	if (!url) return [original];
	if (page && /(^|\.)cell\.com$/.test(page.hostname) && Object.prototype.hasOwnProperty.call(sources, url.href) &&
		cellLargeImage(url.href, sources[url.href], page)) return [imageUrl(sources[url.href], page).href, url.href];
	if (page && isHighWirePreprintHost(page.hostname) && Object.prototype.hasOwnProperty.call(sources, url.href) &&
		preprintLargeImage(url.href, sources[url.href], page)) return [imageUrl(sources[url.href], page).href, url.href];
	// This CDN's /full/ route preserves the asset identity while removing lwNNN or mNNN
	// resizing. Do not transform signed or otherwise unfamiliar query parameters.
	if (url.origin === 'https://media.springernature.com' && /^\/(?:lw|m)\d+\/springer-static\/(?:image|esm)\/.+\/MediaObjects\/.+\.(png|jpe?g|webp)$/i.test(url.pathname) &&
		[...url.searchParams].every(([key, value]) => key === 'as' && value === 'webp')) {
		const full = new URL(url.href);
		full.pathname = full.pathname.replace(/^\/(?:lw|m)\d+\//, '/full/');
		return [full.href, url.href];
	}
	return [url.href];
}
