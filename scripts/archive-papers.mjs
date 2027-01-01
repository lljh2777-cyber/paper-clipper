import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseDocument, stringify } from 'yaml';
import { parseHTML } from 'linkedom';
import { collectImages, imageAttachments, imageExtension } from './paper-assets.mjs';
import { createIntegrity, inspectContent } from '../src/utils/paper-integrity.mjs';
import { integrityHtml } from './check-paper.mjs';
import { canonicalUrl, normalizeDoi, paperMetadata } from './paper-metadata.mjs';
import { paperFolderName } from '../src/utils/paper-identity.mjs';
import { archiveRequirements, assessPaper, inspectHtml, qualitySummary, withContentCoverage, withOutputQuality } from './paper-validation.mjs';

const maxDocument = 30 * 1024 * 1024;
const usage = `Usage: npm run clip:vault -- <paper.md | directory> [...] --vault <directory> [options]

Archive accepted paper outputs and their local images, without any network access.
Inputs require the matching <paper.md>.report.json and retained conversion files.
Directories are scanned only at the top level for those report/Markdown pairs.

  --vault <directory>        Vault root (required; created only during a real run)
  --papers-dir <relative>    Paper folder within the Vault (default: Papers; in folder layout: root)
  --archive-layout <layout>  Archive structure: vault (default) or folder (YEAR_ShortTitle__SafeDOI)
  --dry-run                  Read/check/plan only; creates no files or directories
  --json                     Print the full result as JSON
  -h, --help                 Show help

Duplicates are skipped by DOI, then canonical source URL. Conflicts fail visibly.
Existing notes, annotations and attachments are never overwritten or deleted.
Partial/remote image sets are rejected; run clip --download-assets first.
Exit: 0 archived/planned/duplicate only, 1 conflict/failure/empty input.
`;

function within(root, target) {
	const relative = path.relative(root, target);
	return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function archiveError(code, message, details = {}) {
	return Object.assign(new Error(message), { code, ...details });
}

export async function validateVaultDestination(options, sourceDirectories = []) {
	if (!within(options.vault, options.papersDir) || (options.layout !== 'folder' && options.papersDir === options.vault)) throw new Error('Paper folder must be strictly inside the Vault.');
	await plainDirectories(options.vault);
	await plainDirectories(options.papersDir);
	await plainDirectories(path.join(options.vault, '.paper-clipper'));
	for (const directory of sourceDirectories) {
		if (within(options.vault, directory)) throw new Error('Conversion output must be outside the destination Vault.');
		await plainDirectories(directory);
	}
}

async function info(file) {
	try { return await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function plainDirectories(directory) {
	const absolute = path.resolve(directory);
	const { root } = path.parse(absolute);
	let current = root;
	for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		const entry = await info(current);
		if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error(`Directory is not a plain directory: ${current}`);
	}
}

async function regularBytes(file, limit = maxDocument) {
	await plainDirectories(path.dirname(file));
	const entry = await lstat(file);
	if (!entry.isFile() || entry.isSymbolicLink() || entry.size > limit) throw new Error(`Expected a bounded regular file: ${file}`);
	const bytes = await readFile(file);
	if (bytes.length > limit) throw new Error(`File exceeds size limit: ${file}`);
	return bytes;
}

async function jsonFile(file, limit = 2 * 1024 * 1024) {
	return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await regularBytes(file, limit)));
}

export function splitFrontmatter(markdown) {
	const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!match) return { properties: {}, body: markdown };
	const document = parseDocument(match[1], { uniqueKeys: true });
	if (document.errors.length) throw new Error(`Invalid YAML frontmatter: ${document.errors[0].message}`);
	const properties = document.toJS({ maxAliasCount: 20 }) ?? {};
	if (typeof properties !== 'object' || Array.isArray(properties)) throw new Error('Frontmatter must be a YAML mapping.');
	return { properties, body: markdown.slice(match[0].length) };
}

