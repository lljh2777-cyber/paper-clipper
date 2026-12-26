import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseHTML } from 'linkedom';

const root = fileURLToPath(new URL('../', import.meta.url));
const text = file => readFile(path.join(root, file), 'utf8');
const json = async file => JSON.parse(await text(file));
const repository = 'https://github.com/lljh2777-cyber/paper-clipper';

test('every locale identifies the independent extension, including native browser metadata', async () => {
	for (const locale of await readdir(path.join(root, 'src/_locales'))) {
		const messages = await json(`src/_locales/${locale}/messages.json`);
		assert.equal(messages.extensionName.message, 'Paper Clipper', locale);
		assert.ok(messages.extensionDescription.message.length <= 132, locale);
		assert.doesNotMatch(messages.extensionDescription.message, /The official|Obsidian 官方浏览器|這是 Obsidian 官方/);
		assert.doesNotMatch(messages.commandOpenClipper.message, /Obsidian/);
	}
	for (const browser of ['chrome', 'firefox', 'safari']) {
		const manifest = await json(`src/manifest.${browser}.json`);
		assert.equal(manifest.name, '__MSG_extensionName__');
		assert.equal(manifest.description, '__MSG_extensionDescription__');
		assert.equal(manifest.default_locale, 'en');
		assert.equal(manifest.homepage_url, repository);
		assert.deepEqual(manifest.optional_permissions ?? [], []);
	}
});

test('Chrome permissions and identity mechanism stay unchanged', async () => {
	const manifest = await json('src/manifest.chrome.json');
	assert.deepEqual(manifest.permissions, ['alarms', 'activeTab', 'clipboardWrite', 'contextMenus', 'sidePanel', 'storage', 'scripting']);
	assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
	assert.equal(manifest.key, undefined);
	assert.equal(manifest.update_url, undefined);
	assert.equal(manifest.background.service_worker, 'background.js');
	assert.ok(!manifest.web_accessible_resources.some(group => group.resources.some(resource => resource === 'paper-save.html' || resource === '*')));
});

test('Chrome ships the paper editor and on-demand capture without reading tools', async () => {
	const manifest = await json('dev/manifest.json');
	assert.deepEqual(manifest, await json('src/manifest.chrome.json'));
	assert.deepEqual(Object.keys(manifest.commands).sort(), ['_execute_action', 'quick_clip']);
	assert.equal(manifest.content_scripts, undefined);
	const resources = manifest.web_accessible_resources.flatMap(group => group.resources);
	assert.ok(resources.includes('embedded.css'));
	assert.match(await text('dev/embedded.css'), /#obsidian-clipper-container/);
	assert.ok(!(await readdir(path.join(root, 'dev'))).some(name => /^(reader|highlighter|highlights|content-loader)[.-]/.test(name)));
	for (const page of ['popup', 'side-panel', 'settings']) {
		const { document } = parseHTML(await text('dev/' + page + '.html'));
		assert.equal(document.querySelector('#reader-mode, #highlighter-mode, #reader-section, #highlighter-section, [value="reader"], [data-section="reader"], [data-section="highlighter"]'), null);
		if (page === 'settings') {
			assert.ok(document.querySelector('.paper-template-fields #note-content-format'));
			assert.ok(document.querySelector('details:not([open]) #template-properties'));
			assert.ok(document.querySelector('details:not([open]) #url-patterns'));
		} else {
			assert.ok(document.querySelector('#paper-preflight'));
		}
	}
	for (const entry of ['background', 'content', 'popup', 'settings']) {
		const bundle = await text('dev/' + entry + '.js');
		assert.doesNotMatch(bundle, /toggleReaderMode|toggleHighlighterMode|setHighlighterMode|loadContentScriptForHighlights|paintHighlights/);
		const { sources } = await json('dev/' + entry + '.js.map');
		assert.ok(!sources.some(s => /\/src\/(reading-tools\/|utils\/(highlighter|reader|template-editor)\.ts)|\/node_modules\/@codemirror\//.test(s)), entry);
		if (entry === 'settings') assert.ok(sources.some(s => s.endsWith('/src/utils/paper-template-editor.ts')));
	}
});

test('packaged pages, icons and notices use the intended branding', async () => {
	const manifest = await json('dev/manifest.json');
	assert.equal(manifest.name, '__MSG_extensionName__');
	assert.equal((await json('dev/_locales/en/messages.json')).extensionName.message, 'Paper Clipper');
	for (const file of ['settings.html', 'popup.html', 'side-panel.html', 'paper-library.html', 'paper-queue.html', 'paper-save.html']) {
		const html = await text(`dev/${file}`);
		const { document } = parseHTML(html);
		assert.match(document.title, /Paper Clipper/, file);
		assert.doesNotMatch(html, /M94\.82 149\.44/);
		for (const img of document.querySelectorAll('img[src^="icons/"]')) {
			assert.ok((await readFile(path.join(root, 'dev', img.getAttribute('src')))).length > 0);
		}
	}
	const { document } = parseHTML(await text('dev/settings.html'));
	assert.equal(document.querySelector('#paper-queue-link').getAttribute('href'), 'paper-queue.html');
	assert.equal(document.querySelector('#rate-extension'), null);
	assert.equal(document.querySelector('#feedback-modal'), null);
	assert.ok(document.querySelector(`a[href="${repository}/issues"]`));
	assert.ok(document.querySelector('a[href="THIRD_PARTY_NOTICES.md"]'));
	assert.equal(await text('dev/LICENSE.txt'), await text('LICENSE'));
	assert.equal(await text('dev/LICENSE-lucide.txt'), await text('node_modules/lucide/LICENSE'));
	assert.equal(await text('dev/THIRD_PARTY_NOTICES.md'), await text('THIRD_PARTY_NOTICES.md'));
	for (const size of [16, 48, 128]) {
		const png = await readFile(path.join(root, 'dev', manifest.icons[String(size)]));
		assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
		assert.equal(png.readUInt32BE(16), size);
		assert.equal(png.readUInt32BE(20), size);
	}
	assert.doesNotMatch(await text('dev/settings.js'), /chromewebstore\.google\.com\/detail\/obsidian|addons\.mozilla\.org\/en-US\/firefox\/addon\/web-clipper-obsidian/);
});
