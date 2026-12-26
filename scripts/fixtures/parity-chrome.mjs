// Run the built extension without a user profile. Only extension APIs, the
// directory picker and the responses to image requests are supplied by the test.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import LZ from 'lz-string';

const read = file => readFileSync(new URL('../../dev/' + file, import.meta.url), 'utf8');
const event = { addListener() {}, removeListener() {} };

function storage(data = {}) {
	return {
		get: async keys => structuredClone(keys == null ? data :
			Object.fromEntries([keys].flat().filter(k => Object.hasOwn(data, k)).map(k => [k, data[k]]))),
		set: async values => Object.assign(data, structuredClone(values)),
		remove: async key => { delete data[key]; },
		onChanged: event,
	};
}

// A fresh empty picker for each save. Capture the final committed bytes, including
// the transition from "writing" to "complete" in translation.json.
class Directory {
	kind = 'directory';
	children = new Map();
	constructor(name = 'paper-parity') { this.name = name; }
	async queryPermission() { return 'granted'; }
	async *entries() { yield* this.children; }
	async getDirectoryHandle(name, { create } = {}) {
		if (!this.children.has(name) && create) this.children.set(name, new Directory(name));
		const child = this.children.get(name);
		if (!child) throw new DOMException(name, 'NotFoundError');
		if (child.kind !== 'directory') throw new DOMException(name, 'TypeMismatchError');
		return child;
	}
	async getFileHandle(name, { create } = {}) {
		if (!this.children.has(name) && create) {
			const file = { kind: 'file', name, createWritable: async () => {
				let contents;
				return {
					write: async data => { contents = Buffer.from(data); },
					close: async () => { file.bytes = contents; }, abort: async () => {},
				};
			} };
			this.children.set(name, file);
		}
		const file = this.children.get(name);
		if (!file) throw new DOMException(name, 'NotFoundError');
		return file;
	}
	*files(prefix = '') {
		for (const [name, child] of this.children) {
			assert.ok(name && !/[\\/:]/.test(name) && !/^\.+$/.test(name), 'Unsafe extension filename');
			if (child.kind === 'directory') yield* child.files(prefix + name + '/');
			else yield [prefix + name, child.bytes];
		}
	}
}

function page(html, url, api, errors) {
	const virtualConsole = new VirtualConsole().on('jsdomError', e => errors.push(e))
		.on('error', (...args) => errors.push(new Error(args.join(' '))));
	// Never execute scripts or load external resources from the article.
	const { window } = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
	Object.assign(window, { chrome: api, browser: api, TextEncoder, TextDecoder, structuredClone, Response,
		ReadableStream, DOMException, matchMedia: () => ({ matches: false, addEventListener() {} }),
		ResizeObserver: class { observe() {} disconnect() {} } });
	Object.defineProperty(window, 'crypto', { value: crypto });
	Object.defineProperty(window.navigator, 'locks', { value: { request: async (_name, run) => run() } });
	return window;
}

async function waitFor(done, errors, message) {
	const deadline = Date.now() + 15000;
	while (!done()) {
		if (errors.length) throw errors[0];
		if (Date.now() > deadline) throw new Error(message());
		await pause(15);
	}
}