export function parseOptions(args) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
		vault: { type: 'string' }, 'papers-dir': { type: 'string' }, 'archive-layout': { type: 'string', default: 'vault' },
		'dry-run': { type: 'boolean', default: false }, json: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
	} });
	if (values.help) return { help: true };
	if (!positionals.length || positionals.some(value => !value.trim()) || !values.vault?.trim()) throw new Error('Provide input papers/directories and --vault.');
	const layout = values['archive-layout'];
	if (!['vault', 'folder'].includes(layout)) throw new Error('--archive-layout must be vault or folder.');
	const vault = path.resolve(values.vault);
	let papersDir;
	if (values['papers-dir'] !== undefined) {
		const subdir = values['papers-dir'];
		if (!subdir.trim() || path.isAbsolute(subdir) || subdir.split(/[\\/]/).some(part => !part || ['.', '..'].includes(part) || part.startsWith('.') || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part))) throw new Error('--papers-dir must be a safe relative directory, without traversal or hidden components.');
		papersDir = path.resolve(vault, subdir);
	} else {
		papersDir = layout === 'folder' ? vault : path.resolve(vault, 'Papers');
	}
	return { inputs: positionals.map(value => path.resolve(value)), vault, papersDir, layout, dryRun: values['dry-run'], json: values.json };
}

async function inputsIn(paths) {
	const papers = new Set();
	for (const input of paths) {
		await plainDirectories(path.dirname(input));
		const entry = await lstat(input);
		if (entry.isSymbolicLink()) throw new Error('Input links are not supported.');
		if (entry.isFile() && /\.md$/i.test(input)) papers.add(input);
		else if (entry.isDirectory()) {
			for (const file of await readdir(input, { withFileTypes: true })) {
				if (file.isFile() && /\.md\.report\.json$/i.test(file.name)) papers.add(path.join(input, file.name.slice(0, -12)));
			}
		} else throw new Error('Input must be a Markdown file or a directory of accepted papers.');
	}
	return [...papers].sort();
}

async function existingNotes(vault) {
	const notes = [];
	let scanned = 0;
	const scan = async (directory, depth) => {
		if (depth > 32) throw new Error('Vault scan exceeded 32 directory levels.');
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (entry.name.startsWith('.')) continue;
			const file = path.join(directory, entry.name);
			if (entry.isSymbolicLink()) throw new Error(`Vault contains an unsupported link: ${file}`);
			if (entry.isDirectory()) await scan(file, depth + 1);
			else if (entry.isFile() && /\.md$/i.test(entry.name)) {
				if (++scanned > 5000) throw new Error('Vault scan exceeded 5000 Markdown files.');
				const { properties } = splitFrontmatter(new TextDecoder('utf-8', { fatal: true }).decode(await regularBytes(file)));
				if (!properties.doi && !properties.source && !properties.url) continue;
				const doi = properties.doi ? normalizeDoi(properties.doi) : null;
				const sources = [...new Set([properties.source, properties.url].filter(Boolean).map(canonicalUrl))];
				notes.push({ file, doi, sources, title: properties.title });
			}
		}
	};
	if (await info(vault)) await scan(vault, 0);
	return notes;
}

async function existingFolderArchives(papersDir) {
	const archives = [];
	if (!await info(papersDir)) return archives;
	for (const entry of await readdir(papersDir, { withFileTypes: true })) {
		if (entry.name.startsWith('.')) continue;
		const dir = path.join(papersDir, entry.name);
		if (entry.isSymbolicLink()) throw new Error(`Archive contains an unsupported link: ${dir}`);
		if (!entry.isDirectory()) continue;
		const metaPath = path.join(dir, 'translation.json');
		if (!await info(metaPath)) continue;
		const metadata = await jsonFile(metaPath);
		const doi = metadata.doi ? normalizeDoi(metadata.doi) : null;
		const sources = metadata.sourceUrl ? [canonicalUrl(metadata.sourceUrl)] : [];
		archives.push({ file: path.join(dir, metadata.sourceFile || 'paper.md'), doi, sources, title: metadata.title });
	}
	return archives;
}

function duplicate(metadata, notes) {
	const sameUrl = notes.filter(note => note.sources.includes(metadata.source));
	if (sameUrl.some(note => note.doi && metadata.doi && note.doi !== metadata.doi)) throw new Error('Canonical URL is already associated with a different DOI.');
	const sameDoi = metadata.doi ? notes.filter(note => note.doi === metadata.doi) : [];
	const matches = [...new Map([...sameDoi, ...sameUrl].map(note => [note.file, note])).values()];
	if (matches.length > 1) throw new Error('Identity matches multiple existing notes; resolve duplicates manually.');
	return matches[0];
}

function filename(metadata) {
	const title = metadata.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 85).replace(/[. ]+$/, '') || 'Paper';
	return `${metadata.year ?? 'undated'} ${title}.md`;
}

