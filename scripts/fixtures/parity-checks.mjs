import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { parse } from 'yaml';
import { unzipSync } from 'fflate';
import { checkPaper } from '../check-paper.mjs';
import { bodyOnly } from '../../src/utils/markdown-images.mjs';
import { canonicalUrl, normalizeDoi } from '../../src/utils/paper-identity.mjs';
import { checkIntegrity, imagePath, readInventory } from '../../src/utils/paper-integrity.mjs';

export const sha256 = data => createHash('sha256').update(data).digest('hex');

// Only normalize destinations that exactly match a saved asset. Publishers
// sometimes wrap a figure in a link to that same image.
export function articleSignature(markdown, files) {
	const body = bodyOnly(markdown).trim().replaceAll('\r\n', '\n');
	const assets = new Map(files.map(f => [f.path, imagePath(f.path)[1]]));
	const images = files.filter(f => f.kind === 'display').map(f => assets.get(f.path));
	const links = [];
	const tree = fromMarkdown(body);
	function visit(node) {
		if (node.type === 'image' || node.type === 'link') {
			if (node.type === 'image') assert.ok(assets.has(node.url), 'Remote or untracked image in Markdown');
			if (assets.has(node.url)) node.url = assets.get(node.url);
			if (node.type === 'image') links.push(node.url);
		}
		node.children?.forEach(visit);
	}
	visit(tree);
	assert.deepEqual([...links].sort(), images.sort(), 'Duplicate or unreferenced figure');
	assert.doesNotMatch(body, /figure-inline-download|article\/figure\/image\?|Click for larger image/i, 'PLOS viewer control in article');
	const normalized = JSON.stringify(tree, (key, value) => key === 'position' ? undefined : value);
	return {
		bodySha256: sha256(normalized), links,
		sections: (body.match(/^## /gm) ?? []).length,
		citations: (body.match(/\[\^\d+\](?!:)/g) ?? []).length,
		references: (body.match(/^\[\^\d+\]:/gm) ?? []).length,
		areaExponents: (body.match(/km\s*<sup>2<\/sup>/g) ?? []).length,
	};
}

// checkPaper re-reads every file and validates the Markdown and asset hashes.
// Also reject extra files which would otherwise be invisible to the inventory.
export async function inspectSave(directory, { chrome = false, inventory, markers = [] } = {}) {
	const check = inventory ?? await checkPaper(directory);
	assert.ok(!check.changed && check.files.length && check.files.every(file => file.state === 'ok'),
		'Missing or changed paper files: ' + [...check.missing, ...check.conflicts].join(', '));
	const markdown = await readFile(join(directory, 'paper.md'), 'utf8');
	const body = bodyOnly(markdown);
	for (const marker of markers) assert.ok(body.includes(marker), 'Missing article text: ' + marker);
	const yaml = markdown.slice(0, markdown.length - body.length).replace(/^---\r?$/gm, '');
	const { created, ...metadata } = parse(yaml);
	const { title, doi, published } = metadata;
	const source = check.source ?? metadata.source;
	assert.equal(canonicalUrl(metadata.source), canonicalUrl(source), 'Source URL does not match saved metadata');
	assert.ok(title && doi && published, 'Missing title, DOI or publication date');
	if (chrome) {
		const archive = JSON.parse(await readFile(join(directory, 'translation.json'), 'utf8'));
		assert.equal(archive.archiveStatus, 'complete');
		assert.equal(archive.sourceVersion.value, sha256(markdown));
		assert.equal(canonicalUrl(archive.sourceUrl), canonicalUrl(source));
		assert.equal(normalizeDoi(archive.doi), normalizeDoi(doi), 'Archive DOI');
		for (const field of ['title', 'published']) assert.equal(archive[field], metadata[field], 'Archive ' + field);
	}
	const [folder] = imagePath(check.files[0].path);
	const files = check.files.map(file => {
		const [dir, name] = imagePath(file.path);
		assert.equal(dir, folder);
		const { kind, size, sha256, width, height, displaySize, selection } = file;
		return { name, kind, size, sha256, width, height, displaySize, selection };
	}).sort((a, b) => a.name.localeCompare(b.name));
	assert.deepEqual((await readdir(join(directory, folder))).sort(), files.map(f => f.name).sort(), 'Unexpected image files');
	return {
		identity: { ...metadata, source, doi: normalizeDoi(doi) }, article: articleSignature(markdown, check.files),
		quality: check.quality, metrics: check.metrics, files,
	};
}

export function compareSaves(reference, saved, route) {
	for (const key of ['identity', 'quality', 'article', 'metrics']) {
		assert.deepEqual(saved[key], reference[key], route + ' differs in ' + key);
	}
	assert.deepEqual(saved.files.map(f => f.name), reference.files.map(f => f.name), route + ' image names differ');
	for (const [i, expected] of reference.files.entries()) {
		assert.deepEqual(saved.files[i], expected, route + ' differs in ' + expected.name);
	}
}

export function compareZip(directory, archive) {
	assert.equal(archive.name, directory.name + '.zip', 'Archive name');
	const zip = unzipSync(archive.zip);
	const prefix = directory.name + '/';
	const keys = Object.keys(zip).filter(key => !key.endsWith('/')).sort();
	assert.deepEqual(keys, [...directory.files.keys()].map(name => prefix + name).sort(), 'ZIP file list');
	for (const [name, data] of directory.files) {
		const zipped = Buffer.from(zip[prefix + name]);
		if (name === 'translation.json') {
			const stable = bytes => {
				const { createdAt, id, ...metadata } = JSON.parse(bytes.toString());
				return metadata;
			};
			assert.deepEqual(stable(zipped), stable(data), 'ZIP paper metadata');
		} else assert.equal(sha256(zipped), sha256(data), 'ZIP differs in ' + name);
	}
}

// Exercise the repair inventory on a separate in-memory view of the save.
// Never change the original directory, the downloaded images or the archive.
export async function verifyRecovery(files, responses) {
	const json = name => JSON.parse(files.get(name).toString());
	const inventory = await readInventory(json('checks.json').integrity, () => json('image-report.json'));
	const markdown = files.get('paper.md').toString();
	const removed = [inventory.files.find(f => f.kind === 'display')];
	const original = inventory.files.findLast(f => f.kind === 'tiff');
	if (original) removed.push(original);
	const missing = removed.map(f => f.path).sort();
	const recoverable = removed.filter(f => f.url).map(f => f.path).sort();
	if ([...responses.keys()].some(url => new URL(url).hostname === 'journals.plos.org')) {
		assert.equal(recoverable.length, 2, 'PLOS must support display and TIFF recovery');
	}
	const unavailable = missing.filter(path => !recoverable.includes(path));
	const view = new Map([...files].filter(([name]) => !missing.includes(name)));
	const requests = [];
	const io = {
		read: async name => view.get(name) ?? null,
		fetch: async url => { requests.push(url); return responses.get(url).bytes; },
		create: async (name, bytes) => {
			assert.ok(!view.has(name) && files.get(name).equals(bytes), 'Repair would replace existing or different bytes');
			view.set(name, bytes);
		},
	};
	const before = await checkIntegrity(inventory, markdown, io);
	assert.deepEqual(before.missing.sort(), missing);
	assert.deepEqual(before.repairable.sort(), recoverable);
	assert.equal(requests.length, 0);
	const repaired = await checkIntegrity(inventory, markdown, io, true);
	assert.equal(repaired.status, unavailable.length ? 'attention' : 'pass');
	assert.deepEqual(repaired.missing.sort(), unavailable);
	assert.deepEqual(repaired.restored.sort(), recoverable);
	assert.deepEqual((await checkIntegrity(inventory, markdown, io, true)).restored, []);
	assert.deepEqual(requests.sort(), removed.filter(f => f.url).map(f => f.url).sort(), 'Repair fetched unrelated or duplicate assets');
	return { restored: recoverable, unavailable, requests: requests.length, repeatRequests: 0 };
}

// Independent expectations catch regressions shared by all save paths.
export function verifySample(sample, result) {
	const { article, files, metrics, identity, quality } = result;
	assert.equal(normalizeDoi(identity.doi), normalizeDoi(sample.doi));
	assert.equal(canonicalUrl(identity.source), canonicalUrl(sample.source));
	assert.equal(quality, sample.quality);
	if (sample.expected) {
		assert.deepEqual(files.map(f => f.name).sort(), [...sample.expected.keys()].sort(), 'Expected image files');
		for (const f of files) assert.equal(f.sha256, sha256(sample.expected.get(f.name)), f.name);
	}
	for (const key of ['title', 'published', 'journal', 'author']) {
		if (sample[key] !== undefined) assert.deepEqual(identity[key], sample[key], 'Expected ' + key);
	}
	if (sample.bodySha256) assert.equal(article.bodySha256, sample.bodySha256, 'Recorded article changed');
	const benchmark = sample.id === 'plos' || normalizeDoi(sample.doi) === '10.1371/journal.pone.0304215';
	const fixture = !sample.id && !!sample.expected && !benchmark;
	if (sample.id && !benchmark) {
		for (const [name, metric] of Object.entries(metrics)) {
			assert.ok(['pass', 'unchecked'].includes(metric.state), name + ' did not pass source checks');
		}
		for (const name of ['localLinks', 'displays']) assert.equal(metrics[name].state, 'pass', name);
		if (files.some(f => f.kind === 'tiff')) assert.equal(metrics.originals.state, 'pass');
		return;
	}
	const fallback = fixture && quality === 'hd';
	if (fixture || benchmark) {
		const count = fixture ? 2 : 7;
		assert.equal(identity.title, fixture ? sample.title : 'Revisiting the Landscape Mosaic model');
		assert.equal(identity.published, fixture ? '2024-05-02' : '2024-05-29');
		assert.deepEqual([article.sections, article.citations, article.references, article.areaExponents],
			fixture ? [2, 3, 2, 2] : [9, 57, 52, 2], 'Section, citation, reference or exponent loss');
		assert.deepEqual(article.links, Array.from({ length: count }, (_, i) => 'Fig-' + (i + 1) + '.png'));
		assert.equal(metrics.captions.matched, fixture ? 2 : 9);
		assert.equal(files.filter(f => f.kind === 'tiff').length, quality === 'hd-original' ? count : 0);
	}
	for (const name of ['sections', 'citations', 'references', 'figures', 'captions', 'doi', 'localLinks', 'displays']) {
		assert.equal(metrics[name].state, 'pass', name + ' did not pass source checks');
	}
	if (quality === 'hd-original') assert.equal(metrics.originals.state, 'pass');
	if (fallback) {
		assert.equal(metrics.hd.matched, 1);
		assert.equal(files.find(f => f.name === 'Fig-2.png').selection, 'medium-fallback');
	} else if (quality !== 'standard') assert.equal(metrics.hd.state, 'pass', 'Unexpected resolution fallback');
	if (fixture) {
		assert.deepEqual(identity.author, ['[[A. Surveyor]]']);
		assert.equal(identity.journal, 'Test Journal');
		// Reviewed CommonMark tree of the synthetic article. No live text or
		// changing publication timestamps enter this snapshot.
		assert.equal(article.bodySha256, '62813dfd89e37f8e94f04fb7e55c25e12310e26e1ab990486f0e9339e4510807',
			'Synthetic article changed. Inspect paper.md before revising the snapshot.');
	} else if (benchmark && quality !== 'standard') {
		for (const f of files.filter(f => f.kind === 'display')) assert.ok(f.width > 320, f.name + ' is a thumbnail');
	}
}
