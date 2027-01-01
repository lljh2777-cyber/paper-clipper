import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { checkPaper, integrityHtml } from './check-paper.mjs';
import { checkIntegrity, createIntegrity, imageRecord, inspectContent } from '../src/utils/paper-integrity.mjs';
import { localizeImages } from './paper-assets.mjs';

const doi = '10.1371/journal.pone.1234567';
const source = 'https://journals.plos.org/plosone/article?id=' + doi;
const image = size => source.split('?')[0] + '/figure/image?' + (size === 'inline' ? '' : 'download&') + 'size=' + size + '&id=' + doi + '.g001';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDXsAAAAASUVORK5CYII=', 'base64');
const note = '## Results\n\n![Fig 1](<images/Fig-1.png>)\n\n![Repeat](<images/Fig-1.png>)';
const file = 'images/Fig-1.png';
const create = async () => {
	const root = path.resolve('output/browser-fetch/tests');
	await mkdir(root, { recursive: true });
	return mkdtemp(path.join(root, 'integrity-'));
};
const put = (file, value) => writeFile(file, value, { flag: 'wx' });
async function bundle(contents) {
	const dir = await create();
	const manifest = await createIntegrity(source, 'hd', { sections: { state: 'pass', matched: 1, expected: 1 } }, note,
		[await imageRecord(source, file, image('large'), png, { displaySize: 'large' })]);
	await put(path.join(dir, 'paper.md'), contents ?? note);
	await put(path.join(dir, 'checks.json'), JSON.stringify({ integrity: manifest }));
	return { dir, manifest };
}

test('a matching digest cannot make an HTML response a valid PNG or authorize a repair', async () => {
	const html = Buffer.from('<html>Sign in</html>');
	const manifest = await createIntegrity(source, 'hd', {}, note, [await imageRecord(source, file, image('large'), html)]);
	const checked = await checkIntegrity(manifest, note, { read: async () => html });
	assert.equal(checked.status, 'attention');
	assert.deepEqual(checked.conflicts, [file]);
	let writes = 0;
	const repaired = await checkIntegrity(manifest, note, {
		read: async () => null, fetch: async () => html, create: async () => { writes++; },
	}, true);
	assert.deepEqual(repaired.failed, [file]);
	assert.equal(writes, 0);
});

