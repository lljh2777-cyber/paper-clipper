import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { archivePapers, parseOptions, splitFrontmatter } from './archive-papers.mjs';
import { imageRecord, createIntegrity } from '../src/utils/paper-integrity.mjs';
import { canonicalUrl, normalizeDoi, paperMetadata } from './paper-metadata.mjs';
import { container, token } from './fixtures/mathjax.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDXsAAAAASUVORK5CYII=', 'base64');
let directory;
before(async () => {
	await mkdir(path.join(root, 'output/browser-fetch/tests'), { recursive: true });
	directory = await mkdtemp(path.join(root, 'output/browser-fetch/tests/vault-'));
});

const html = (doi = '10.1234/example', title = 'Original Paper Title') => `<html><head><meta name="citation_title" content="${title}">
<meta name="citation_author" content="Alice Example"><meta name="citation_author" content="Bob Example">
<meta name="citation_publication_date" content="2024/02/03"><meta name="citation_journal_title" content="Test Journal">
${doi ? `<meta name="citation_doi" content="${doi}"><meta name="dc.identifier" content="doi:${doi}">` : ''}
</head><body><h1>${title}</h1><h2>Results</h2><p>References may cite 10.5555/not-this-paper.</p></body></html>`;

async function fixture(name, { doi = '10.1234/example', url = 'https://publisher.example/article', title = 'Original Paper Title', images = true } = {}) {
	const inputDir = path.join(directory, name, 'input');
	await mkdir(inputDir, { recursive: true });
	const input = path.join(inputDir, 'paper.md');
	const artifacts = path.join(`${input}.runs`, 'run-fixture');
	await mkdir(artifacts, { recursive: true });
	const body = `## Results\n\nKeep prose, $x_i + \\alpha$, and [citations](https://example.com/reference).\n\n${'Synthetic observations remain reproducible across independent samples. '.repeat(150)}\n\n## Methods\n\nOriginal methods.\n${images ? '\n![Figure](<images/image.png> "caption")\n' : ''}`;
	const markdown = `---\ntitle: "Original template title"\nsource: "${url}"\ntags: [reading, paper]\ncustom:\n  rating: 3\n---\n${body}`;
	await writeFile(input, markdown);
	await writeFile(path.join(artifacts, 'accepted.md'), markdown);
	await writeFile(path.join(artifacts, 'file.html'), html(doi, title));
	await writeFile(path.join(artifacts, 'file.md'), markdown);
	const report = { output: input, artifactDirectory: artifacts, status: 'passed-checks', outputWritten: true,
		finishedAt: '2026-10-08T00:00:00.000Z', attempts: [{ status: 'passed-checks', quality: { passed: true },
			contentUrl: url, html: path.join(artifacts, 'file.html'), markdown: path.join(artifacts, 'file.md'), capture: { capturedAt: '2026-10-07T12:44:00.000Z' } }] };
	if (images) {
		await mkdir(path.join(inputDir, 'images'));
		const file = path.join(inputDir, 'images/image.png');
		await writeFile(file, png);
		report.assets = { status: 'complete', failed: 0, items: [{ status: 'downloaded', file, relativePath: 'images/image.png', bytes: png.length, contentType: 'image/png' }] };
	}
	await writeFile(`${input}.report.json`, JSON.stringify(report));
	const vault = path.join(directory, name, 'Vault');
	return { input, inputDir, artifacts, body, markdown, report, vault, options: extra => parseOptions([input, '--vault', vault, ...extra ?? []]) };
}

test('publisher metadata preserves original title/authors and records missing fields instead of guessing from references', () => {
	const metadata = paperMetadata(html('10.1234/ABC'), { url: 'https://publisher.example/article?utm_source=x#refs' });
	assert.equal(metadata.title, 'Original Paper Title');
	assert.deepEqual(metadata.authors, ['Alice Example', 'Bob Example']);
	assert.equal(metadata.year, 2024);
	assert.equal(metadata.doi, '10.1234/abc');
	assert.equal(metadata.source, 'https://publisher.example/article');
	assert.equal(metadata.captured_at, null);
	assert.ok(metadata.metadata_gaps.includes('captured_at'));
	assert.equal(paperMetadata(html(null), { url: metadata.source }).doi, null);
	assert.throws(() => paperMetadata(html().replace('</head>', '<meta name="citation_doi" content="10.1234/other"></head>'), { url: metadata.source }), /Conflicting/);
	assert.throws(() => paperMetadata(html(), { url: 'https://doi.org/10.1234/other' }), /conflicts/);
});