function folderArchiveName(metadata, id) {
	const published = metadata.year != null ? String(metadata.year) : metadata.publication_date;
	return paperFolderName(metadata.title, { published, doi: metadata.doi }, id);
}

const BIBTEX_STOP_WORDS = new Set(['a', 'an', 'the', 'on', 'of', 'in', 'for', 'to', 'with', 'and']);
const BIBTEX_PROSE_ESCAPES = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '%': '\\%', '&': '\\&', '#': '\\#', _: '\\_', $: '\\$', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const escapeBibtexProse = value => String(value).replace(/[\\{}%&#_$~^]/g, ch => BIBTEX_PROSE_ESCAPES[ch] ?? ch);
const escapeBibtexVerbatim = value => String(value).replace(/[{}]/g, ch => (ch === '{' ? '\\{' : '\\}'));
const asciiSlug = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function formatCitationBib(metadata) {
	const authors = Array.isArray(metadata.authors) ? metadata.authors.filter(Boolean) : [];
	const firstAuthor = authors[0]?.trim() ?? '';
	const surname = !firstAuthor ? '' : firstAuthor.includes(',') ? asciiSlug(firstAuthor.split(',')[0]) : asciiSlug(firstAuthor.split(/\s+/).at(-1));
	const titleWords = String(metadata.title ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
	const titleWord = titleWords.find(word => !BIBTEX_STOP_WORDS.has(word)) ?? titleWords[0] ?? '';
	const year = metadata.year ? String(metadata.year) : (metadata.publication_date?.match(/\b((?:1[0-9]|20)\d{2})\b/)?.[1] ?? '');
	const key = `${surname || 'paper'}${year}${titleWord}` || 'paper';
	const entryType = metadata.journal ? 'article' : 'misc';
	const lines = [`@${entryType}{${key},`, `  title = {${escapeBibtexProse(metadata.title || 'Untitled')}},`];
	if (authors.length) lines.push(`  author = {${authors.map(escapeBibtexProse).join(' and ')}},`);
	if (metadata.journal) lines.push(`  journal = {${escapeBibtexProse(metadata.journal)}},`);
	if (year) lines.push(`  year = {${escapeBibtexVerbatim(year)}},`);
	if (metadata.doi) lines.push(`  doi = {${escapeBibtexVerbatim(metadata.doi)}},`);
	if (metadata.source) lines.push(`  url = {${escapeBibtexVerbatim(metadata.source)}},`);
	lines.push('}');
	return lines.join('\n') + '\n';
}

function markdownImageSpan(image, destination) {
	const alt = (image.alt ?? '').replace(/[\\[\]]/g, '\\$&').replace(/\r?\n/g, ' ');
	const title = image.title ? ` "${image.title.replace(/[\\"]/g, '\\$&').replace(/\r?\n/g, ' ')}"` : '';
	return `![${alt}](<${destination}>${title})`;
}

function prepareFolderPayload(paper) {
	const usedNames = new Set();
	const mappedByRelative = new Map();
	const attachments = [];
	for (const attachment of paper.attachments) {
		const rawBase = path.basename(decodeURIComponent(attachment.relative)) || 'image';
		const ext = path.extname(rawBase);
		const stem = ext ? rawBase.slice(0, -ext.length) : rawBase;
		let candidate = rawBase;
		let counter = 2;
		while (usedNames.has(candidate.toLowerCase())) candidate = `${stem}-${counter++}${ext}`;
		usedNames.add(candidate.toLowerCase());
		const diskRelative = `images/${candidate}`;
		const urlRelative = `images/${encodeURIComponent(candidate)}`;
		mappedByRelative.set(attachment.relative, urlRelative);
		attachments.push({ source: attachment.source, relative: diskRelative, urlRelative, content: attachment.content });
	}
	let markdown = paper.markdown;
	const replacements = [];
	for (const image of collectImages(markdown)) {
		const mapped = mappedByRelative.get(image.url);
		if (!mapped) continue;
		replacements.push({ start: image.start, end: image.end, text: image.format === 'html' ? `src="${mapped}"` : markdownImageSpan(image, mapped) });
		if (image.remove) replacements.push({ ...image.remove, text: '' });
	}
	for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
		markdown = markdown.slice(0, replacement.start) + replacement.text + markdown.slice(replacement.end);
	}
	return { markdown, attachments, mappedByRelative };
}

async function archiveIntegrity(paper, payload) {
	const inventory = paper.integrity;
	if (!inventory) return;
	const files = inventory.files.map(file => ({
		...file, path: payload ? payload.mappedByRelative.get(file.path) ?? 'images/' + path.basename(file.path) : file.path,
	}));
	return createIntegrity(inventory.source, inventory.quality, inventory.content, payload?.markdown ?? paper.markdown, files);
}

async function prepare(input, options) {
	const bytes = await regularBytes(input);
	const markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	const reportPath = `${input}.report.json`;
	const report = await jsonFile(reportPath);
	if (report.status !== 'passed-checks' || !report.outputWritten || path.resolve(report.output ?? '') !== input) throw new Error('Input is not the accepted output named in its paper report.');
	const artifacts = path.resolve(report.artifactDirectory ?? '');
	if (!within(`${input}.runs`, artifacts) || artifacts === `${input}.runs`) throw new Error('Conversion artifact directory escapes this paper.');
	if (!(await regularBytes(path.join(artifacts, 'accepted.md'))).equals(bytes)) throw new Error('Markdown differs from its accepted snapshot; refusing to archive an unverified edit.');
	const attempt = report.attempts?.findLast(item => item.status === 'passed-checks' && item.quality?.passed);
	if (!attempt?.html || !within(artifacts, path.resolve(attempt.html))) throw new Error('No bounded successful source capture.');
	const expectedSource = options.expectedSources?.[input];
	if (expectedSource) {
		const knownSources = [report.requestedUrl, report.contentUrl, report.url, attempt.url, attempt.contentUrl].filter(Boolean).map(canonicalUrl);
		if (!knownSources.includes(canonicalUrl(expectedSource))) throw archiveError('source-mismatch', 'Saved output belongs to a different source URL. Choose a new conversion output location or intentionally reconvert it.');
	}
	const html = new TextDecoder('utf-8', { fatal: true }).decode(await regularBytes(attempt.html));
	const sourceUrl = attempt.contentUrl || report.contentUrl || report.url;
	const requirements = archiveRequirements(report.checks, options.checks);
	const page = inspectHtml(html, sourceUrl);
	page.preview ||= attempt.capture?.status === 'subscription-preview';
	const requirePassing = (quality, stage) => {
		if (quality.passed) return;
		const code = ['paper-identity', 'figure-captions', 'source-sections', 'formula-preservation'].find(reason => quality.reasons.includes(reason)) ?? 'content-check';
		throw archiveError(code, `Saved ${stage} does not pass current checks. Inspect the retained source and quality diagnostics before reconverting.`, { quality, stage });
	};
	// Recheck both artifacts even for legacy reports and standalone/dry-run calls.
	// A prior passing flag never certifies the source, extraction or final template.
	const outputQuality = assessPaper(html, markdown, sourceUrl, requirements, page);
	requirePassing(outputQuality, 'output');
	if (!attempt.markdown || !within(artifacts, path.resolve(attempt.markdown))) throw new Error('No bounded extracted Markdown for current content checks.');
	const extracted = new TextDecoder('utf-8', { fatal: true }).decode(await regularBytes(attempt.markdown));
	const extractionQuality = assessPaper(html, extracted, sourceUrl, requirements, page);
	requirePassing(extractionQuality, 'extraction');
	const content = inspectContent(parseHTML(html).document, sourceUrl, markdown, outputQuality);
	const quality = withContentCoverage(withOutputQuality(extractionQuality, outputQuality), content);
	if (report.integrity) report.integrity.content = content;
	const { figureCaptions, sourceSections, paperIdentity } = outputQuality;
	const metadata = paperMetadata(html, { url: sourceUrl,
		capturedAt: report.capturedAt || attempt.capture?.capturedAt, convertedAt: report.finishedAt });
	let requestedUrl;
	if (report.requestedUrl) {
		try {
			const normalizedRequested = canonicalUrl(report.requestedUrl);
			if (normalizedRequested !== metadata.source) requestedUrl = normalizedRequested;
		} catch { /* Ignore invalid requested URL in legacy reports. */ }
	}
	const { properties, body } = splitFrontmatter(markdown);
	if (properties.doi && normalizeDoi(properties.doi) !== metadata.doi) throw new Error('Markdown DOI conflicts with captured article metadata.');
	if (properties.source && canonicalUrl(properties.source) !== metadata.source) throw new Error('Markdown source conflicts with captured article metadata.');
	const images = collectImages(markdown);
	if (images.length && (!report.assets || report.assets.status !== 'complete' || report.assets.failed)) throw archiveError('incomplete-assets', 'Paper has unresolved images. Convert with --download-assets before archiving.');
	const attachments = [];
	const seen = new Set();
	let size = 0;
	for (const image of images) {
		if (!image.url || /^[a-z][a-z0-9+.-]*:|^[/\\]|[?#]/i.test(image.url)) throw archiveError('incomplete-assets', 'Image must use a local relative path.');
		const relative = decodeURIComponent(image.url);
		const source = path.resolve(path.dirname(input), relative);
		if (!within(path.dirname(input), source) || relative.split(/[\\/]/).includes('..')) throw new Error('Image path escapes the paper directory.');
		const asset = report.assets.items.find(item => item.status === 'downloaded' && item.relativePath === image.url && path.resolve(item.file) === source);
		if (!asset) throw new Error('Image is not a recorded downloaded attachment.');
		if (seen.has(source)) continue;
		seen.add(source);
		const companions = imageAttachments(asset);
		// A TIFF that failed at capture may have been recovered since then.
		// Use only the exact companion path derived from the embedded image.
		if (asset.original?.status === 'failed' && report.integrity) {
			const pair = asset.relativePath.replace(/\.(png|jpg|gif|webp|avif)$/, '.tif');
			const record = report.integrity.files.find(f => f.path === pair && f.kind === 'tiff');
			const file = path.resolve(path.dirname(input), decodeURIComponent(pair));
			const entry = record && await info(file);
			if (entry && pair !== asset.relativePath) {
				companions.push({ tiff: true, asset: { file, relativePath: pair, bytes: entry.size, contentType: 'image/tiff' } });
			}
		}
		for (const { asset: file, tiff } of companions) {
			const fileRelative = decodeURIComponent(file.relativePath);
			const fileSource = path.resolve(path.dirname(input), fileRelative);
			if (path.resolve(file.file) !== fileSource || !within(path.dirname(input), fileSource)) throw new Error('Invalid attachment path.');
			const content = await regularBytes(fileSource, 20 * 1024 * 1024);
			if (content.length !== file.bytes) throw new Error('Attachment size differs from the conversion report.');
			const expected = report.integrity?.files.find(item => item.path === file.relativePath)?.sha256;
			if (expected && createHash('sha256').update(content).digest('hex') !== expected) throw new Error('Attachment checksum differs from the conversion report.');
			imageExtension(content, file.contentType, { tiff });
			if (tiff && !expected) {
				const record = report.integrity?.files.find(item => item.path === file.relativePath);
				if (record) Object.assign(record, { size: content.length, sha256: createHash('sha256').update(content).digest('hex') });
			}
			size += content.length;
			if (size > 100 * 1024 * 1024 || attachments.length >= 200) throw new Error('Attachment set exceeds archive limits.');
			attachments.push({ source: fileSource, relative: fileRelative, content });
		}
	}
	// Hashing here names the DOI/URL identity, not the paper or its attachments.
	const id = createHash('sha256').update(metadata.identity).digest('hex').slice(0, 16);
	const merged = { ...properties, ...metadata, paper_clipper_id: id, archive_status: 'clipped-source' };
	return { integrity: report.integrity, input, reportPath, metadata, ...(requestedUrl ? { requestedUrl } : {}), figureCaptions, sourceSections, paperIdentity, quality, requirements, id, name: filename(metadata), attachments, originalBytes: bytes,
		markdown: `---\n${stringify(merged, { lineWidth: 0 })}---\n${body}` };
}

export async function archivePapers(options) {
	const layout = options.layout ?? 'vault';
	await validateVaultDestination({ ...options, layout });
	const inputs = await inputsIn(options.inputs);
	if (inputs.some(input => within(options.vault, input))) throw new Error('Source papers must be outside the destination Vault.');
	const stateDir = path.join(options.vault, '.paper-clipper');
	await plainDirectories(stateDir);
	const report = { schemaVersion: 1, dryRun: options.dryRun, layout, vault: options.vault, papersDir: options.papersDir,
		startedAt: new Date().toISOString(), counts: { planned: 0, archived: 0, duplicate: 0, failed: 0 }, items: [] };
	let lock;
	let reportPath;
	const lockPath = path.join(stateDir, 'archive.lock');
	try {
		if (!options.dryRun) {
			await mkdir(stateDir, { recursive: true });
			try { lock = await open(lockPath, 'wx'); } catch (error) {
				if (error.code === 'EEXIST') throw new Error('Vault archive lock exists. Another import may be running; inspect before manually removing the single stale lock file.');
				throw error;
			}
			await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: report.startedAt }));
			await plainDirectories(path.join(stateDir, 'runs'));
			await mkdir(path.join(stateDir, 'runs'), { recursive: true });
			reportPath = path.join(await mkdtemp(path.join(stateDir, 'runs', 'run-')), 'report.json');
		}
		const notes = layout === 'folder' ? await existingFolderArchives(options.papersDir) : await existingNotes(options.vault);
		for (const input of inputs) {
			const item = { input, status: 'failed' };
			try {
				const paper = await prepare(input, options);
				item.metadata = paper.metadata;
				item.figureCaptions = paper.figureCaptions;
				item.sourceSections = paper.sourceSections;
				item.quality = paper.quality;
				item.checks = paper.requirements;
				if (paper.paperIdentity) item.paperIdentity = paper.paperIdentity;
				item.attachments = paper.attachments.length;
				const found = duplicate(paper.metadata, notes);
				if (found) {
					item.status = 'duplicate'; item.output = found.file;
				} else if (layout === 'folder') {
					const folderName = folderArchiveName(paper.metadata, paper.id);
					const destination = path.join(options.papersDir, folderName);
					item.output = path.join(destination, 'paper.md');
					if (await info(destination)) throw new Error('Destination already exists without a matching archive; refusing to replace it.');
					if (!options.dryRun) {
						const payload = prepareFolderPayload(paper);
						await plainDirectories(options.papersDir);
						await mkdir(options.papersDir, { recursive: true });
						await plainDirectories(path.join(stateDir, 'staging'));
						await mkdir(path.join(stateDir, 'staging'), { recursive: true });
						const staging = await mkdtemp(path.join(stateDir, 'staging', 'paper-'));
						item.staging = staging;
						await mkdir(path.join(staging, 'images'), { recursive: true });
						for (const attachment of payload.attachments) {
							const target = path.resolve(staging, attachment.relative);
							if (!within(staging, target)) throw new Error('Attachment escapes staging directory.');
							await mkdir(path.dirname(target), { recursive: true });
							await writeFile(target, attachment.content, { flag: 'wx' });
						}
						const archivedAt = new Date().toISOString();
						await writeFile(path.join(staging, 'paper.md'), payload.markdown, { flag: 'wx' });
						await writeFile(path.join(staging, 'citation.bib'), formatCitationBib(paper.metadata), { flag: 'wx' });
						const integrity = await archiveIntegrity(paper, payload);
						if (integrity) await writeFile(path.join(staging, 'integrity.html'), integrityHtml(integrity), { flag: 'wx' });
						await writeFile(path.join(staging, 'checks.json'), JSON.stringify({
							schemaVersion: 1, source: 'cli-archive', metadata: paper.metadata, ...(paper.requestedUrl ? { requestedUrl: paper.requestedUrl } : {}), quality: paper.quality, checks: paper.requirements,
							integrity,
							originalInput: input, originalReport: paper.reportPath, archivedAt,
							attachments: payload.attachments.map(asset => ({ relativePath: asset.relative, bytes: asset.content.length })),
						}, null, 2) + '\n', { flag: 'wx' });
						await writeFile(path.join(staging, 'translation.json'), JSON.stringify({
							schemaVersion: 1, id: randomUUID(), doi: paper.metadata.doi, title: paper.metadata.title,
							published: paper.metadata.publication_date ?? (paper.metadata.year ? String(paper.metadata.year) : null),
							sourceUrl: paper.metadata.source, sourceFile: 'paper.md', translationFile: 'paper.zh-CN.md',
							sourceVersion: { algorithm: 'sha256', value: createHash('sha256').update(payload.markdown, 'utf8').digest('hex') },
							createdAt: archivedAt, status: 'not-started', model: null, completedSections: [], archiveStatus: 'complete',
							acquisition: {
								method: 'cli-archive', completeness: paper.quality.completeness.status,
								preservation: integrity?.status === 'attention' ? 'attention-required' : paper.quality.preservation.status,
								coverage: paper.quality.coverage.status,
								images: payload.attachments.length, checksFile: 'checks.json',
							},
							translationChecks: 'not-run', humanReview: 'not-reviewed',
						}, null, 2) + '\n', { flag: 'wx' });
						if (await info(destination)) throw new Error('Destination appeared during archiving; refusing to replace it.');
						await rename(staging, destination);
						delete item.staging;
					}
					item.status = options.dryRun ? 'planned' : 'archived';
					notes.push({ file: item.output, doi: paper.metadata.doi, sources: [paper.metadata.source], title: paper.metadata.title });
				} else {
					const destination = path.join(options.papersDir, `p-${paper.id}`);
					item.output = path.join(destination, paper.name);
					if (await info(destination)) throw new Error('Destination already exists without a matching note; refusing to replace it.');
					if (!options.dryRun) {
						await plainDirectories(options.papersDir);
						await mkdir(options.papersDir, { recursive: true });
						await plainDirectories(path.join(stateDir, 'staging'));
						await mkdir(path.join(stateDir, 'staging'), { recursive: true });
						const staging = await mkdtemp(path.join(stateDir, 'staging', 'paper-'));
						item.staging = staging;
						for (const attachment of paper.attachments) {
							const target = path.resolve(staging, attachment.relative);
							if (!within(staging, target)) throw new Error('Attachment escapes staging directory.');
							await mkdir(path.dirname(target), { recursive: true });
							await writeFile(target, attachment.content, { flag: 'wx' });
						}
						await writeFile(path.join(staging, paper.name), paper.markdown, { flag: 'wx' });
						await writeFile(path.join(staging, 'paper.json'), JSON.stringify({ schemaVersion: 1, metadata: paper.metadata,
							quality: paper.quality, checks: paper.requirements,
							integrity: await archiveIntegrity(paper),
							originalInput: input, originalReport: paper.reportPath, archivedAt: new Date().toISOString(),
							note: paper.name, attachments: paper.attachments.map(asset => ({ relativePath: asset.relative, bytes: asset.content.length })) }, null, 2) + '\n', { flag: 'wx' });
						if (await info(destination)) throw new Error('Destination appeared during archiving; refusing to replace it.');
						await rename(staging, destination);
						delete item.staging;
					}
					item.status = options.dryRun ? 'planned' : 'archived';
					notes.push({ file: item.output, doi: paper.metadata.doi, sources: [paper.metadata.source], title: paper.metadata.title });
				}
			} catch (error) {
				item.error = error.message;
				if (error.code) item.code = error.code;
				if (error.quality) item.quality = error.quality;
				if (error.stage) item.stage = error.stage;
			}
			report.items.push(item);
			report.counts[item.status]++;
			if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
		}
		if (!inputs.length) report.error = 'No paper report/Markdown pairs found at the top level.';
		report.exitCode = report.error || report.counts.failed ? 1 : 0;
		report.finishedAt = new Date().toISOString();
		if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
		return { exitCode: report.exitCode, report, reportPath };
	} finally {
		if (lock) {
			await lock.close();
			// Delete only this invocation's one explicitly owned lock file.
			await unlink(lockPath);
		}
	}
}

export async function main(args = process.argv.slice(2)) {
	const options = parseOptions(args);
	if (options.help) { console.log(usage); return 0; }
	const result = await archivePapers(options);
	if (options.json) console.log(JSON.stringify(result, null, 2));
	else {
		for (const item of result.report.items) {
			console.log(`[${item.status}] ${item.metadata?.title || item.input}`);
			if (item.output) console.log(`  ${item.output}`);
			if (item.error) console.log(`  ${item.error}`);
			console.log(`  ${qualitySummary(item.quality)}`);
			if (item.metadata?.metadata_gaps.length) console.log(`  Metadata gaps: ${item.metadata.metadata_gaps.join(', ')}`);
		}
		console.log(`Summary: ${Object.entries(result.report.counts).map(([key, value]) => `${key}=${value}`).join(', ')}`);
		if (result.report.error) console.log(result.report.error);
		if (result.reportPath) console.log(`Report: ${result.reportPath}`);
		if (options.dryRun) console.log('Dry run only: no files or directories were created.');
	}
	return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
