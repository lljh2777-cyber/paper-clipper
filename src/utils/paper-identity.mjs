// Shared by the browser's save pages and the CLI's identity and archive gates.
export function isDoiField(name, value) {
	return ['citation_doi', 'dc.identifier.doi', 'prism.doi'].includes(name.toLowerCase()) ||
		name.toLowerCase() === 'dc.identifier' && /^(?:doi:|10\.|https?:\/\/(?:dx\.)?doi\.org\/)/i.test(value?.trim() ?? '');
}

export function normalizeDoi(value) {
	if (!value) return null;
	let doi = String(value).trim().replace(/^doi:\s*/i, '');
	if (/^https?:\/\//i.test(doi)) {
		const url = new URL(doi);
		if (!/^(?:dx\.)?doi\.org$/i.test(url.hostname)) throw new Error('DOI URL must use doi.org.');
		doi = decodeURIComponent(url.pathname.slice(1));
	}
	if (!/^10\.\d{4,9}\/[^\s<>"#?]+$/i.test(doi)) throw new Error(`Invalid DOI: ${value}`);
	return doi.toLowerCase();
}

export function canonicalUrl(value) {
	const url = new URL(value);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Source must be HTTP(S) without credentials.');
	url.hash = '';
	for (const key of [...url.searchParams.keys()]) if (/^utm_|^(?:fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
	url.searchParams.sort();
	return url.href;
}
const safeComponent = (value, length) => String(value ?? '').normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
	.replace(/\s+/g, '_').slice(0, length).replace(/[. _]+$/g, '') || 'paper';
export function paperFolderName(title, identity, id) {
	const year = identity.published?.match(/^\d{4}/)?.[0] ?? 'unknown';
	return `${year}_${safeComponent(title, 44)}__${identity.doi ? safeComponent(identity.doi, 80) : id}`;
}