test('normalizes DOI and source identity conservatively', () => {
	assert.equal(normalizeDoi(' DOI:10.1234/ABC '), '10.1234/abc');
	assert.equal(normalizeDoi('https://doi.org/10.1234%2FABC'), '10.1234/abc');
	assert.throws(() => normalizeDoi('https://example.com/10.1234/a'));
	assert.throws(() => normalizeDoi('10.1/wrong'));
	assert.equal(canonicalUrl('https://EXAMPLE.com:443/article?z=1&id=a&utm_source=test#fig1'), 'https://example.com/article?id=a&z=1');
	assert.notEqual(canonicalUrl('https://example.com/article?id=a'), canonicalUrl('https://example.com/article?id=b'));
});

test('argument and YAML validation reject unsafe directories, ambiguous mappings and overwrite flags', () => {
	assert.deepEqual(parseOptions(['--help']), { help: true });
	for (const args of [[], ['paper.md'], ['paper.md', '--vault', ''], ['paper.md', '--vault', 'vault', '--papers-dir', '../outside'],
		['paper.md', '--vault', 'vault', '--papers-dir', '.obsidian'], ['paper.md', '--vault', 'vault', '--papers-dir', 'Papers/..'],
		['paper.md', '--vault', 'vault', '--papers-dir', 'Papers:stream'], ['paper.md', '--vault', 'vault', '--overwrite']]) assert.throws(() => parseOptions(args));
	assert.throws(() => splitFrontmatter('---\ndoi: one\ndoi: two\n---\nbody'), /Invalid YAML/);
	assert.throws(() => splitFrontmatter('---\n- item\n---\nbody'), /mapping/);
	assert.equal(splitFrontmatter('plain body').body, 'plain body');
});

test('dry-run validates and plans without creating a Vault or touching source files', async () => {
	const f = await fixture('dry-run');
	const previous = await stat(f.input);
	const result = await archivePapers(f.options(['--dry-run']));
	assert.equal(result.exitCode, 0);
	assert.equal(result.report.counts.planned, 1);
	assert.equal(result.reportPath, undefined);
	await assert.rejects(stat(f.vault), { code: 'ENOENT' });
	assert.equal((await stat(f.input)).mtimeMs, previous.mtimeMs);
	assert.equal(await readFile(f.input, 'utf8'), f.markdown);
});

test('standalone archive and dry run recompute source sections for old reports', async () => {
	const f = await fixture('source-sections', { images: false, url: 'https://www.nature.com/articles/test' });
	const section = (body) => `<article class="c-article-body"><div class="main-content"><section data-title="Methods"><div><h2 class="c-article-section__title">Methods</h2><div class="c-article-section__content">${body}</div></div></section></div></article>`;
	await writeFile(path.join(f.artifacts, 'file.html'), html().replace('</body>', section('<p>Original methods.</p><p>Source paragraph missing in old output.</p>') + '</body>'));
	for (const flags of [['--dry-run'], []]) {
		const result = await archivePapers(f.options(flags));
		assert.equal(result.exitCode, 1);
		assert.equal(result.report.items[0].code, 'source-sections');
		assert.equal(result.report.items[0].quality.sourceSections.checkedParagraphs, 2);
		assert.equal(result.report.items[0].quality.sourceSections.matchedParagraphs, 1);
		await assert.rejects(stat(path.join(f.vault, 'Papers')), { code: 'ENOENT' });
		assert.equal(await readFile(f.input, 'utf8'), f.markdown);
	}
	await writeFile(path.join(f.artifacts, 'file.html'), html().replace('</body>', section('<p>Original methods.</p>') + '</body>'));
	const accepted = await archivePapers(f.options(['--dry-run']));
	assert.equal(accepted.exitCode, 0);
	assert.equal(accepted.report.items[0].sourceSections.status, 'passed');
});