test('advisory checks locate losses without treating examples or frontmatter as article content', () => {
	const first = 'Northern sites recorded a stable signal at the boundary.';
	const second = 'Southern sites retained the final measurement.';
	const { document } = parseHTML('<html><body><article><h2>Methods</h2><p>' + first + '</p>' +
		'<p>Area in km<sup>2</sup> and CO<sub>2</sub> <a href="#ref-1">1</a>.</p>' +
		'<figure><img src="fig.png" alt="Figure 1"><figcaption>Figure 1. Regional boundary.</figcaption></figure>' +
		'<h2>Results</h2><p>' + second + '</p><math data-latex="x^2">x</math><math data-latex="a+b">sum</math>' +
		'<table><tr><th>Area</th><th>Total</th></tr><tr><td>North</td><td>42</td></tr></table>' +
		'<aside><p>Navigation content must never be required.</p></aside>' +
		'<h2>References</h2><ol class="ref-list"><li id="ref-1"><cite>Doe. Northern observations.</cite></li></ol>' +
		'</article></body></html>');
	const md = ['---\ntitle: ' + second + '\n---', '## Methods', first, 'Area in km<sup>2</sup> and CO<sub>2</sub> [^1].',
		'![Figure 1](images/Fig-1.png)', 'Figure 1. Regional boundary.', '## Results', second, '$x^2$ and $a+b$',
		'| Area | Total |\n| --- | --- |\n| North | 42 |', '## References', '[^1]: Doe. Northern observations.'].join('\n\n');
	const inspect = text => inspectContent(document, 'https://publisher.example/article', text);
	const good = inspect(md);
	for (const key of ['sections', 'paragraphs', 'citations', 'references', 'figures', 'captions', 'tables', 'formulas', 'scripts']) {
		assert.equal(good[key]?.state, 'pass', key);
	}
	assert.equal(good.paragraphs.expected, 3);
	assert.equal(good.scripts.expected, 2);
	const changes = [
		['sections', '## Methods', '**Methods**'],
		['paragraphs', first, '~~~\n' + first + '\n~~~'],
		['paragraphs', '\n\n' + second, '\n\n' + first],
		['paragraphs', '\n\n' + second, '\n\n' + second.slice(0, 25)],
		['scripts', '<sup>2</sup>', '2'],
		['scripts', '<sub>2</sub>', '<sup>2</sup>'],
		['citations', '[^1].', '[^2].'],
		['citations', '[^1].', '[^1][^1].'],
		['references', 'Doe. Northern observations.', 'Doe. Southern observations.'],
		['references', '[^1]:', '[^1]: duplicate\n\n[^1]:'],
		['figures', '![Figure 1](images/Fig-1.png)', '[Figure 1](images/Fig-1.png)'],
		['captions', 'Figure 1. Regional boundary.', 'Figure 1.'],
		['tables', '| North | 42 |', ''],
		['tables', '| North | 42 |', '| North | 24 |'],
		['tables', '| --- | --- |', '| --- | invalid |'],
		['formulas', '$x^2$', 'x2'],
		['formulas', '$x^2$', '$x^3$'],
		['formulas', '$x^2$ and $a+b$', '$a+b$ and $x^2$'],
		['formulas', '$a+b$', '$a+b$ and $a+b$'],
	];
	for (const [key, before, after] of changes) {
		const changed = md.replace(before, () => after);
		assert.notEqual(changed, md);
		assert.equal(inspect(changed)[key]?.state, 'attention', key + ' ' + before);
	}
	const lost = inspect(md.replace('\n\n' + second + '\n\n', '\n\n'));
	assert.deepEqual(lost.paragraphs.positions, [3]);
	assert.ok(!JSON.stringify(lost).includes('Northern'));
	assert.equal(inspect(md.replaceAll('\n', '\r\n')).tables.state, 'pass');
});

test('merged HTML cells and Greek MathML retain shape and equation delimiters', () => {
	const table = '<table><tr><th colspan="2">Area</th></tr><tr><td>East</td><td>West</td></tr></table>';
	const { document } = parseHTML('<html><body><article>' + table +
		'<math display="block"><mi>δ</mi><mo>&gt;</mo><mn>0</mn></math></article></body></html>');
	const inspect = md => inspectContent(document, 'https://publisher.example/article', md);
	const md = table + '\n\n$$\n\\delta > 0\n$$';
	assert.equal(inspect(md).tables.state, 'pass');
	assert.equal(inspect(md).formulas.state, 'pass');
	assert.equal(inspect(md.replace('colspan="2"', 'colspan="1"')).tables.state, 'attention');
	assert.equal(inspect(md.replace('East', 'West')).tables.state, 'attention');
	assert.equal(inspect(md.replaceAll('$$', '$')).formulas.state, 'attention');
	assert.equal(inspect('~~~\n' + md + '\n~~~').tables.state, 'attention');
});

test('counts repeated labels and indices in captions separately and excludes table images and page controls', () => {
	const { document } = parseHTML('<html><body><article><img class="CrossmarkUpdates__img"><p>Check for updates</p>' +
		'<p>Measured CO<sub>2</sub> at every site (Smith et al., 2020).</p>' +
		'<div class="fig"><img src="plot.png"><div class="caption"><strong class="caption-number">Figure 1</strong>' +
		'CO<sub>2</sub> averages (Smith et al., 2020).</div></div>' +
		'<p class="ref" id="bib1">Smith et al. Regional estimates. 2020.</p></article></body></html>');
	const md = ['Measured CO<sub>2</sub> at every site (Smith et al., 2020).', '![Figure 1](plot.png)',
		'Figure 1 CO<sub>2</sub> averages (Smith et al., 2020).', '![Table 1](table.png)',
		'## References', 'Smith et al. Regional estimates. 2020.'].join('\n\n');
	const check = text => inspectContent(document, 'https://publisher.example/article', text);
	const good = check(md);
	assert.equal(good.paragraphs.state, 'pass');
	assert.equal(good.scripts.matched, 2);
	assert.equal(good.citations.matched, 2);
	assert.equal(good.figures.matched, 1);
	assert.equal(check(md.replace('![Figure 1]', '[Figure 1]')).figures.state, 'attention');
	assert.equal(check(md.replace('<sub>2</sub>', '2')).scripts.state, 'attention');
	assert.equal(check(md.replace('Smith et al., 2020', 'Smith et al., 2021')).citations.state, 'attention');
});

