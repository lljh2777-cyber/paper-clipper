import { bodyOnly as body, indexMarkdown } from './markdown-images.mjs';
import { inspectReferences } from './paper-source-checks.mjs';
import { checkDocumentSections } from './paper-section-checks.mjs';
import { compareArticle } from './paper-content-checks.mjs';
import { isImageQuality, recoverySource, recoveryUrl, validateTiff } from './image-sources.mjs';
import { plosBibliography, plosCitationNumber, plosReferenceText } from './plos-citations.mjs';
import { dimensions, imageExtension, imageLimits } from './image-policy.mjs';
export { imageLimits };
const plain = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const metric = (matched, expected, actual = expected) => !expected ? { state: 'unchecked' } :
	{ state: matched === expected && actual === expected ? 'pass' : 'attention', matched, expected, actual };
const compare = (expected, actual) => {
	const pool = [...actual];
	let matched = 0;
	for (const item of expected) {
		const index = pool.indexOf(item);
		if (index >= 0) { matched++; pool.splice(index, 1); }
	}
	return metric(matched, expected.length, actual.length);
};

// Compare repeated citations as a multiset. A duplicate cannot make up for
// a missing reference. The report contains counts, never the source prose.
export function inspectContent(document, source, markdown, checks = {}) {
	if (!document) return {};
	const all = selector => [...document.querySelectorAll(selector)];
	const text = body(markdown).replace(/^ {0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1\s*$/gm, '').replace(/\x60[^\x60\n]+\x60/g, '');
	const readable = value => plain(value.replace(/\[([^\]]+)\]\([^)\n]*\)/g, '$1').replace(/<[^>\n]+>/g, ''));
	const headings = all('.toc-section > h2').map(n => plain(n.textContent)).filter(Boolean);
	const sections = [...text.matchAll(/^##[ \t]+(.+)$/gm)].map(m => readable(m[1]));
	const refs = plosBibliography(document).filter(ref => ref.entry.id);
	const ids = new Map(refs.map(({ href, number }, i) => [href, number ?? String(i + 1)]));
	const citations = all('a.ref-tip[href^="#"]').map(link => {
		const number = plosCitationNumber(link, ids);
		return number && (ids.get(link.getAttribute('href')) ?? number);
	}).filter(Boolean);
	const definitions = [...text.matchAll(/^\[\^(\d+)\]:[ \t]*(.*)$/gm)];
	const cited = [...text.replace(/^\[\^\d+\]:.*$/gm, '').matchAll(/(?<!\\)\[\^(\d+)\]/g)].map(m => m[1]);
	let matched = 0;
	for (const [index, { entry, number }] of refs.entries()) {
		const prefix = plain(plosReferenceText(entry)).slice(0, 32);
		if (prefix && definitions.some(m => m[1] === (number ?? String(index + 1)) && readable(m[2]).startsWith(prefix))) matched++;
	}
	const figures = all('.figure[data-doi]').filter(f => /\.g\d+$/i.test(f.getAttribute('data-doi')));
	const captions = figures.flatMap(f => [...f.querySelectorAll('.figcaption, :scope > p:not([class])')]
		.map(node => plain(node.textContent.replace(/^Fig(?:ure)?\.?\s*\d+[.:]?\s*/i, ''))).filter(Boolean));
	const visible = readable(text.split(/^\[\^\d+\]:/m, 1)[0]);
	const doi = (document.querySelector('meta[name="citation_doi"]')?.getAttribute('content') ?? '').trim().toLowerCase();
	let expected;
	try {
		const page = new URL(source);
		expected = (page.hostname === 'journals.plos.org' ? page.searchParams.get('id') : page.pathname.match(/\/doi\/(?:full\/)?(10\.\d+\/[^/]+)/i)?.[1])?.toLowerCase();
	} catch { /* no independently verifiable DOI */ }
	const outputDoi = markdown.slice(0, markdown.length - body(markdown).length).match(/^doi:\s*["']?([^"'\s]+)/mi)?.[1]?.toLowerCase();
	const result = {
		sections: compare(headings, sections),
		citations: compare(citations, cited),
		references: metric(matched, refs.length, definitions.length),
		figures: metric(figures.filter(f => text.includes('doi.org/' + f.getAttribute('data-doi'))).length, figures.length),
		captions: metric(captions.filter(c => visible.includes(c)).length, captions.length),
		doi: metric(Number(doi === (expected || outputDoi) && (!outputDoi || doi === outputDoi)), doi && (expected || outputDoi) ? 1 : 0),
	};
	// Reuse stricter publisher-specific checks where they cover the output.
	const detail = checks.stages?.output;
	const sourceSections = checks.outputSourceSections ?? checks.sourceSections ?? checkDocumentSections(document, markdown, source);
	if (sourceSections?.expectedSections && ['passed', 'failed'].includes(sourceSections.status)) {
		result.sections = metric(sourceSections.sections.filter(s => !s.errors.length).length, sourceSections.expectedSections);
	}
	for (const [name, check] of Object.entries({
		captions: detail?.captions ?? checks.outputFigureCaptions ?? checks.figureCaptions,
		references: detail?.references ?? inspectReferences(document, source, markdown),
	})) {
		if (check?.expected && ['passed', 'failed'].includes(check.status) && result[name].state !== 'attention') {
			result[name] = metric(check.matched, check.expected);
			if (check.status === 'failed') result[name].state = 'attention';
		}
	}
	if (result.doi.state === 'unchecked' && checks.paperIdentity?.status === 'passed') result.doi = metric(1, 1);
	for (const [name, check] of Object.entries(compareArticle(document, markdown))) {
		if (!result[name] || result[name].state === 'unchecked' || name === 'figures' && check.state === 'attention') {
			result[name] = check;
		}
	}
	return result;
}

export async function digest(data) {
	const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
	return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

function imageLinks(markdown) {
	return indexMarkdown(markdown, (html, _offset, images) => {
		for (const match of html.matchAll(/<img\b[^>]*?\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
			images.push({ url: match[1] ?? match[2] ?? match[3] });
		}
	}).images.map(image => image.url);
}

export async function imageRecord(source, path, url, bytes, quality = {}) {
	const tiff = path.endsWith('.tif');
	return {
		path, kind: tiff ? 'tiff' : 'display', url: recoveryUrl(url, source, path, tiff),
		...(bytes ? { size: bytes.length, sha256: await digest(bytes), ...(!tiff && dimensions(bytes)) } : {}),
		...(!tiff && { selection: quality.selection, displaySize: quality.displaySize }),
	};
}

const stem = path => path.replace(/\.[^.]+$/, '');
// Keep returned reports identical to their JSON when recovery URLs or image metadata are unavailable.
const definedFields = record => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

function summarize(base, links, files, changed, restored = []) {
	const valid = files.filter(f => f.state === 'ok');
	const found = new Set(valid.filter(f => f.kind === 'display').map(f => f.path));
	const displays = files.filter(f => f.kind === 'display'), tiffs = files.filter(f => f.kind === 'tiff');
	const widths = valid.filter(f => f.kind === 'display' && f.width).map(f => f.width);
	const measured = displays.filter(f => f.displaySize || f.selection && f.selection !== 'original');
	// A successful large-image request can still return the 320 px preview.
	const hd = measured.filter(f => found.has(f.path) && f.width !== 320 && (f.displaySize ? f.displaySize === 'large' : f.selection === 'preferred'));
	const referenced = new Set(links);
	const missing = files.filter(f => f.state === 'missing');
	const repairable = missing.filter(f => f.url && (f.kind === 'display' ? referenced.has(f.path) :
		displays.some(d => stem(d.path) === stem(f.path) && referenced.has(d.path))));
	const metrics = {
		...(changed ? {} : base.content),
		localLinks: metric(links.filter(link => found.has(link)).length, base.quality === 'links' ? 0 : links.length),
		displays: metric(found.size, displays.length),
		hd: metric(hd.length, base.quality === 'standard' ? 0 : measured.length),
		originals: metric(tiffs.filter(f => f.state === 'ok').length, tiffs.length),
	};
	const attention = changed || files.length !== valid.length || Object.values(metrics).some(m => m.state === 'attention');
	return {
		...definedFields(base), files: files.map(definedFields), changed, metrics,
		status: attention ? 'attention' : Object.values(metrics).some(m => m.state === 'pass') ? 'pass' : 'unchecked',
		bytes: valid.reduce((n, f) => n + f.size, 0),
		...(widths.length && { widthMin: Math.min(...widths), widthMax: Math.max(...widths) }),
		missing: missing.map(f => f.path), conflicts: files.filter(f => f.state === 'conflict').map(f => f.path),
		repairable: repairable.map(f => f.path), restored,
	};
}

export async function createIntegrity(source, quality, content, markdown, files) {
	return summarize({ schemaVersion: 1, source: recoverySource(source), quality, content: content ?? {}, markdownSha256: await digest(markdown) },
		imageLinks(markdown), files.map(f => ({ ...f, state: f.sha256 ? 'ok' : 'missing' })), false);
}

const hashPattern = /^[\da-f]{64}$/;

// Chrome keeps addresses outside checks.json. A missing image report must
// not prevent local verification or cause us to guess download addresses.
export async function readInventory(inventory, loadImageReport) {
	if (!inventory?.recoveryFile) return inventory;
	if (inventory.recoveryFile !== 'image-report.json') throw new Error('Unsupported recovery file.');
	try {
		const { recovery } = await loadImageReport();
		return { ...inventory, source: recovery.source,
			files: inventory.files.map(f => ({ ...f, url: recovery.urls[f.path] })) };
	} catch {
		return inventory;
	}
}

export function imagePath(path) {
	if (typeof path !== 'string' || path.length > 400) throw new Error('Invalid image path.');
	const [folder, name, ...extra] = path.split('/');
	const dir = decodeURIComponent(folder);
	if (extra.length || !/^(?:(?:Extended-)?(?:Fig|Table)-S?\d+[a-z]?(?:-\d+)?|image-\d+)\.(?:png|jpg|gif|webp|avif|tif)$/.test(name) ||
		(dir !== 'images' && !/^[^\\/:*?"<>|\x00-\x1f]{1,60}\.assets-[\w-]{6}$/.test(dir))) throw new Error('Invalid image path.');
	return [dir, name];
}

// Both adapters return null ONLY for an absent file. Unreadable, changed,
// oversized or unsafe entries never authorize a write.
export async function checkIntegrity(manifest, markdown, io, repair = false) {
	if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.files) || manifest.files.length > imageLimits.count * 2 ||
		!(isImageQuality(manifest.quality) || manifest.quality === 'links' && !manifest.files.length) ||
		!hashPattern.test(manifest.markdownSha256)) throw new Error('No supported image inventory.');
	const source = recoverySource(manifest.source), quality = manifest.quality;
	const links = imageLinks(markdown);
	const seen = new Set();
	const records = manifest.files.map(f => {
		const [folder, name] = imagePath(f.path), tiff = name.endsWith('.tif');
		const key = (folder + '/' + name).toLowerCase();
		if (seen.has(key) || tiff !== (f.kind === 'tiff') || (!tiff && f.kind !== 'display') ||
			(!tiff || f.sha256 !== undefined) && (!hashPattern.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > imageLimits.file))
			throw new Error('Invalid image inventory.');
		seen.add(key);
		return { path: f.path, kind: f.kind, url: recoveryUrl(f.url, source, f.path, tiff), sha256: f.sha256, size: f.size,
			selection: f.selection, displaySize: f.displaySize };
	});
	const changed = await digest(markdown) !== manifest.markdownSha256;
	const base = { schemaVersion: 1, source, quality, content: manifest.content ?? {}, markdownSha256: manifest.markdownSha256 };
	async function verify(f, data) {
		if (!data?.length || data.length > imageLimits.file) return false;
		if (f.kind === 'tiff') validateTiff(data, 'image/tiff');
		else {
			const ext = f.path.split('.').pop();
			imageExtension(data, ext === 'jpg' ? 'image/jpeg' : 'image/' + ext);
		}
		return f.sha256 ? data.length === f.size && await digest(data) === f.sha256 : f.kind === 'tiff';
	}
	async function scan(restored = []) {
		let remaining = imageLimits.total;
		const files = [];
		for (const f of records) {
			let state = 'conflict', info = {};
			try {
				const data = await io.read(f.path, Math.min(remaining, imageLimits.file));
				if (data === null) state = 'missing';
				else {
					remaining -= data.length;
					if (remaining >= 0 && await verify(f, data)) {
						state = 'ok';
						info = { size: data.length, ...(f.kind === 'display' && dimensions(data)) };
					}
				}
			} catch { /* unsafe or unreadable, preserve the existing file */ }
			files.push({ ...f, ...info, state });
		}
		return summarize(base, links, files, changed, restored);
	}
	const report = await scan();
	if (!repair || !report.repairable.length) return report;
	let budget = imageLimits.total - report.bytes, slots = imageLimits.count - report.files.filter(f => f.state !== 'missing').length;
	const restored = [], failed = [];
	for (const path of report.repairable) {
		const f = records.find(item => item.path === path);
		try {
			if (slots <= 0 || budget <= 0 || f.size > budget) throw new Error('Limit');
			const data = await io.fetch(f.url, source, Math.min(imageLimits.file, budget), f.kind === 'tiff', f.sha256);
			budget -= data.length;
			if (budget < 0 || !await verify(f, data)) throw new Error('Mismatch');
			await io.create(path, data);
			slots--;
			restored.push(path);
		} catch { failed.push(path); }
	}
	const result = await scan(restored);
	result.failed = failed;
	result.restored = restored.filter(p => result.files.some(f => f.path === p && f.state === 'ok'));
	return result;
}

const labels = {
	sections: ['正文章节', 'Section headings'], paragraphs: ['正文段落', 'Body paragraphs'],
	citations: ['正文引用', 'In-text citations'], references: ['参考文献', 'References'],
	figures: ['正文图号与链接', 'Figures and links'], captions: ['图注段落', 'Caption paragraphs'],
	tables: ['表格结构与内容', 'Table structure and contents'], formulas: ['公式与顺序', 'Equations and order'],
	scripts: ['上下标', 'Superscripts and subscripts'], doi: ['DOI 一致性', 'DOI consistency'],
	localLinks: ['本地图片链接', 'Local image links'], displays: ['正文图片', 'Display images'], hd: ['高清图', 'High resolution'],
	originals: ['TIFF 原图', 'TIFF originals'],
};

export function integrityRows(report, chinese = true) {
	const rows = Object.entries(labels).map(([key, label]) => {
		const m = report.metrics[key];
		const state = ['pass', 'attention'].includes(m?.state) ? m.state : 'unchecked';
		const extra = m?.actual > m?.expected ? ' (+' + (m.actual - m.expected) + ')' : '';
		const positions = Array.isArray(m?.positions) ? m.positions.filter(Number.isSafeInteger).slice(0, 6) : [];
		const detail = positions.length ? (chinese ? ' · 原文序号 ' : ' · Source #') + positions.join(', ') : '';
		return { label: label[chinese ? 0 : 1], state, value: state === 'unchecked' ? (chinese ? '未检查' : 'Unchecked') : m.matched + '/' + m.expected + extra + detail };
	});
	if (typeof report.bytes === 'number') {
		const range = report.widthMin === report.widthMax ? report.widthMin : report.widthMin + '–' + report.widthMax;
		rows.push({ label: chinese ? '正文图片宽度' : 'Display width', value: range ? range + ' px' : '—', state: 'info' },
			{ label: chinese ? '图片占用空间' : 'Image storage', value: (report.bytes / 1000000).toFixed(2) + ' MB', state: 'info' });
	}
	return rows;
}