test('legacy cached output is rechecked for missing formulas before standalone Vault archival', async () => {
	const f = await fixture('legacy-formulas', { images: false });
	await writeFile(path.join(f.artifacts, 'file.html'), html().replace('</body>', `<p>Measured ${container(token('z'))}.</p></body>`));
	for (const flags of [['--dry-run'], []]) {
		const result = await archivePapers(f.options(flags));
		assert.equal(result.exitCode, 1);
		assert.equal(result.report.items[0].code, 'formula-preservation');
		assert.equal(result.report.items[0].quality.formulaPreservation.expected, 1);
		await assert.rejects(stat(path.join(f.vault, 'Papers')), { code: 'ENOENT' });
		assert.equal(await readFile(f.input, 'utf8'), f.markdown);
	}
	const complete = f.markdown + '\nMeasured $z$.\n';
	for (const file of [f.input, path.join(f.artifacts, 'accepted.md')]) await writeFile(file, complete);
	const extractionMissing = await archivePapers(f.options(['--dry-run']));
	assert.equal(extractionMissing.report.items[0].stage, 'extraction');
	await writeFile(path.join(f.artifacts, 'file.md'), complete);
	assert.equal((await archivePapers(f.options(['--dry-run']))).exitCode, 0);
});

test('standalone archive rechecks Nature legends in old accepted snapshots before deduplication, including dry run', async () => {
	for (const [name, legend] of [['missing', ''], ['shortened', 'Detailed.'], ['complete', 'Detailed panel description.']]) {
		const f = await fixture(`nature-caption-${name}`, { url: 'https://www.nature.com/articles/fixture' });
		const source = html().replace('</body>', '<figure><figcaption>Fig. 1: Overview.</figcaption><img src="/figure.png"><div class="c-article-section__figure-description" id="figure-1-desc"><p>Detailed panel description.</p></div></figure></body>');
		const markdown = f.markdown + `\nFig. 1: Overview.\n\n${legend}\n`;
		await writeFile(path.join(f.artifacts, 'file.html'), source);
		await writeFile(f.input, markdown);
		await writeFile(path.join(f.artifacts, 'accepted.md'), markdown);
		await writeFile(path.join(f.artifacts, 'file.md'), markdown);
		const dry = await archivePapers(f.options(['--dry-run']));
		assert.equal(dry.exitCode, name === 'complete' ? 0 : 1);
		await assert.rejects(stat(f.vault), { code: 'ENOENT' });
		if (name === 'complete') {
			assert.equal(dry.report.items[0].figureCaptions.status, 'passed');
			assert.equal(dry.report.items[0].figureCaptions.matched, 1);
			assert.equal((await archivePapers(f.options())).report.counts.archived, 1);
		} else {
			await mkdir(f.vault, { recursive: true });
			const existing = path.join(f.vault, 'existing.md');
			const annotation = '---\ndoi: 10.1234/example\n---\nKeep user annotations.\n';
			await writeFile(existing, annotation);
			const result = await archivePapers(f.options());
			assert.equal(result.report.counts.duplicate, 0);
			assert.equal(result.report.items[0].code, 'figure-captions');
			assert.equal(result.report.items[0].quality.figureCaptions.figures[0].title, 'Fig. 1: Overview.');
			assert.equal(await readFile(existing, 'utf8'), annotation);
			await assert.rejects(stat(path.join(f.vault, 'Papers')), { code: 'ENOENT' });
		}
		assert.equal(await readFile(f.input, 'utf8'), markdown);
	}
});

test('archive preserves custom metadata, exact body and image bytes; repeat preserves user annotations', async () => {
	const f = await fixture('archive');
	const result = await archivePapers(f.options());
	assert.equal(result.exitCode, 0);
	assert.equal(result.report.counts.archived, 1);
	assert.equal(result.report.items[0].quality.completeness.status, 'passed-heuristics');
	assert.equal(result.report.items[0].quality.preservation.status, 'unverified');
	assert.equal(result.report.items[0].quality.coverage.status, 'heuristic-only');
	const output = result.report.items[0].output;
	const archived = await readFile(output, 'utf8');
	const note = splitFrontmatter(archived);
	assert.equal(note.body, f.body);
	assert.equal(note.properties.title, 'Original Paper Title');
	assert.deepEqual(note.properties.tags, ['reading', 'paper']);
	assert.deepEqual(note.properties.custom, { rating: 3 });
	assert.equal(note.properties.captured_at, '2026-10-07T12:44:00.000Z');
	assert.deepEqual(await readFile(path.join(path.dirname(output), 'images/image.png')), png);
	assert.equal(JSON.parse(await readFile(result.reportPath, 'utf8')).counts.archived, 1);
	const annotated = archived + '\n## My notes\n\nKeep my annotation.\n';
	await writeFile(output, annotated);
	const timestamp = (await stat(output)).mtimeMs;
	const repeated = await archivePapers(f.options());
	assert.equal(repeated.report.counts.duplicate, 1);
	assert.equal(await readFile(output, 'utf8'), annotated);
	assert.equal((await stat(output)).mtimeMs, timestamp);
	assert.equal((await readdir(path.join(f.vault, 'Papers'))).length, 1);
	await assert.rejects(stat(path.join(f.vault, '.paper-clipper/archive.lock')), { code: 'ENOENT' });
});