export async function saveChrome({ source, html, quality, format, imageResponse }) {
	const manifest = JSON.parse(read('manifest.json'));
	const messages = JSON.parse(read('_locales/en/messages.json'));
	const tab = { id: 42, windowId: 1, active: true, url: source };
	const template = { id: 'fixture', name: 'Paper', behavior: 'create', triggers: [new URL(source).origin + '/'],
		...JSON.parse(readFileSync(new URL('../in-app-paper.json', import.meta.url), 'utf8')), path: '', vault: '' };
	const sync = { template_list: [template.id], template_fixture: [LZ.compressToUTF16(JSON.stringify(template))],
		property_types: template.properties.map(({ name, type }) => ({ name, type })),
		migrationVersion: 1, useDefaultPaperDirectory: false, general_settings: {
			saveBehavior: format === 'zip' ? 'saveImageArchive' : 'savePaperDirectory',
		} };
	if (quality) sync.paperImageQuality = quality;
	const session = {};
	const errors = [];
	const runtime = { id: 'parity', getURL: file => 'https://extension.invalid/' + file, getManifest: () => manifest, onMessage: event };
	const api = { runtime, storage: { local: storage({ language: 'en' }), sync: storage(sync), session: storage(session), onChanged: event },
		i18n: { getUILanguage: () => 'en', getMessage: key => messages[key]?.message ?? key },
		commands: { getAll: async () => Object.keys(manifest.commands).map(name => ({ name })) } };
	let onRequest, saveUrl, editor, save;
	const article = page(html, source, { ...api, runtime: { ...runtime, onMessage: { addListener: fn => { onRequest = fn; } },
		sendMessage: async () => {} } }, errors);
	const directory = new Directory();
	const status = () => session.paperSaveLastResult;
	try {
		article.eval(read('content.js'));
		assert.equal(typeof onRequest, 'function', 'content.js did not initialize');
		api.tabs = { onActivated: event, onUpdated: event, onRemoved: event, query: async () => [tab], get: async () => tab,
			getCurrent: async () => ({ id: 43 }), update: async () => {}, create: async ({ url }) => { saveUrl = url; return { id: 43 }; } };
		runtime.sendMessage = async request => {
			if (request.action === 'getActiveTab') return { tabId: tab.id };
			if (request.action === 'getTabInfo') return { success: true, tab };
			if (request.action === 'paperDirectorySaveStatus') return;
			if (request.action === 'sendMessageToTab' && request.message.action === 'getPageContent') {
				return new Promise((resolve, reject) => {
					if (onRequest(request.message, {}, data => resolve(structuredClone(data))) !== true) reject(new Error('No content response'));
				});
			}
			throw new Error('Unexpected message: ' + request.action);
		};
		const file = format === 'zip' ? 'side-panel.html' : 'popup.html';
		editor = page(read(file), runtime.getURL(file), api, errors);
		editor.eval(read('popup.js'));
		const field = selector => editor.document.querySelector(selector);
		await waitFor(() => field('#note-content-field').value && field('#clip-btn').onclick, errors, () => file + ' not ready');
		assert.equal(field('#paper-image-quality').value, quality ?? 'hd-original');
		field('#clip-btn').click();
		await waitFor(() => saveUrl, errors, () => 'No save handoff: ' + field('#image-archive-status').textContent);
		assert.equal(saveUrl, runtime.getURL('paper-save.html#') + session.paperDirectorySaveDraft.id);
		assert.equal(session.paperDirectorySaveDraft.input.format, format);
		save = page(read('paper-save.html'), saveUrl, api, errors);
		save.showDirectoryPicker = async () => directory;
		save.fetch = imageResponse;
		// PLOS transfers use a CSP-restricted iframe. Supply its fetch adapter
		// before the load event fires, keeping the production URL/byte checks.
		const body = save.document.body;
		const append = body.append.bind(body);
		body.append = (...nodes) => {
			append(...nodes);
			for (const node of nodes) if (node.localName === 'iframe') node.contentWindow.fetch = imageResponse;
		};
		save.eval(read('paper-save.js'));
		const button = save.document.querySelector('#authorize-save');
		const describe = () => status()?.message ?? save.document?.querySelector('#save-status')?.textContent ?? 'Save page closed';
		await waitFor(() => !button.hidden || status(), errors, describe);
		button.click();
		await waitFor(status, errors, describe);
		assert.ok(['saved', 'saved-warning'].includes(status().state), describe());
		assert.equal(status().source, source);
		if (errors.length) throw errors[0];
		assert.equal(directory.children.size, 1);
		const [result] = directory.children.values();
		assert.ok(result.name && !/[\\/:]/.test(result.name) && !/^\.+$/.test(result.name), 'Unsafe archive name');
		assert.equal(result.kind, format === 'zip' ? 'file' : 'directory');
		return result.kind === 'file' ? { name: result.name, zip: result.bytes } :
			{ name: result.name, files: new Map(result.files()) };
	} finally {
		save?.close();
		editor?.close();
		article.close();
	}
}
