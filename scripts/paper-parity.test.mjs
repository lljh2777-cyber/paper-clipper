import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import { articleSignature, compareSaves, compareZip, sha256 } from './fixtures/parity-checks.mjs';

const body = '## Results\n\nSurvey [^1] measured 42 km <sup>2</sup> (> 35%).\n\n' +
	'![Fig 1](<images/Fig-1.png>)\n\n**Fig 1.** Study region.\n\n[^1]: First survey.\n';
const display = { path: 'images/Fig-1.png', kind: 'display' };
const reference = {
	identity: { doi: '10.1371/journal.pone.0123456' }, quality: 'hd-original', metrics: {},
	article: articleSignature(body, [display]),
	files: [
		{ name: 'Fig-1.png', width: 2000, displaySize: 'large', sha256: sha256('ab') },
		{ name: 'Fig-1.tif', sha256: sha256('cd') },
	],
};

test('compares the same article across YAML, CRLF, Markdown escapes and per-run image paths', () => {
	const markdown = '---\ncreated: 2025-01-01\n---\n' + body;
	const run = markdown.replace('images/', 'paper.assets-abc123/').replace('(>', '(\\>').replaceAll('\n', '\r\n');
	assert.deepEqual(articleSignature(run, [{ ...display, path: 'paper.assets-abc123/Fig-1.png' }]), reference.article);
});

for (const [reason, before, after] of [
	['changed prose', '42 km', '43 km'],
	['changed citation target', '[^1]', '[^2]'],
	['lost exponent', '<sup>2</sup>', '2'],
	['changed caption', 'Study region.', 'Second region.'],
	['lost reference', '[^1]: First survey.', ''],
	['changed emphasis', '**Fig 1.**', 'Fig 1.'],
]) {
	test('rejects ' + reason, () => {
		const article = articleSignature(body.replace(before, after), [display]);
		assert.throws(() => compareSaves(reference, { ...reference, article }, 'CLI'), /CLI differs in article/);
	});
}

test('fails on duplicate, remote, untracked or missing figures and leftover download controls', () => {
	for (const changed of [body + '\n![Fig 1](images/Fig-1.png)', body.replace('images/', 'https://example.org/'),
		body.replace('Fig-1.png', 'Fig-2.png'), 'No figure', body + 'Click for larger image']) {
		assert.throws(() => articleSignature(changed, [display]), /image|figure|viewer control/i);
	}
});

test('normalizes only links to inventory files and preserves code and other links', () => {
	const linked = body + '\n[Fig. 1](images/Fig-1.png)';
	const moved = linked.replaceAll('images/', 'paper.assets-abc123/');
	assert.deepEqual(articleSignature(linked, [display]),
		articleSignature(moved, [{ ...display, path: 'paper.assets-abc123/Fig-1.png' }]));
	for (const suffix of ['\n[link](images/Fig-1.png)', '\n    images/Fig-1.png']) {
		assert.notEqual(articleSignature(body + suffix, [display]).bodySha256,
			articleSignature(body + suffix.replace('images/', 'paper.assets-abc123/'), [display]).bodySha256);
	}
});

test('rejects swapped file bytes, silent fallbacks, renames, lost TIFFs and mismatched identities', () => {
	for (const mutate of [
		s => { s.files[0].sha256 = s.files[1].sha256; },
		s => { s.files[0].width = 320; },
		s => { s.files[0].displaySize = 'medium'; },
		s => { s.files[0].name = 'Fig-2.png'; },
		s => { s.files.pop(); },
		s => { s.identity.doi += '9'; },
		s => { s.quality = 'standard'; },
	]) {
		const copy = structuredClone(reference);
		mutate(copy);
		assert.throws(() => compareSaves(reference, copy, 'Chrome'), /Chrome/);
	}
});

test('reads ZIP entries and catches byte changes even with an unchanged archive file list', () => {
	const directory = { name: 'Paper', files: new Map([['paper.md', Buffer.from(body)], ['images/Fig-1.png', Buffer.from('ab')]]) };
	const archive = bytes => ({ name: 'Paper.zip', zip: zipSync({ 'Paper/paper.md': Buffer.from(body), 'Paper/images/Fig-1.png': Buffer.from(bytes) }) });
	compareZip(directory, archive('ab'));
	assert.throws(() => compareZip(directory, archive('ac')), /ZIP differs in images\/Fig-1.png/);
});