test('standalone legacy archives recheck source access and equations in both real and dry runs', async () => {
	for (const [kind, change, reason] of [
		['preview', text => text.replace('</body>', '<p>This is a preview of subscription content</p></body>'), 'subscription-preview'],
		['challenge', text => text.replace('<head>', '<head><title>Client Challenge</title>'), 'access-challenge'],
		['equations', text => text.replace('</body>', '<a class="ArticleReference" href="#e8">Eq. 8</a></body>'), 'unrendered-equations'],
	]) {
		const f = await fixture(`source-gate-${kind}`, { images: false, url: 'https://www.frontiersin.org/articles/synthetic/full' });
		await writeFile(path.join(f.artifacts, 'file.html'), change(html()));
		for (const flags of [['--dry-run'], []]) {
			const result = await archivePapers(f.options(flags));
			assert.equal(result.exitCode, 1);
			assert.equal(result.report.items[0].stage, 'output');
			assert.ok(result.report.items[0].quality.reasons.includes(reason));
			assert.equal(result.report.items[0].quality.completeness.status, 'failed');
			await assert.rejects(stat(path.join(f.vault, 'Papers')), { code: 'ENOENT' });
			assert.equal(await readFile(f.input, 'utf8'), f.markdown);
		}
	}
});

test('standalone archive rejects lossy legacy templates and bad extraction independently', async () => {
	for (const stage of ['output', 'extraction']) {
		const f = await fixture(`body-gate-${stage}`, { images: false });
		if (stage === 'output') {
			await writeFile(f.input, '# Summary only');
			await writeFile(path.join(f.artifacts, 'accepted.md'), '# Summary only');
		} else await writeFile(path.join(f.artifacts, 'file.md'), '## Results\n\n## Methods\n\n## Funding\n\n' + 'Grant '.repeat(1200));
		const result = await archivePapers(f.options(['--dry-run']));
		assert.equal(result.exitCode, 1);
		assert.equal(result.report.items[0].stage, stage);
		assert.ok(result.report.items[0].quality.reasons.includes('too-short'));
		assert.equal(result.report.items[0].quality.mainBodyWords, 0);
		await assert.rejects(stat(f.vault), { code: 'ENOENT' });
	}
});

test('archive retains saved stronger checks and expected DOI even when current requests are weaker', async () => {
	const f = await fixture('saved-requirements', { images: false });
	f.report.checks = { minWords: 2000, requiredSections: ['Discussion'], expectedDoi: '10.1234/other' };
	await writeFile(`${f.input}.report.json`, JSON.stringify(f.report));
	const result = await archivePapers({ ...f.options(['--dry-run']), checks: { minWords: 100, requiredSections: [] } });
	assert.equal(result.exitCode, 1);
	assert.equal(result.report.items[0].quality.paperIdentity.status, 'failed');
	for (const reason of ['paper-identity', 'too-short', 'missing-section:Discussion']) assert.ok(result.report.items[0].quality.reasons.includes(reason));
	await assert.rejects(stat(f.vault), { code: 'ENOENT' });
});

test('DOI deduplication finds manually written notes elsewhere in the Vault even with a different source URL', async () => {
	const f = await fixture('manual');
	await mkdir(path.join(f.vault, 'Reading'), { recursive: true });
	const manual = path.join(f.vault, 'Reading', 'renamed.md');
	const text = '---\ntitle: A hand-edited title\ndoi: https://doi.org/10.1234/EXAMPLE\nsource: https://another.example/paper\n---\nPersonal notes.\n';
	await writeFile(manual, text);
	const result = await archivePapers(f.options());
	assert.equal(result.report.counts.duplicate, 1);
	assert.equal(result.report.items[0].output, manual);
	assert.equal(await readFile(manual, 'utf8'), text);
	await assert.rejects(stat(path.join(f.vault, 'Papers')), { code: 'ENOENT' });
});