test('shared figure files require one image link per placement without masking missing distinct images', () => {
	const check = (second, md) => {
		const { document } = parseHTML('<html><body><article><figure><img src="a.png"></figure>' +
			'<figure><img ' + second + '></figure></article></body></html>');
		return inspectContent(document, 'https://publisher.example/article', md).figures;
	};
	const link = '![](images/image-1.png)';
	const both = link + '\n\n' + link;
	assert.deepEqual(check('src="a.png"', both), { state: 'pass', expected: 2, matched: 2, actual: 2 });
	assert.equal(check('src="a.png"', link).state, 'attention');
	assert.equal(check('src="b.png"', both).state, 'attention');
	assert.equal(check('src="a.png" data-src="b.png"', both).state, 'attention');
});

test('a 320 px preview returned for the large variant stays readable but requires HD review', async () => {
	const preview = Buffer.from(png);
	preview.writeUInt32BE(320, 16);
	const item = await imageRecord(source, file, image('large'), preview, { displaySize: 'large' });
	const created = await createIntegrity(source, 'hd', {}, note, [item]);
	const checked = await checkIntegrity(created, note, { read: async () => preview });
	for (const report of [created, checked]) {
		assert.equal(report.metrics.hd.state, 'attention');
		assert.equal(report.metrics.displays.state, 'pass');
		assert.deepEqual(report.repairable, []);
	}
	assert.equal((await createIntegrity(source, 'standard', {}, note, [item])).metrics.hd.state, 'unchecked');
});

test('source checks count repeated citation targets and reference text, excluding code and figure labels', () => {
	const doc = parseHTML('<html><head><meta name="citation_doi" content="' + doi + '"></head><body>' +
		'<div class="toc-section"><h2>Results</h2><a class="ref-tip" href="#ref">1</a><a class="ref-tip" href="#ref">1</a></div>' +
		'<a class="ref-tip" href="#section">[3]</a><code><a class="ref-tip" href="#ref">1</a></code>' +
		'<div class="figure" data-doi="' + doi + '.g001"><div class="figcaption">Fig 1. Description.</div><p>More detail.</p></div>' +
		'<ol class="references"><li id="ref1"><a class="link-target" id="ref"></a>First paper</li></ol></body></html>').document;
	const md = '## Results\n\nSee [^1] and [^1].\n\n**[Fig 1.](https://doi.org/' + doi + '.g001)** Description.\n\nMore detail.\n\n[^1]: First paper\n\n~~~\n[^4]\n~~~';
	const result = inspectContent(doc, source, md);
	assert.ok(Object.values(result).every(m => m.state === 'pass'));
	assert.equal(result.captions.matched, 2);
	const bad = inspectContent(doc, source + '9', md.replace('and [^1]', 'and [^2]').replace('First', 'Second').replace('More detail.', ''));
	assert.equal(bad.citations.matched, 1);
	for (const key of ['references', 'citations', 'captions', 'doi']) assert.equal(bad[key].state, 'attention');
	assert.equal(inspectContent(parseHTML('<html></html>').document, source, md).sections.state, 'unchecked');
});

