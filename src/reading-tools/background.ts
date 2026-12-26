import browser from 'webextension-polyfill';
import { isBlankPage, isValidUrl } from '../utils/active-tab-manager';
import type { TextHighlightData } from '../utils/highlighter';
import { debounce } from '../utils/debounce';
import { debugLog } from '../utils/debug';
import { incrementStat } from '../utils/storage-utils';
import { hasStoredHighlights } from '../utils/url-utils';
import { openReaderMarkdownSave } from '../utils/paper-directory-handoff';

type Services = {
	ensureContentScriptLoadedInBackground(tabId: number): Promise<void>;
	sendMessageToContentScript(tabId: number, message: unknown): Promise<any>;
	routeMessageToTab(tabId: number, message: unknown): Promise<any>;
	debouncedUpdateContextMenu(tabId: number): void;
};

// Only loaded by builds that ship the reader and highlighter.
export function installReadingTools(services: Services) {
	const { ensureContentScriptLoadedInBackground, sendMessageToContentScript, routeMessageToTab, debouncedUpdateContextMenu } = services;
	let highlighterModeState: { [tabId: number]: boolean } = {};
	let readerModeState: { [tabId: number]: boolean } = {};
	let hasHighlights = false;
	let popupPorts: { [tabId: number]: browser.Runtime.Port } = {};
	// Highlighter mode changes wait on lazy injection, so run them one at a time
	// per tab. Otherwise two quick toggles both read the same starting state.
	const highlighterModeQueues = new Map<number, Promise<unknown>>();

	function queueHighlighterModeChange<T>(tabId: number, change: () => Promise<T>): Promise<T> {
		const previous = highlighterModeQueues.get(tabId) ?? Promise.resolve();
		const next = previous.catch(() => {}).then(change);
		highlighterModeQueues.set(tabId, next);
		next.catch(() => {}).then(() => {
			if (highlighterModeQueues.get(tabId) === next) {
				highlighterModeQueues.delete(tabId);
			}
		});
		return next;
	}

	async function loadContentScriptForHighlights(tabId: number, rawUrl: string): Promise<boolean> {
		const [syncData, localData] = await Promise.all([
			browser.storage.sync.get('highlighter_settings'),
			browser.storage.local.get('highlights'),
		]);
		const highlighterSettings = syncData.highlighter_settings as { alwaysShowHighlights?: boolean } | undefined;
		if ((highlighterSettings?.alwaysShowHighlights ?? true) === false) {
			return false;
		}

		if (!hasStoredHighlights(localData.highlights, rawUrl)) {
			return false;
		}

		await ensureContentScriptLoadedInBackground(tabId);
		return true;
	}

	function getHighlighterModeForTab(tabId: number): boolean {
		return highlighterModeState[tabId] ?? false;
	}

	function getReaderModeForTab(tabId: number): boolean {
		return readerModeState[tabId] ?? false;
	}

	function isReaderPageUrl(url: string | undefined): string | null {
		if (!url) return null;
		const readerPagePrefix = browser.runtime.getURL('reader.html');
		if (url.startsWith(readerPagePrefix)) {
			try {
				const parsed = new URL(url);
				return parsed.searchParams.get('url');
			} catch {}
		}
		return null;
	}

	async function exitReaderPageIfNeeded(tabId: number, readerUrl?: string): Promise<boolean> {
		let originalUrl: string | null = null;
		try {
			const tab = await browser.tabs.get(tabId);
			originalUrl = isReaderPageUrl(tab.url);
		} catch {}

		// Fallback: the embedded clipper passes the reader URL when
		// tabs.get() can't access the extension page URL
		if (!originalUrl && readerUrl) {
			originalUrl = isReaderPageUrl(readerUrl);
		}

		if (originalUrl) {
			await browser.tabs.update(tabId, { url: originalUrl });
			readerModeState[tabId] = false;
			debouncedUpdateContextMenu(tabId);
			return true;
		}
		return false;
	}
	browser.tabs.onRemoved.addListener((tabId) => {
			delete highlighterModeState[tabId];
			highlighterModeQueues.delete(tabId);
			delete readerModeState[tabId];
	});

	// Check if a popup is open for a given tab
	function isPopupOpen(tabId: number): boolean {
		return popupPorts.hasOwnProperty(tabId);
	}

	browser.runtime.onConnect.addListener((port) => {
		if (port.name === 'popup') {
			const tabId = port.sender?.tab?.id;
			if (tabId) {
				popupPorts[tabId] = port;
				port.onDisconnect.addListener(() => {
					delete popupPorts[tabId];
				});
			}
		}
	});

	async function sendMessageToPopup(tabId: number, message: any): Promise<void> {
		if (isPopupOpen(tabId)) {
			try {
				await popupPorts[tabId].postMessage(message);
			} catch (error) {
				console.warn(`Error sending message to popup for tab ${tabId}:`, error);
			}
		}
	}

	// Safari: route fetch through native messaging (URLSession in Swift).
	// Called from the background script where sendNativeMessage works reliably.
	async function nativeFetch(url: string, options?: any): Promise<{ ok: boolean; status: number; text: string; error?: string }> {
		try {
			const result = await browser.runtime.sendNativeMessage('application.id', {
				type: 'fetchRequest',
				url,
				method: options?.method || 'GET',
				headers: options?.headers || {},
				body: options?.body || null,
			}) as { ok: boolean; status: number; text: string; error?: string };
			return result || { ok: false, status: 0, text: '', error: 'Empty native response' };
		} catch (err) {
			return { ok: false, status: 0, text: '', error: (err as Error).message };
		}
	}

	// Fetch proxy for extension pages (reader, highlights).
	// Returns a Promise for the webextension-polyfill.
	// On Firefox MV3, host_permissions require explicit user grant —
	// callers detect CORS_PERMISSION_NEEDED and prompt via permissions.request().
	browser.runtime.onMessage.addListener((request: unknown) => {
		if (typeof request !== 'object' || request === null) return;
		if ((request as any).action !== 'fetchProxy') return;
		const { url, options } = request as { url: string; options?: any };
		const fetchOptions: RequestInit = {};
		if (options?.method) fetchOptions.method = options.method;
		if (options?.headers) fetchOptions.headers = options.headers;
		if (options?.body) fetchOptions.body = options.body;
		return fetch(url, fetchOptions)
			.then(async (resp) => {
				const text = await resp.text();
				// If YouTube returns bot-detection HTML, try native messaging (Safari)
				if (!resp.ok && (text.includes('Sorry') || text.includes('<html')) && typeof browser.runtime.sendNativeMessage === 'function') {
					return nativeFetch(url, options);
				}
				return { ok: resp.ok, status: resp.status, text, finalUrl: resp.url };
			})
			.catch(async () => {
				// CORS failure — try native messaging (Safari), else report permission needed
				if (typeof browser.runtime.sendNativeMessage === 'function') {
					return nativeFetch(url, options);
				}
				return { ok: false, status: 0, text: '', error: 'CORS_PERMISSION_NEEDED' };
			});
	});

	browser.runtime.onMessage.addListener((request: unknown, sender: browser.Runtime.MessageSender, sendResponse: (response?: any) => void): true | undefined => {
		if (typeof request !== 'object' || request === null) return;
		const typedRequest = request as { action: string; isActive?: boolean; hasHighlights?: boolean; tabId?: number; text?: string; section?: string; readerUrl?: string; url?: string };
		if (typedRequest.action === 'loadContentScriptForHighlights') {
			const tabId = sender.tab?.id;
			if (!tabId || !typedRequest.url) {
				sendResponse({ success: false, loaded: false });
				return true;
			}
			loadContentScriptForHighlights(tabId, typedRequest.url)
				.then((loaded) => sendResponse({ success: true, loaded }))
				.catch((error) => sendResponse({
					success: false,
					loaded: false,
					error: error instanceof Error ? error.message : String(error),
				}));
			return true;
		}
		if (typedRequest.action === "highlighterModeChanged" && sender.tab && typedRequest.isActive !== undefined) {
			const tabId = sender.tab.id;
			if (tabId) {
				highlighterModeState[tabId] = typedRequest.isActive;
				sendMessageToPopup(tabId, { action: "updatePopupHighlighterUI", isActive: typedRequest.isActive });
				debouncedUpdateContextMenu(tabId);
			}
		}

		if (typedRequest.action === "readerModeChanged" && sender.tab && typedRequest.isActive !== undefined) {
			const tabId = sender.tab.id;
			if (tabId) {
				readerModeState[tabId] = typedRequest.isActive;
				debouncedUpdateContextMenu(tabId);
			}
			if (typedRequest.isActive === true) {
				incrementStat('readerMode', undefined, undefined, sender.tab.url, sender.tab.title)
					.catch((error) => debugLog('Reader', 'Failed to record reader mode stat:', error));
			}
		}

		if (typedRequest.action === "highlightsCleared" && sender.tab) {
			hasHighlights = false;
			debouncedUpdateContextMenu(sender.tab.id!);
		}

		if (typedRequest.action === "updateHasHighlights" && sender.tab && typedRequest.hasHighlights !== undefined) {
			hasHighlights = typedRequest.hasHighlights;
			debouncedUpdateContextMenu(sender.tab.id!);
		}

		if (typedRequest.action === "getHighlighterMode") {
			const tabId = typedRequest.tabId || sender.tab?.id;
			if (tabId) {
				sendResponse({ isActive: getHighlighterModeForTab(tabId) });
			} else {
				sendResponse({ isActive: false });
			}
			return true;
		}

		if (typedRequest.action === "getReaderMode") {
			const tabId = typedRequest.tabId || sender.tab?.id;
			if (tabId) {
				sendResponse({ isActive: getReaderModeForTab(tabId) });
			} else {
				sendResponse({ isActive: false });
			}
			return true;
		}

		if (typedRequest.action === "toggleHighlighterMode" && typedRequest.tabId) {
			toggleHighlighterMode(typedRequest.tabId)
				.then(newMode => sendResponse({ success: true, isActive: newMode }))
				.catch(error => sendResponse({ success: false, error: error.message }));
			return true;
		}
		if (typedRequest.action === "toggleReaderMode" && typedRequest.tabId) {
			const tabId = typedRequest.tabId;
			(async () => {
				// Check if the tab is on the extension's reader.html page
				const wasReaderPage = await exitReaderPageIfNeeded(tabId, typedRequest.readerUrl);
				if (wasReaderPage) {
					sendResponse({ success: true, isActive: false });
					return;
				}
				sendResponse(await toggleReaderModeInTab(tabId));
			})().catch(() => {
				// Page may have reloaded before responding (reader restore)
				sendResponse({ success: true, isActive: false });
			});
			return true;
		}
		if (typedRequest.action === "openHighlights") {
			const domain = (typedRequest as any).domain;
			const query = domain ? `?domain=${encodeURIComponent(domain)}` : '';
			browser.tabs.create({ url: browser.runtime.getURL(`highlights.html${query}`) });
			sendResponse({ success: true });
			return true;
		}
		if (typedRequest.action === "copyMarkdownToClipboard" || typedRequest.action === "saveMarkdownToFile") {
			if (sender.tab?.id) {
				const source = sender.url;
				routeMessageToTab(sender.tab.id, { action: typedRequest.action })
					.then(async result => {
						if (typedRequest.action === 'saveMarkdownToFile') {
							if (!source || result?.source !== source || !result.success || typeof result.markdown !== 'string' || typeof result.title !== 'string') {
								throw new Error('Could not capture the current reader article');
							}
							await openReaderMarkdownSave(source, result.title, result.markdown);
						}
						sendResponse({success: true});
					})
					.catch((error) => sendResponse({success: false, error: error instanceof Error ? error.message : String(error)}));
				return true;
			}
		}
		if (typedRequest.action === "openReaderPage") {
			const articleUrl = (typedRequest as any).url;
			if (articleUrl && sender.tab?.id) {
				const readerUrl = browser.runtime.getURL('reader.html?url=' + encodeURIComponent(articleUrl));
				browser.tabs.update(sender.tab.id, { url: readerUrl })
					.then(() => sendResponse({ success: true }))
					.catch((error) => sendResponse({ success: false, error: error instanceof Error ? error.message : String(error) }));
			} else {
				sendResponse({ success: false, error: 'Missing URL or tab' });
			}
			return true;
		}
	});

	browser.commands.onCommand.addListener(async (command, tab) => {
		if (command !== 'toggle_highlighter' && command !== 'toggle_reader') return;
		const target = tab?.id ? tab : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
		if (!target?.id) return;
		if (command === 'toggle_highlighter') await toggleHighlighterMode(target.id);
		else await toggleReaderModeInTab(target.id);
	});

	function menuItems(currentTabId: number): { id: string; title: string; contexts: browser.Menus.ContextType[] }[] {
		const isHighlighterMode = getHighlighterModeForTab(currentTabId);
		const isReaderMode = getReaderModeForTab(currentTabId);
		return [
				{
					id: isReaderMode ? "exit-reader" : "enter-reader",
					title: isReaderMode ? browser.i18n.getMessage('disableReader') : browser.i18n.getMessage('readerOn'),
					contexts: ["page", "selection"]
				},
				{
					id: isHighlighterMode ? "exit-highlighter" : "enter-highlighter",
					title: isHighlighterMode ? browser.i18n.getMessage('disableHighlighter') : browser.i18n.getMessage('highlighterOn'),
					contexts: ["page","image", "video", "audio"]
				},
				{
					id: "highlight-selection",
					title: "Add to highlights",
					contexts: ["selection"]
				},
				{
					id: "highlight-element",
					title: "Add to highlights",
					contexts: ["image", "video", "audio"]
				},
		];
	}

	browser.contextMenus.onClicked.addListener(async (info, tab) => {
		if (!tab?.id) return;
		switch (info.menuItemId) {
			case 'enter-highlighter': return setHighlighterMode(tab.id, true);
			case 'exit-highlighter': return setHighlighterMode(tab.id, false);
			case 'highlight-selection': return highlightSelection(tab.id, info);
			case 'highlight-element': return highlightElement(tab.id, info);
			case 'enter-reader':
			case 'exit-reader': await toggleReaderModeInTab(tab.id);
		}
	});

	const debouncedPaintHighlights = debounce(async (tabId: number) => {
		if (!getHighlighterModeForTab(tabId)) {
			await setHighlighterMode(tabId, false);
		}
		await paintHighlights(tabId);
	}, 250);

	async function paintHighlights(tabId: number) {
		try {
			const tab = await browser.tabs.get(tabId);
			if (!tab || !tab.url || !isValidUrl(tab.url) || isBlankPage(tab.url)) {
				return;
			}

			await sendMessageToContentScript(tabId, { action: "paintHighlights" });

		} catch (error) {
			console.error('Error painting highlights:', error);
		}
	}

	function setHighlighterMode(tabId: number, activate: boolean): Promise<void> {
		return queueHighlighterModeChange(tabId, () => applyHighlighterMode(tabId, activate));
	}

	async function applyHighlighterMode(tabId: number, activate: boolean) {
		try {
			// First, check if the tab exists
			const tab = await browser.tabs.get(tabId);
			if (!tab || !tab.url) {
				return;
			}

			// Check if the URL is valid and not a blank page
			if (!isValidUrl(tab.url) || isBlankPage(tab.url)) {
				return;
			}

			highlighterModeState[tabId] = activate;
			await sendMessageToContentScript(tabId, { action: "setHighlighterMode", isActive: activate });
			debouncedUpdateContextMenu(tabId);
			await sendMessageToPopup(tabId, { action: "updatePopupHighlighterUI", isActive: activate });

		} catch (error) {
			console.error('Error setting highlighter mode:', error);
			// If there's an error, assume highlighter mode should be off
			highlighterModeState[tabId] = false;
			debouncedUpdateContextMenu(tabId);
			await sendMessageToPopup(tabId, { action: "updatePopupHighlighterUI", isActive: false });
		}
	}

	function toggleHighlighterMode(tabId: number): Promise<boolean> {
		return queueHighlighterModeChange(tabId, () => applyHighlighterToggle(tabId));
	}

	async function applyHighlighterToggle(tabId: number): Promise<boolean> {
		try {
			const currentMode = getHighlighterModeForTab(tabId);
			const newMode = !currentMode;
			await sendMessageToContentScript(tabId, { action: "setHighlighterMode", isActive: newMode });
			highlighterModeState[tabId] = newMode;
			debouncedUpdateContextMenu(tabId);
			await sendMessageToPopup(tabId, { action: "updatePopupHighlighterUI", isActive: newMode });
			return newMode;
		} catch (error) {
			console.error('Error toggling highlighter mode:', error);
			throw error;
		}
	}

	async function highlightSelection(tabId: number, info: browser.Menus.OnClickData) {
		const highlightData: Partial<TextHighlightData> = {
			id: Date.now().toString(),
			type: 'text',
			content: info.selectionText || '',
		};

		await sendMessageToContentScript(tabId, {
			action: "highlightSelection",
			isActive: true,
			highlightData,
		});
		highlighterModeState[tabId] = true;
		hasHighlights = true;
		debouncedUpdateContextMenu(tabId);
	}

	async function highlightElement(tabId: number, info: browser.Menus.OnClickData) {
		await sendMessageToContentScript(tabId, {
			action: "highlightElement",
			isActive: true,
			targetElementInfo: {
				mediaType: info.mediaType === 'image' ? 'img' : info.mediaType,
				srcUrl: info.srcUrl,
				pageUrl: info.pageUrl
			}
		});
		highlighterModeState[tabId] = true;
		hasHighlights = true;
		debouncedUpdateContextMenu(tabId);
	}

	async function toggleReaderModeInTab(tabId: number): Promise<{ success?: boolean; isActive?: boolean }> {
		await ensureContentScriptLoadedInBackground(tabId);
		await injectReaderScript(tabId);
		const response = await browser.tabs.sendMessage(tabId, { action: "toggleReaderMode" }) as { success?: boolean; isActive?: boolean };
		if (response?.success) {
			readerModeState[tabId] = response.isActive ?? false;
			debouncedUpdateContextMenu(tabId);
		}
		return response;
	}

	async function injectReaderScript(tabId: number) {
		try {
			await browser.scripting.insertCSS({
				target: { tabId },
				files: ['reader.css']
			});
			await browser.scripting.insertCSS({
				target: { tabId },
				files: ['highlighter.css']
			}).catch(() => {});

			// Inject scripts in sequence for all browsers
			await browser.scripting.executeScript({
				target: { tabId },
				files: ['browser-polyfill.min.js']
			});
			await browser.scripting.executeScript({
				target: { tabId },
				files: ['reader-script.js']
			});

			return true;
		} catch (error) {
			console.error('Error injecting reader script:', error);
			return false;
		}
	}

	return { menuItems, isReaderPageUrl, toggleReaderModeInTab, debouncedPaintHighlights };
}
