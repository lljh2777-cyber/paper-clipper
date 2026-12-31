import { parseHTML } from 'linkedom';
import { canonicalUrl, isDoiField, normalizeDoi } from '../src/utils/paper-identity.mjs';
export { canonicalUrl, normalizeDoi };

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

export function assessPaperIdentity(html, expectedDoi) {
	const expected = normalizeDoi(expectedDoi);
	if (!expected) throw new Error('An expected DOI is required for identity verification.');
	const document = typeof html === 'string' ? parseHTML(html).document : html;
	const values = [...document.querySelectorAll('meta[content]')].filter(meta => {
		const name = (meta.getAttribute('name') || meta.getAttribute('property') || '').toLowerCase();
		return isDoiField(name, meta.getAttribute('content'));
	}).map(meta => meta.getAttribute('content'));
	try {
		const actual = [...new Set(values.map(normalizeDoi).filter(Boolean))];
		return { expected, actual, status: actual.length === 1 && actual[0] === expected ? 'passed' : 'failed',
			reason: !actual.length ? 'missing-publisher-doi' : actual.length > 1 ? 'conflicting-publisher-dois' : actual[0] !== expected ? 'different-publisher-doi' : 'publisher-doi-match' };
	} catch (error) { return { expected, actual: [], status: 'failed', reason: 'invalid-publisher-doi', error: error.message }; }
}

export function paperMetadata(html, { url, capturedAt = null, convertedAt = null } = {}) {
	const document = parseHTML(html).document;
	const fields = new Map();
	for (const meta of document.querySelectorAll('meta[content]')) {
		const name = (meta.getAttribute('name') || meta.getAttribute('property') || '').toLowerCase();
		const value = clean(meta.getAttribute('content'));
		if (value) fields.set(name, [...fields.get(name) ?? [], value]);
	}
	const get = name => fields.get(name) ?? [];
	const unique = values => [...new Set(values)];
	const titles = unique(get('citation_title'));
	if (titles.length > 1) throw new Error('Conflicting citation titles in captured HTML.');
	const title = titles[0] || get('dc.title')[0] || clean(document.querySelector('h1')?.textContent);
	if (!title) throw new Error('No article title found in captured HTML.');
	const doiValues = [...fields].flatMap(([name, values]) => values.filter(value => isDoiField(name, value)));
	const dois = unique(doiValues.map(normalizeDoi));
	if (dois.length > 1) throw new Error('Conflicting article DOI metadata in captured HTML.');
	const source = canonicalUrl(url);
	const doiUrl = /^(?:dx\.)?doi\.org$/i.test(new URL(source).hostname) ? normalizeDoi(source) : null;
	if (doiUrl && dois[0] && doiUrl !== dois[0]) throw new Error('Source DOI URL conflicts with article DOI metadata.');
	const doi = dois[0] || doiUrl;
	const authors = unique(get('citation_author').length ? get('citation_author') : get('dc.creator'));
	const publicationDate = get('citation_publication_date')[0] || get('citation_date')[0] || get('dc.date')[0] || null;
	const year = /^(?:19|20)\d{2}\b/.test(publicationDate ?? '') ? Number(publicationDate.slice(0, 4)) : null;
	const journal = get('citation_journal_title')[0] || null;
	const captured = capturedAt && Number.isFinite(Date.parse(capturedAt)) ? new Date(capturedAt).toISOString() : null;
	const converted = convertedAt && Number.isFinite(Date.parse(convertedAt)) ? new Date(convertedAt).toISOString() : null;
	const gaps = [];
	if (!doi) gaps.push('doi');
	if (!authors.length) gaps.push('authors');
	if (!year) gaps.push('year');
	if (!journal) gaps.push('journal');
	if (!captured) gaps.push('captured_at');
	if (!titles.length && !get('dc.title').length) gaps.push('publisher_title_metadata');
	return { title, authors, year, doi, journal, source, publication_date: publicationDate,
		captured_at: captured, converted_at: converted, metadata_gaps: gaps,
		metadata_source: 'captured-publisher-html', identity: doi ? `doi:${doi}` : `url:${source}` };
}
