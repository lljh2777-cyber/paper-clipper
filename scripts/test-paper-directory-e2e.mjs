import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { openSavePage } from './fixtures/manual-save.mjs';

// Browser plugin not available. Use isolated Chromium; never authorize a personal directory.
// A synthetic picker returns a real OPFS handle. Native OS picker consent still needs manual QA.
const directory = await mkdtemp(path.join(tmpdir(), 'paper-directory-qa-'));
const extension = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../dev', import.meta.url));
const labels = JSON.parse(await readFile(path.join(extension, '_locales/zh_CN/messages.json'), 'utf8'));
const folderAction = labels.savePaperDirectory.message;
const folderButton = surface => surface.getByRole('button', { name: folderAction, exact: true });
const context = await chromium.launchPersistentContext(path.join(directory, 'profile'), {
	channel: 'chromium', headless: true,
	args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
	const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
	const thumbnail = Buffer.from(await worker.evaluate(async () => {
		const canvas = new OffscreenCanvas(1, 1);
		canvas.getContext('2d').fillRect(0, 0, 1, 1);
		return [...new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())];
	}));
	const png = await readFile(new URL('../src/icons/icon128.png', import.meta.url));
	const smallImage = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1234%2Ftest/MediaObjects/Fig1.png';
	const fullImage = smallImage.replace('/lw685/', '/full/');
	const waitForImage = () => context.waitForEvent('request', request => request.url() === fullImage);
	let imageGate;
	await context.route('https://raw.githubusercontent.com/**', route => route.fulfill({ contentType: 'application/json', body: '{}' }));
	const body = 'Synthetic paper body. '.repeat(100).trimEnd();
	await context.route('https://paper.example.org/**', route => route.fulfill({ contentType: 'text/html', body: '<html><head><title>Synthetic paper</title><meta name="citation_doi" content="10.1234/example"><meta name="citation_publication_date" content="2025-01-02"></head><body><article><h1>Synthetic paper</h1><p>' + body + '</p></article></body></html>' }));
	await context.route('https://images.example.org/**', route => route.fulfill({ contentType: 'image/png', body: png }));
	await context.route(smallImage, route => route.fulfill({ contentType: 'image/png', body: thumbnail }));
	await context.route(fullImage, async route => {
		if (imageGate) await imageGate;
		// Both focus tests need an in-flight request, even after the popup has saved this figure.
		await route.fulfill({ contentType: 'image/png', headers: { 'Cache-Control': 'no-store' }, body: png });
	});
	const origin = `chrome-extension://${new URL(worker.url()).hostname}`;
	await worker.evaluate(() => chrome.storage.local.set({ language: 'zh_CN' }));
	const settings = await context.newPage();
	const errors = [];
	settings.on('pageerror', error => errors.push(error.message));
	await settings.goto(`${origin}/settings.html`);
	await settings.locator('#paper-directory-name').filter({ hasText: '未设置' }).waitFor();
	assert.equal(await settings.evaluate(() => typeof window.showDirectoryPicker), 'function');
	await settings.evaluate(() => {
		window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Literature_translation', { create: true });
	});
	await settings.locator('#choose-paper-directory').click();
	await settings.locator('#paper-directory-name').filter({ hasText: 'Literature_translation' }).waitFor();
	await settings.reload();
	await settings.locator('#paper-directory-name').filter({ hasText: 'Literature_translation' }).waitFor();
	assert.equal(await settings.locator('#save-behavior-dropdown').inputValue(), 'savePaperDirectory');
	await settings.setViewportSize({ width: 1280, height: 900 });
	await settings.locator('#paper-directory-setting').scrollIntoViewIfNeeded();
	await settings.screenshot({ path: path.join(directory, 'settings-desktop.png') });
	await settings.setViewportSize({ width: 390, height: 844 });
	await settings.locator('#paper-directory-setting').scrollIntoViewIfNeeded();
	assert.equal(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await settings.screenshot({ path: path.join(directory, 'settings-mobile.png') });
	const article = await context.newPage();
	await article.goto('https://paper.example.org/article');
	const next = context.waitForEvent('page');
	await worker.evaluate(url => chrome.tabs.create({ url, active: false }), `${origin}/popup.html`);
	let popup = await next;
	popup.on('pageerror', error => errors.push(error.message));
	await popup.waitForFunction(() => document.querySelector('#note-content-field')?.value.includes('Synthetic paper body.'));
	assert.equal(await popup.locator('#paper-save-methods').isVisible(), false);
	const markdown = `# English source\n\n${body}\n\n![Figure](${smallImage})\n\nCaption.`;
	await popup.locator('#note-name-field').fill('Synthetic paper');
	await popup.locator('#note-content-field').fill(markdown);
	const saveButton = folderButton(popup);
	assert.equal(await saveButton.innerText(), labels.paperSaveToFolderShort.message);
	assert.equal(await saveButton.getAttribute('title'), folderAction);
	let releasePopupImage;
	imageGate = new Promise(resolve => { releasePopupImage = resolve; });
	const [, popupSave] = await Promise.all([waitForImage(), openSavePage(context, () => saveButton.click())]);
	popupSave.page.on('pageerror', error => errors.push(error.message));
	await popupSave.page.locator('#save-status').filter({ hasText: '正在下载图片' }).waitFor();
	assert.equal(await popupSave.page.evaluate(async () => (await chrome.tabs.getCurrent()).active), false);
	await popup.close();
	imageGate = undefined; releasePopupImage();
	await popupSave.closed;
	const reopening = context.waitForEvent('page');
	await article.bringToFront();
	await worker.evaluate(url => chrome.tabs.create({ url, active: false }), `${origin}/popup.html`);
	popup = await reopening;
	popup.on('pageerror', error => errors.push(error.message));
	await popup.locator('#paper-save-methods').filter({ hasText: labels.paperSaveMethods.message.replace('$1', folderAction) }).waitFor();
	assert.equal(await popup.locator('#paper-save-details').evaluate(el => el.open), false);
	await popup.waitForFunction(() => document.querySelector('#note-content-field')?.value.includes('Synthetic paper body.'));
	await popup.locator('#note-name-field').fill('Synthetic paper');
	await popup.locator('#note-content-field').fill(markdown);
	const bundle = await settings.evaluate(async () => {
		const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Literature_translation');
		const folder = await root.getDirectoryHandle('2025_Synthetic_paper__10.1234_example');
		const read = async name => (await (await folder.getFileHandle(name)).getFile()).text();
		const original = await read('paper.md');
		const metadata = JSON.parse(await read('translation.json'));
		const bibtex = await read('citation.bib');
		const imageReport = JSON.parse(await read('image-report.json'));
		const checks = JSON.parse(await read('checks.json'));
		const image = await (await (await folder.getDirectoryHandle('images')).getFileHandle('image-1.png')).getFile();
		const bitmap = await createImageBitmap(image);
		const dimensions = [bitmap.width, bitmap.height]; bitmap.close();
		const entries = []; for await (const [name] of folder.entries()) entries.push(name);
		// A pre-existing translation must survive subsequent saves and forgetting the root.
		const writer = await (await folder.getFileHandle('paper.zh-CN.md', { create: true })).createWritable();
		await writer.write('人工译文'); await writer.close();
		return { original, metadata, bibtex, imageReport, checks, dimensions, entries };
	});
	assert.deepEqual(bundle.entries.sort(), ['checks.json', 'citation.bib', 'image-report.json', 'images', 'paper.md', 'translation.json']);
	assert.match(bundle.bibtex, /doi = \{10\.1234\/example\}/);
	assert.match(bundle.bibtex, /year = \{2025\}/);
	assert.equal(bundle.checks.changes.editor, 'changed');
	assert.equal(bundle.checks.preservation, 'passed-within-scope');
	assert.equal(bundle.checks.integrity.metrics.paragraphs.state, 'pass');
	assert.equal(bundle.checks.artifact.value, bundle.metadata.sourceVersion.value);
	assert.equal(bundle.metadata.acquisition.preservation, bundle.checks.preservation);
	assert.match(bundle.original, /images\/image-1.png/);
	assert.equal(bundle.metadata.status, 'not-started');
	assert.equal(bundle.metadata.archiveStatus, 'complete');
	assert.equal(bundle.metadata.doi, '10.1234/example');
	assert.deepEqual(bundle.dimensions, [128, 128]);
	assert.equal(bundle.imageReport.items[0].selection, 'preferred');
	await popup.locator('#more-btn').click();
	assert.equal(await popup.locator('#more-dropdown [data-i18n="addToObsidian"]').count(), 0);
	const fileAction = popup.locator('#more-dropdown [data-i18n="saveMarkdownWithImageLinks"]');
	assert.match(await fileAction.innerText(), /图片.*链接/);
	const single = await openSavePage(context, () => fileAction.click());
	await single.closed;
	const singleMarkdown = await settings.evaluate(async () => {
		const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('Literature_translation');
		return (await (await folder.getFileHandle('Synthetic paper.md')).getFile()).text();
	});
	assert.ok(singleMarkdown.includes(markdown));
	await popup.locator('#use-default-paper-directory').uncheck();
	const once = await openSavePage(context, () => popup.locator('#clip-btn').click());
	await once.page.locator('#authorize-save').waitFor();
	await once.page.evaluate(() => {
		window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('This paper only', { create: true });
	});
	await once.page.locator('#authorize-save').click();
	await once.closed;
	for (const action of ['saveMarkdownWithImageLinks', 'saveImageArchive']) {
		await popup.locator('#more-btn').click();
		const job = await openSavePage(context, () => popup.locator('[data-i18n="' + action + '"]').click());
		await job.page.locator('#authorize-save').waitFor();
		await job.page.evaluate(() => {
			window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('This paper only');
		});
		await job.page.locator('#authorize-save').click();
		await job.closed;
	}
	const chosen = await settings.evaluate(async () => {
		const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('This paper only');
		const md = await (await root.getFileHandle('Synthetic paper.md')).getFile();
		const zip = await (await root.getFileHandle('2025_Synthetic_paper__10.1234_example.zip')).getFile();
		return { md: await md.text(), zip: [...new Uint8Array(await zip.arrayBuffer())] };
	});
	assert.equal(chosen.md, singleMarkdown);
	const zipped = unzipSync(Uint8Array.from(chosen.zip));
	assert.equal(strFromU8(zipped['2025_Synthetic_paper__10.1234_example/paper.md']), bundle.original);
	assert.equal(await popup.locator('#more-dropdown .menu-item').count(), 4);
	assert.equal(await popup.locator('#copy-bibtex').count(), 1);

	await popup.locator('#paper-save-methods').filter({ hasText: folderAction + ' · ' + labels.paperMethodMarkdownSaved.message }).waitFor();
	await popup.setViewportSize({ width: 350, height: 540 });
	const bodyBox = await popup.locator('#note-content-field').boundingBox();
	const buttonBox = await popup.locator('#clip-btn').boundingBox();
	const methodsBox = await popup.locator('#paper-save-methods').boundingBox();
	assert.ok(bodyBox.height >= 60 && bodyBox.y + bodyBox.height <= buttonBox.y);
	assert.ok(methodsBox.y >= buttonBox.y + buttonBox.height && methodsBox.y + methodsBox.height <= 540);
	assert.equal(await popup.locator('#note-content-field').inputValue(), markdown);
	const otherPaper = await context.newPage();
	await otherPaper.goto('https://paper.example.org/another-article');
	const otherOpening = context.waitForEvent('page');
	await worker.evaluate(url => chrome.tabs.create({ url, active: false }), `${origin}/popup.html`);
	const otherEditor = await otherOpening;
	await otherEditor.waitForFunction(() => document.querySelector('#note-content-field')?.value.includes('Synthetic paper body.'));
	assert.equal(await otherEditor.locator('#paper-save-methods').isVisible(), false);
	assert.equal(await otherEditor.locator('#paper-save-details').isVisible(), false);
	assert.equal(await otherEditor.locator('#use-default-paper-directory').isChecked(), false);
	await otherEditor.close();
	await otherPaper.close();
	const chosenFiles = await settings.evaluate(async () => {
		const chosenRoot = await (await navigator.storage.getDirectory()).getDirectoryHandle('This paper only');
		const paper = await chosenRoot.getDirectoryHandle('2025_Synthetic_paper__10.1234_example');
		const names = [];
		for await (const name of paper.keys()) names.push(name);
		const md = await (await (await paper.getFileHandle('paper.md')).getFile()).text();
		const image = await (await (await paper.getDirectoryHandle('images')).getFileHandle('image-1.png')).getFile();
		return { names, md, imageSize: image.size };
	});
	assert.deepEqual(chosenFiles.names.sort(), bundle.entries.sort());
	assert.equal(chosenFiles.md, bundle.original);
	assert.ok(chosenFiles.imageSize > 0);
	await settings.reload();
	await settings.locator('#paper-directory-name').filter({ hasText: 'Literature_translation' }).waitFor();
	await article.bringToFront();
	await popup.locator('#use-default-paper-directory').check();
	await popup.locator('#note-name-field').fill('Renamed paper');
	const collision = await openSavePage(context, () => popup.locator('#clip-btn').click());
	await popup.locator('#image-archive-status').filter({ hasText: '已存在' }).waitFor();
	await collision.page.locator('#save-status').filter({ hasText: '相同 DOI' }).waitFor();
	assert.equal(await popup.locator('#note-content-field').inputValue(), markdown);
	assert.equal(await collision.page.locator('#retry-save').isVisible(), false);
	for (const [width, height] of [[1280, 900], [390, 844]]) {
		await collision.page.setViewportSize({ width, height });
		assert.equal(await collision.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
		await collision.page.screenshot({ path: path.join(directory, `duplicate-${width}.png`) });
	}
	await Promise.all([
		collision.closed,
		collision.page.locator('#keep-existing').click().catch(error => {
			if (!/Target .*closed/i.test(String(error))) throw error;
		}),
	]);
	await popup.locator('#image-archive-status').filter({ hasText: '已跳过本次保存' }).waitFor();
	const version = await openSavePage(context, () => popup.locator('#clip-btn').click());
	await version.page.locator('#save-new-version').click();
	await version.closed;
	const versions = await settings.evaluate(async () => {
		const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Literature_translation');
		const folders = []; for await (const [name, handle] of root.entries()) if (handle.kind === 'directory') folders.push(name);
		const original = await root.getDirectoryHandle('2025_Synthetic_paper__10.1234_example');
		return { folders, original: await (await (await original.getFileHandle('paper.md')).getFile()).text(),
			translation: await (await (await original.getFileHandle('paper.zh-CN.md')).getFile()).text(),
			metadata: JSON.parse(await (await (await original.getFileHandle('translation.json')).getFile()).text()) };
	});
	assert.equal(versions.folders.length, 2);
	assert.equal(versions.folders.filter(name => /^2025_Renamed_paper__10.1234_example__v_/.test(name)).length, 1);
	assert.equal(versions.original, bundle.original);
	assert.deepEqual(versions.metadata, bundle.metadata);
	assert.equal(versions.translation, '人工译文');
	// Separate synthetic roots keep the focus/permission cases independent of duplicate prompts.
	const chooseRoot = async name => {
		await settings.evaluate(name => { window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true }); }, name);
		await settings.locator('#choose-paper-directory').click();
		await settings.locator('#paper-directory-name').filter({ hasText: name }).waitFor();
	};
	await chooseRoot('Embedded_papers');
	// Exercise the actual cross-origin frame, not just a standalone popup. The
	// permission adapter below simulates prompts over OPFS; no personal grants.
	await context.addInitScript(() => {
		if (location.pathname === '/side-panel.html' && window.top !== window) {
			window.permissionCalls = 0;
			for (const method of ['queryPermission', 'requestPermission']) {
				FileSystemHandle.prototype[method] = async () => {
					window.permissionCalls++;
					throw new DOMException('Iframe permission call forbidden by QA', 'SecurityError');
				};
			}
		}
		if (location.pathname === '/paper-save.html' && localStorage.getItem('qa-permission') === 'prompt') {
			let state = 'prompt';
			window.permissionClicks = [];
			FileSystemHandle.prototype.queryPermission = async () => state;
			FileSystemHandle.prototype.requestPermission = async () => {
				window.permissionClicks.push(navigator.userActivation.isActive);
				localStorage.setItem('qa-permission-clicks', JSON.stringify(window.permissionClicks));
				state = window.permissionClicks.length === 1 ? 'denied' : 'granted';
				return state;
			};
		}
	});
	await article.bringToFront();
	await worker.evaluate(async () => {
		const [tab] = await chrome.tabs.query({ url: 'https://paper.example.org/article' });
		await chrome.tabs.sendMessage(tab.id, { action: 'toggle-iframe' });
	});
	const embedded = article.frameLocator('#obsidian-clipper-iframe');
	await embedded.locator('#note-content-field').filter({ visible: true }).waitFor();
	const frame = article.frames().find(frame => frame.url().includes('/side-panel.html'));
	await frame.waitForFunction(() => document.querySelector('#note-content-field')?.value.includes('Synthetic paper body.'));
	await worker.evaluate(() => {
		self.saveActivations = [];
		chrome.tabs.onActivated.addListener(({ tabId }) => self.saveActivations.push(tabId));
	});
	// Tab IDs are available without adding the broad `tabs` permission. URLs of
	// extension pages may be redacted from tabs.query even for this extension.
	const activeId = () => worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
	const articleId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://paper.example.org/article' }))[0].id);
	const settingsId = await settings.evaluate(async () => (await chrome.tabs.getCurrent()).id);
	const assertActive = async page => {
		await page.waitForFunction(async () => (await chrome.tabs.getCurrent()).active);
		assert.equal(await activeId(), await page.evaluate(async () => (await chrome.tabs.getCurrent()).id));
	};
	const openSave = async title => {
		await article.bringToFront();
		await article.setViewportSize({ width: 1280, height: 900 });
		await embedded.locator('#note-name-field').fill(title);
		await embedded.locator('#note-content-field').fill(markdown + '\n\nEdited in the embedded clipper.');
		await worker.evaluate(() => { self.saveActivations = []; });
		const next = context.waitForEvent('page').then(page => {
			page.on('pageerror', error => errors.push(error.message));
			return { page, closed: new Promise(resolve => page.once('close', resolve)) };
		});
		await folderButton(embedded).click();
		const save = await next.catch(async error => {
			await article.screenshot({ path: path.join(directory, 'embedded-failure.png') });
			throw new Error(`Save tab did not open (button: ${await embedded.locator('#clip-btn').innerText()}, errors: ${errors.join(', ')}): ${await embedded.locator('#image-archive-status').textContent()}`, { cause: error });
		});
		await save.page.waitForURL(`${origin}/paper-save.html#*`);
		assert.equal(await frame.evaluate(() => window.permissionCalls), 0);
		assert.match(await embedded.locator('#note-content-field').inputValue(), /Edited in the embedded clipper/);
		return save;
	};
	const readEmbedded = async (title, rootName = 'Embedded_papers') => settings.evaluate(async ({ title, rootName }) => {
		const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
		const folder = await root.getDirectoryHandle(`2025_${title}__10.1234_example`);
		return {
			markdown: await (await (await folder.getFileHandle('paper.md')).getFile()).text(),
			metadata: JSON.parse(await (await (await folder.getFileHandle('translation.json')).getFile()).text()),
			checks: JSON.parse(await (await (await folder.getFileHandle('checks.json')).getFile()).text()),
			imageSize: (await (await (await folder.getDirectoryHandle('images')).getFileHandle('image-1.png')).getFile()).size,
		};
	}, { title, rootName });
	let releaseImage;
	imageGate = new Promise(resolve => { releaseImage = resolve; });
	let [, save] = await Promise.all([waitForImage(), openSave('Embedded edited title')]);
	const savedUrl = save.page.url();
	await save.page.locator('#save-status').filter({ hasText: '正在下载图片' }).waitFor();
	assert.equal(await activeId(), articleId);
	assert.deepEqual(await worker.evaluate(() => self.saveActivations), []);
	assert.equal(await save.page.locator('#authorize-save').isVisible(), false);
	// Success must not steal focus back if the user switches tabs mid-save.
	await settings.bringToFront();
	await worker.evaluate(() => { self.saveActivations = []; });
	imageGate = undefined; releaseImage();
	await save.closed;
	await embedded.locator('#image-archive-status').filter({ hasText: '已保存：Embedded_papers/2025_Embedded_edited_title__10.1234_example' }).waitFor({ state: 'attached' });
	assert.match(await embedded.locator('#image-archive-status').textContent(), /checks.json/);
	assert.equal(await activeId(), settingsId);
	assert.deepEqual(await worker.evaluate(() => self.saveActivations), []);
	const embeddedBundle = await readEmbedded('Embedded_edited_title');
	assert.equal(embeddedBundle.checks.changes.editor, 'changed');
	assert.equal(embeddedBundle.checks.artifact.value, embeddedBundle.metadata.sourceVersion.value);
	assert.match(embeddedBundle.markdown, /Edited in the embedded clipper/);
	assert.match(embeddedBundle.markdown, /^---\r?\n/);
	assert.match(embeddedBundle.markdown, /images\/image-1.png/);
	assert.equal(embeddedBundle.imageSize, png.length);
	assert.equal(embeddedBundle.metadata.title, 'Embedded edited title');
	assert.equal(embeddedBundle.metadata.sourceUrl, 'https://paper.example.org/article');
	assert.equal(embeddedBundle.metadata.doi, '10.1234/example');
	assert.equal(embeddedBundle.metadata.archiveStatus, 'complete');
	assert.equal(await worker.evaluate(async () => (await chrome.storage.session.get('paperDirectorySaveDraft')).paperDirectorySaveDraft), undefined);
	const replay = await context.newPage();
	await replay.goto(savedUrl);
	await replay.locator('#save-status').filter({ hasText: '未重复保存' }).waitFor();
	assert.deepEqual(await readEmbedded('Embedded_edited_title'), embeddedBundle);
	await replay.close();
	save = await openSave('Embedded edited title');
	await save.page.locator('#save-status').filter({ hasText: '已存在' }).waitFor();
	await assertActive(save.page);
	await embedded.locator('#image-archive-status').filter({ hasText: '已存在' }).waitFor();
	assert.deepEqual(await readEmbedded('Embedded_edited_title'), embeddedBundle);
	await save.page.close();
	await embedded.locator('#image-archive-status').filter({ hasText: '已存在' }).waitFor();
	await chooseRoot('Permission_papers');
	await settings.evaluate(() => localStorage.setItem('qa-permission', 'prompt'));
	save = await openSave('Permission test');
	await save.page.locator('#save-status').filter({ hasText: '等待目录访问授权' }).waitFor();
	await assertActive(save.page);
	assert.deepEqual(await save.page.evaluate(() => window.permissionClicks), []);
	await save.page.setViewportSize({ width: 1280, height: 900 });
	await save.page.screenshot({ path: path.join(directory, 'save-desktop.png') });
	await save.page.setViewportSize({ width: 390, height: 844 });
	assert.equal(await save.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await save.page.screenshot({ path: path.join(directory, 'save-mobile.png') });
	await save.page.locator('#authorize-save').click();
	await save.page.locator('#save-status').filter({ hasText: '未获得目录写入权限' }).waitFor();
	assert.equal(await save.page.locator('#authorize-save').isVisible(), true);
	await save.page.locator('#authorize-save').click();
	await save.closed;
	await embedded.locator('#image-archive-status').filter({ hasText: '已保存：' }).waitFor({ state: 'attached' });
	assert.deepEqual(await settings.evaluate(() => JSON.parse(localStorage.getItem('qa-permission-clicks'))), [true, true]);
	assert.equal((await readEmbedded('Permission_test', 'Permission_papers')).metadata.archiveStatus, 'complete');
	save = await openSave('Cancelled permission test');
	await save.page.locator('#save-status').filter({ hasText: '等待目录访问授权' }).waitFor();
	await Promise.all([
		save.closed,
		save.page.locator('#close-save').click().catch(error => {
			if (!/Target .*closed/i.test(String(error))) throw error;
		}),
	]);
	await embedded.locator('#image-archive-status').filter({ hasText: '尚未确认保存结果' }).waitFor();
	await settings.evaluate(() => localStorage.removeItem('qa-permission'));
	assert.equal(await settings.evaluate(async () => {
		const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Permission_papers');
		for await (const name of root.keys()) if (name.includes('Cancelled_permission_test')) return true;
		return false;
	}), false);
	await settings.locator('#forget-paper-directory').click();
	await settings.locator('#paper-directory-name').filter({ hasText: '未设置' }).waitFor();
	const missing = await openSavePage(context, () => popup.locator('#clip-btn').click());
	await popup.locator('#image-archive-status').filter({ hasText: '请先在设置中选择' }).waitFor();
	await missing.page.close();
	assert.equal(await settings.evaluate(async () => {
		const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Literature_translation');
		const folder = await root.getDirectoryHandle('2025_Synthetic_paper__10.1234_example');
		return (await (await folder.getFileHandle('paper.zh-CN.md')).getFile()).text();
	}), '人工译文');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: true, screenshots: directory, checks: ['settings-picker-adapter', 'handle-persistence-after-reload', 'default-action', 'one-time-complete-folder', 'default-folder-retained', 'markdown-retains-image-links', 'popup-close-during-background-save', 'last-result-restored', 'real-files-and-image', 'collision-protection', 'forget-keeps-files', 'missing-directory', 'responsive-settings', 'cross-origin-embedded-handoff', 'background-save-without-focus-change', 'success-closes-and-reports-checks-to-editor', 'failure-and-permission-activate-save-page', 'failure-preserved-after-close', 'edited-snapshot-preserved', 'no-iframe-permission-call', 'no-reload-replay', 'simulated-permission-denial-and-user-gesture', 'cancel-before-writes', 'responsive-save-page'] }));
} finally { await context.close(); }