test('canonical URL fallback skips unknown DOI while different DOIs on the same URL produce a conflict', async () => {
	const f = await fixture('url-fallback', { doi: null, url: 'https://publisher.example/article?id=123&utm_medium=mail#fig1' });
	await mkdir(f.vault, { recursive: true });
	await writeFile(path.join(f.vault, 'existing.md'), '---\nsource: https://publisher.example/article?id=123\n---\nExisting.');
	assert.equal((await archivePapers(f.options())).report.counts.duplicate, 1);
	const conflict = await fixture('url-conflict');
	await mkdir(conflict.vault, { recursive: true });
	await writeFile(path.join(conflict.vault, 'existing.md'), '---\ndoi: 10.1234/different\nsource: https://publisher.example/article\n---\nExisting.');
	const result = await archivePapers(conflict.options());
	assert.equal(result.exitCode, 1);
	assert.match(result.report.items[0].error, /different DOI/);
});

test('different DOI papers with the same title remain separate and a repeated batch input is planned only once', async () => {
	const first = await fixture('same-title-one');
	const second = await fixture('same-title-two', { doi: '10.1234/second', url: 'https://publisher.example/second' });
	const duplicate = await fixture('same-doi', { doi: '10.1234/EXAMPLE', url: 'https://mirror.example/one' });
	const options = parseOptions([first.input, second.input, duplicate.input, '--vault', first.vault, '--dry-run']);
	const result = await archivePapers(options);
	assert.deepEqual(result.report.counts, { planned: 2, archived: 0, duplicate: 1, failed: 0 });
	assert.notEqual(result.report.items.find(item => item.input === first.input).output, result.report.items.find(item => item.input === second.input).output);
	await assert.rejects(stat(first.vault), { code: 'ENOENT' });
});

const tiffFixture = Buffer.from('SUkqAAgAAAAJAAABAwABAAAAAQAAAAEBAwABAAAAAQAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAAegAAABUBAwABAAAAAQAAABYBBAABAAAAAQAAABcBBAABAAAAAQAAAAAAAAAA', 'base64');

test('folder archive includes a TIFF recovered since clipping and binds the refreshed inventory to the localized note', async () => {
	const f = await fixture('restored-tiff');
	const source = f.report.attempts[0].contentUrl;
	f.report.assets.items[0].original = { status: 'failed' };
	f.report.integrity = await createIntegrity(source, 'hd-original', {}, f.markdown, [
		await imageRecord(source, 'images/image.png', undefined, png),
		await imageRecord(source, 'images/image.tif'),
	]);
	await writeFile(f.input + '.report.json', JSON.stringify(f.report));
	await writeFile(path.join(f.inputDir, 'images/image.tif'), tiffFixture, { flag: 'wx' });
	const saved = await archivePapers(f.options(['--archive-layout', 'folder']));
	assert.equal(saved.exitCode, 0);
	const dir = path.dirname(saved.report.items[0].output);
	const checks = JSON.parse(await readFile(path.join(dir, 'checks.json'), 'utf8'));
	const translation = JSON.parse(await readFile(path.join(dir, 'translation.json'), 'utf8'));
	assert.equal(checks.integrity.markdownSha256, translation.sourceVersion.value);
	assert.equal(checks.integrity.metrics.originals.matched, 1);
	assert.match(checks.integrity.files[1].sha256, /^[a-f0-9]{64}$/);
	assert.deepEqual(await readFile(path.join(dir, 'images/image.tif')), tiffFixture);
	assert.match(await readFile(path.join(dir, 'integrity.html'), 'utf8'), /image\.tif/);
});

