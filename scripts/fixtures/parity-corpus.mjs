import assert from 'node:assert/strict';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalUrl, normalizeDoi } from '../../src/utils/paper-identity.mjs';
import { sha256 } from './parity-checks.mjs';

// A trusted local capture is read-only. Keep publisher HTML, signed URLs and
// full-size image data out of the public fixtures and CI artifacts.
async function read(path, limit, hash) {
	const stat = await lstat(path);
	assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit, 'Invalid corpus file');
	const bytes = await readFile(path);
	if (hash !== undefined) assert.equal(sha256(bytes), hash, 'Corpus file checksum mismatch');
	return bytes;
}

export async function corpusCases(directory) {
	const root = resolve(directory);
	const manifest = JSON.parse(await read(join(root, 'manifest.json'), 1024 * 1024));
	assert.equal(manifest.schemaVersion, 1);
	assert.ok(Array.isArray(manifest.cases) && manifest.cases.length);
	const ids = new Set();
	const dois = new Set();
	return manifest.cases.map(entry => {
		const { id, publisher, source, doi, title, published, images, htmlSha256, bodySha256 } = entry;
		assert.ok(typeof id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(id) && !ids.has(id), 'Invalid or duplicate case id');
		assert.ok(normalizeDoi(doi) && !dois.has(normalizeDoi(doi)), 'Invalid or duplicate DOI');
		ids.add(id);
		dois.add(normalizeDoi(doi));
		assert.ok(publisher && title && canonicalUrl(source).startsWith('https://'));
		assert.ok(Array.isArray(images) && images.length && htmlSha256);
		const dir = join(root, id);
		return { id, publisher, source, doi: normalizeDoi(doi), title, published, bodySha256, quality: 'hd-original', async load() {
			assert.ok((await lstat(dir)).isDirectory());
			const html = await read(join(dir, 'paper.html'), 30 * 1024 * 1024, htmlSha256);
			const expected = new Map();
			const responses = new Map();
			for (const { url, type, name, sha256 } of images) {
				assert.ok(/^[a-z0-9_-]+\.(png|webp|jpg|gif|tif)$/i.test(name) && !expected.has(name), 'Invalid or repeated image name');
				assert.ok(canonicalUrl(url).startsWith('https://') && !responses.has(url) && sha256, 'Invalid image source');
				const bytes = await read(join(dir, name), 50 * 1024 * 1024, sha256);
				expected.set(name, bytes);
				responses.set(url, { type, bytes });
			}
			return { html: html.toString('utf8'), expected, responses };
		} };
	});
}