test('integrity reports round-trip through JSON without recovery URLs or optional image metadata', async () => {
	const local = 'http://127.0.0.1/article';
	const manifest = await createIntegrity(local, 'hd', {}, note, [await imageRecord(local, file, local + '/fig.png', png)]);
	const checked = await checkIntegrity(manifest, note, { read: async () => png });
	for (const report of [manifest, checked]) {
		assert.equal(report.status, 'pass');
		assert.equal(report.metrics.displays.matched, 1);
		assert.equal(Object.hasOwn(report, 'source'), false);
		assert.equal(Object.hasOwn(report.files[0], 'url'), false);
		assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
	}
});

test('checks a raw conversion and re-downloads a missing file using the selected public URL, never the final redirect', async () => {
	const dir = await create(), output = path.join(dir, 'paper.md');
	const localized = await localizeImages('![Fig 1](' + image('inline') + ')', { output, url: source, imageQuality: 'hd',
		imageSources: { [image('inline')]: { large: image('large') } } }, {
		download: async () => ({ bytes: png, contentType: 'image/png', finalUrl: 'https://example.org/asset?token=secret' }),
	});
	const manifest = await createIntegrity(source, 'hd', {}, localized.markdown, localized.records);
	assert.equal(JSON.stringify(manifest).includes('secret'), false);
	assert.equal(integrityHtml(manifest).includes('https://'), false);
	const copy = await create();
	await put(path.join(copy, 'paper.md'), localized.markdown);
	await put(path.join(copy, 'paper.md.report.json'), JSON.stringify({ integrity: manifest }));
	const missing = await checkPaper(path.join(copy, 'paper.md'));
	assert.equal(missing.repairable.length, 1);
	let calls = 0;
	const download = async url => { calls++; assert.equal(url, image('large')); return { bytes: png }; };
	const result = await checkPaper(path.join(copy, 'paper.md'), { repair: true, download });
	assert.equal(result.status, 'pass');
	assert.equal(result.widthMin, 1);
	assert.deepEqual(result.restored, missing.missing);
	assert.equal((await checkPaper(path.join(copy, 'paper.md'), { repair: true, download })).restored.length, 0);
	assert.equal(calls, 1);
});

test('does not replace files, trust changed downloads, or reuse saved content results after editing', async () => {
	const { dir } = await bundle(note + '\n\nPersonal notes');
	const options = { repair: true, download: async () => ({ bytes: Buffer.alloc(png.length) }) };
	const failed = await checkPaper(dir, options);
	assert.deepEqual(failed.failed, [file]);
	assert.equal(failed.changed, true);
	assert.equal(failed.metrics.sections, undefined);
	assert.equal(failed.metrics.localLinks.expected, 2);
	await mkdir(path.join(dir, 'images'));
	await put(path.join(dir, file), 'keep me');
	const result = await checkPaper(dir, { repair: true, download: () => assert.fail('Unexpected download') });
	assert.deepEqual(result.conflicts, [file]);
	assert.deepEqual(result.repairable, []);
	assert.equal(await readFile(path.join(dir, file), 'utf8'), 'keep me');
	assert.equal(await readFile(path.join(dir, 'paper.md'), 'utf8'), note + '\n\nPersonal notes');
});

test('rejects path changes, wrong figure, unsafe, unreferenced and signed sources before network access', async () => {
	const { manifest } = await bundle();
	const io = { read: async () => null, fetch: () => assert.fail(), create: () => assert.fail() };
	for (const url of [image('large') + '&token=secret', image('large').replace('g001', 'g002'), image('original'),
		'https://127.0.0.1/image.png', 'https://user:pass@journals.plos.org/a']) {
		const report = await checkIntegrity({ ...manifest, files: [{ ...manifest.files[0], url }] }, note, io, true);
		assert.deepEqual(report.repairable, []);
		assert.deepEqual(report.failed, undefined);
	}
	assert.deepEqual((await checkIntegrity(manifest, 'Text only', io, true)).repairable, []);
	for (const path of ['../outside.png', 'images/../Fig-1.png', 'images/%2Fescape', 'images/CON.png', 'C:/Fig-1.png', '%2F.assets-123456/Fig-1.png']) {
		await assert.rejects(checkIntegrity({ ...manifest, files: [{ ...manifest.files[0], path }] }, note, io, true));
	}
});