test('Vault retains the matching TIFF alongside its embedded image and rejects an unrelated path', async () => {
	const f = await fixture('original-figure');
	const bytes = tiffFixture;
	const file = path.join(f.inputDir, 'images/image.tif');
	await writeFile(file, bytes);
	const original = { status: 'downloaded', file, relativePath: 'images/image.tif', bytes: bytes.length, contentType: 'image/tiff' };
	f.report.assets.items[0].original = { ...original, relativePath: 'images/other.tif' };
	await writeFile(f.input + '.report.json', JSON.stringify(f.report));
	const invalid = await archivePapers(f.options(['--dry-run']));
	assert.equal(invalid.exitCode, 1);
	assert.match(invalid.report.items[0].error, /TIFF companion path/);
	f.report.assets.items[0].original = original;
	await writeFile(f.input + '.report.json', JSON.stringify(f.report));
	const result = await archivePapers(f.options());
	assert.equal(result.exitCode, 0);
	const item = result.report.items[0];
	assert.equal(item.attachments, 2);
	assert.deepEqual(await readFile(path.join(path.dirname(item.output), original.relativePath)), bytes);
});

test('incomplete reports, modified Markdown, remote/partial/missing images are not archived', async () => {
	for (const kind of ['incomplete', 'edited', 'partial', 'remote', 'missing']) {
		const f = await fixture(`reject-${kind}`);
		if (kind === 'incomplete') f.report.status = 'incomplete';
		if (kind === 'edited') await writeFile(f.input, f.markdown + '\nchanged');
		if (kind === 'partial') f.report.assets.status = 'partial';
		if (kind === 'remote') {
			const changed = f.markdown.replace('images/image.png', 'https://images.example/image.png');
			await writeFile(f.input, changed);
			await writeFile(path.join(f.artifacts, 'accepted.md'), changed);
		}
		if (kind === 'missing') f.report.assets.items[0].relativePath = 'different.png';
		await writeFile(`${f.input}.report.json`, JSON.stringify(f.report));
		const result = await archivePapers(f.options());
		assert.equal(result.exitCode, 1, kind);
		assert.equal(result.report.counts.archived, 0, kind);
		await assert.rejects(stat(path.join(f.vault, 'Papers')), { code: 'ENOENT' });
	}
});

test('top-level discovery excludes unrelated Markdown and continues after one failed paper', async () => {
	const f = await fixture('discovery', { images: false });
	await writeFile(path.join(f.inputDir, 'summary.md'), '# Summary');
	await writeFile(path.join(f.inputDir, 'orphan.md.report.json'), '{}');
	const result = await archivePapers(parseOptions([f.inputDir, '--vault', f.vault]));
	assert.equal(result.report.counts.archived, 1);
	assert.equal(result.report.counts.failed, 1);
	assert.equal(result.report.items.length, 2);
});

test('occupied destination and another process lock are preserved', async () => {
	const f = await fixture('occupied');
	const planned = await archivePapers(f.options(['--dry-run']));
	const folder = path.dirname(planned.report.items[0].output);
	await mkdir(folder, { recursive: true });
	await writeFile(path.join(folder, 'keep.txt'), 'Keep');
	const result = await archivePapers(f.options());
	assert.equal(result.exitCode, 1);
	assert.equal(await readFile(path.join(folder, 'keep.txt'), 'utf8'), 'Keep');
	const lock = path.join(f.vault, '.paper-clipper/archive.lock');
	await writeFile(lock, 'Another import');
	await assert.rejects(archivePapers(f.options()), /lock exists/);
	assert.equal(await readFile(lock, 'utf8'), 'Another import');
});

test('directory links and artifact paths escaping the paper are refused', async () => {
	const f = await fixture('links');
	const other = path.join(directory, 'outside');
	await mkdir(other);
	await mkdir(f.vault);
	await symlink(other, path.join(f.vault, 'Papers'), process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(archivePapers(f.options()), /plain directory/);
	assert.deepEqual(await readdir(other), []);
	const escaped = await fixture('escaped-report');
	escaped.report.attempts[0].html = path.join(directory, 'outside.html');
	await writeFile(`${escaped.input}.report.json`, JSON.stringify(escaped.report));
	const result = await archivePapers(escaped.options(['--dry-run']));
	assert.equal(result.exitCode, 1);
	assert.match(result.report.items[0].error, /bounded successful source/);
});

test('folder archive layout writes YEAR_ShortTitle__SafeDOI bundle, deduplicates against translation.json with sibling translations, and never overwrites', async () => {
	assert.throws(() => parseOptions(['paper.md', '--vault', 'vault', '--archive-layout', 'invalid']));
	const f = await fixture('folder-layout');
	const result = await archivePapers(f.options(['--archive-layout', 'folder']));
	assert.equal(result.exitCode, 0);
	assert.equal(result.report.counts.archived, 1);
	const folderDir = path.dirname(result.report.items[0].output);
	assert.equal(path.dirname(folderDir), f.vault);
	assert.equal(path.basename(folderDir), '2024_Original_Paper_Title__10.1234_example');
	assert.equal(path.basename(result.report.items[0].output), 'paper.md');
	const paperMd = await readFile(path.join(folderDir, 'paper.md'), 'utf8');
	assert.match(paperMd, /!\[Figure\]\(<images\/image\.png> "caption"\)/);
	assert.equal((await readFile(path.join(folderDir, 'images/image.png'))).equals(png), true);
	const bib = await readFile(path.join(folderDir, 'citation.bib'), 'utf8');
	assert.match(bib, /@article\{example2024original,/);
	assert.match(bib, /doi = \{10\.1234\/example\},/);
	const checks = JSON.parse(await readFile(path.join(folderDir, 'checks.json'), 'utf8'));
	assert.equal(checks.source, 'cli-archive');
	assert.equal(checks.attachments[0].relativePath, 'images/image.png');
	const translation = JSON.parse(await readFile(path.join(folderDir, 'translation.json'), 'utf8'));
	assert.equal(translation.status, 'not-started');
	assert.equal(translation.doi, '10.1234/example');
	assert.equal(translation.acquisition.method, 'cli-archive');
	assert.equal(translation.acquisition.preservation, 'unverified');
	assert.equal(translation.acquisition.coverage, 'heuristic-only');

	// Sibling translation file inside the folder archive must not trigger multiple-note duplicate errors.
	const zhPath = path.join(folderDir, 'paper.zh-CN.md');
	await writeFile(zhPath, '---\ndoi: 10.1234/example\nsource: https://publisher.example/article\n---\n中文译文。\n');
	const again = await fixture('folder-layout-dup');
	const dupResult = await archivePapers(parseOptions([again.input, '--vault', f.vault, '--archive-layout', 'folder']));
	assert.equal(dupResult.exitCode, 0);
	assert.equal(dupResult.report.counts.duplicate, 1);
	assert.equal(await readFile(zhPath, 'utf8'), '---\ndoi: 10.1234/example\nsource: https://publisher.example/article\n---\n中文译文。\n');

	// Existing folder with an unrelated archive refuses replacement.
	const occupied = await fixture('folder-layout-occupied', { doi: '10.1234/occupied', url: 'https://publisher.example/occupied' });
	const occupiedDest = path.join(occupied.vault, '2024_Original_Paper_Title__10.1234_occupied');
	await mkdir(occupiedDest, { recursive: true });
	await writeFile(path.join(occupiedDest, 'keep.txt'), 'Keep');
	const occupiedResult = await archivePapers(occupied.options(['--archive-layout', 'folder']));
	assert.equal(occupiedResult.exitCode, 1);
	assert.equal(await readFile(path.join(occupiedDest, 'keep.txt'), 'utf8'), 'Keep');

	// Redirected requestedUrl is recorded in checks.json and deduplicated by DOI across old/new domains.
	const redirected = await fixture('folder-layout-redirected', { url: 'https://link.springer.com/article/10.1234/redirected', doi: '10.1234/redirected' });
	redirected.report.requestedUrl = 'https://genomebiology.biomedcentral.com/articles/10.1234/redirected?utm_source=chatgpt.com';
	await writeFile(`${redirected.input}.report.json`, JSON.stringify(redirected.report));
	const redirResult = await archivePapers(redirected.options(['--archive-layout', 'folder']));
	assert.equal(redirResult.exitCode, 0);
	const redirDir = path.dirname(redirResult.report.items[0].output);
	const redirChecks = JSON.parse(await readFile(path.join(redirDir, 'checks.json'), 'utf8'));
	assert.equal(redirChecks.requestedUrl, 'https://genomebiology.biomedcentral.com/articles/10.1234/redirected');
	const sameDoiOtherUrl = await fixture('folder-layout-redir-dup', { url: 'https://genomebiology.biomedcentral.com/articles/10.1234/redirected', doi: '10.1234/redirected' });
	const redirDup = await archivePapers(parseOptions([sameDoiOtherUrl.input, '--vault', redirected.vault, '--archive-layout', 'folder']));
	assert.equal(redirDup.report.counts.duplicate, 1);
});
