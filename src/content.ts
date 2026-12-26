import browser from './utils/browser-polyfill';
import { getDomain } from './utils/string-utils';
import { extractContentBySelector as extractContentBySelectorShared } from './utils/shared';
import Defuddle from 'defuddle';
import { prepareDocumentForExtraction } from './utils/publisher-figures';
import { assertMathPreserved, retainMathForSnapshot } from './utils/paper-math.mjs';
import { createMarkdownContent } from 'defuddle/full';
import { flattenShadowDom } from './utils/flatten-shadow-dom';
import { serializeChildren } from './utils/dom-utils';
import { debugLog } from './utils/debug';
import { updateSidebarWidth, addResizeHandle, cleanupResizeHandlers } from './utils/iframe-resize';
import { parseForClip } from './utils/clip-utils';
import { captureDocumentWithMath } from './utils/page-html-export';
import { expandHighWirePreprintTables, readHighWireExtendedTables } from './utils/biorxiv';

declare const PAPER_CLIPPER_BUILD: string;

declare global {
	interface Window {
		obsidianClipperGeneration?: number;
	}
}

async function captureDocumentForClip(document: Document, scope: 'all' | 'body' = 'all'): Promise<Document> {
	const source = document.URL;
	return expandHighWirePreprintTables(await captureDocumentWithMath(document), source, scope);
}

// IIFE to scope variables and allow safe re-execution
(function() {
	// Bump the generation counter on every injection. Older listeners close
	// over their own generation value and bail out when they see a newer one,
	// so a zombie content script (runtime invalidated after extension update)
	// will silently yield to the freshly-injected instance.
	window.obsidianClipperGeneration = (window.obsidianClipperGeneration ?? 0) + 1;
	const myGeneration = window.obsidianClipperGeneration;

	debugLog('Clipper', 'Initializing content script, generation', myGeneration);

	const readingTools = process.env.PAPER_CLIPPER_READING === 'true'
		? (require('./reading-tools/content') as typeof import('./reading-tools/content')).installReadingTools()
		: undefined;
	const iframeId = 'obsidian-clipper-iframe';
	const containerId = 'obsidian-clipper-container';

	function removeContainer(container: HTMLElement) {
		container.classList.add('is-closing');
		updateSidebarWidth(document, null);
		cleanupResizeHandlers(document);
		container.addEventListener('animationend', () => {
			container.remove();
			readingTools?.highlighter.repositionHighlights();
		}, { once: true });
	}

	async function toggleIframe() {
		const existingContainer = document.getElementById(containerId);
		if (existingContainer) {
			removeContainer(existingContainer);
			return;
		}

		await ensurePanelCSS();

		const container = document.createElement('div');
		container.id = containerId;
		container.classList.add('is-open');

		const { clipperIframeWidth, clipperIframeHeight } = await browser.storage.local.get(['clipperIframeWidth', 'clipperIframeHeight']);
		if (document.getElementById(containerId)) return; // Another open request finished while awaiting CSS or storage.
		if (clipperIframeWidth) {
			container.style.width = `${clipperIframeWidth}px`;
		}
		if (clipperIframeHeight) {
			container.style.height = `${clipperIframeHeight}px`;
		}

		const iframe = document.createElement('iframe');
		iframe.id = iframeId;
		iframe.allow = 'clipboard-write; web-share';
		iframe.src = browser.runtime.getURL('side-panel.html?context=iframe');
		container.appendChild(iframe);

		const resizeCallbacks = readingTools ? {
			onResize: () => readingTools.highlighter.repositionHighlights(),
			onResizeEnd: () => readingTools.highlighter.repositionHighlights(),
		} : undefined;
		addResizeHandle(document, container, 'w', resizeCallbacks);
		addResizeHandle(document, container, 's', resizeCallbacks);
		addResizeHandle(document, container, 'sw', resizeCallbacks);

		document.body.appendChild(container);
		updateSidebarWidth(document, container);
		if (readingTools) container.addEventListener('animationend', () => readingTools.highlighter.repositionHighlights(), { once: true });
	}

	// Firefox
	if (readingTools) browser.runtime.sendMessage({ action: "contentScriptLoaded" });

	interface ContentResponse {
		sourceUrl: string;
		content: string;
		selectedHtml: string;
		extractedContent: { [key: string]: string };
		schemaOrgData: any;
		fullHtml: string;
		highlights: string[];
		title: string;
		description: string;
		domain: string;
		favicon: string;
		image: string;
		parseTime: number;
		published: string;
		author: string;
		site: string;
		wordCount: number;
		language: string;
		metaTags: { name?: string | null; property?: string | null; content: string | null }[];
	}

	const initializationPromise = readingTools?.ready ?? Promise.resolve();

	browser.runtime.onMessage.addListener((request: any, sender, sendResponse) => {
		// If a newer generation of this content script has been injected,
		// yield to it rather than responding from a potentially stale context.
		if (window.obsidianClipperGeneration !== myGeneration) {
			return;
		}

		if (request.action === "ping") {
			initializationPromise.then(() => sendResponse({}));
			return true;
		}

		if (request.action === "toggle-iframe") {
			toggleIframe().then(
				() => sendResponse({ success: true }),
				error => sendResponse({ success: false, error: String(error) })
			);
			return true;
		}

		if (request.action === "close-iframe") {
			const existingContainer = document.getElementById(containerId);
			if (existingContainer) {
				removeContainer(existingContainer);
			}
			return;
		}

		if (request.action === "copy-text-to-clipboard") {
			const textArea = document.createElement("textarea");
			textArea.value = request.text;
			document.body.appendChild(textArea);
			textArea.select();
			try {
				document.execCommand('copy');
				sendResponse({success: true});
			} catch (err) {
				sendResponse({success: false});
			}
			document.body.removeChild(textArea);
			return true;
		}

		if (request.action === "copyMarkdownToClipboard") {
			flattenShadowDom(document).then(async () => {
				try {
					const defuddled = parseForClip(await captureDocumentForClip(document));

					// Convert HTML content to markdown
					const markdown = createMarkdownContent(defuddled.content, document.URL);

					// Copy to clipboard
					const textArea = document.createElement("textarea");
					textArea.value = markdown;
					document.body.appendChild(textArea);
					textArea.select();
					document.execCommand('copy');
					document.body.removeChild(textArea);

					sendResponse({ success: true });
				} catch (err) {
					console.error('Failed to copy markdown to clipboard:', err);
					sendResponse({ success: false, error: (err as Error).message });
				}
			});
			return true;
		}

		if (readingTools && request.action === "saveMarkdownToFile") {
			flattenShadowDom(document).then(async () => {
				try {
					const defuddled = parseForClip(await captureDocumentForClip(document));
					const markdown = createMarkdownContent(defuddled.content, document.URL);
					const title = defuddled.title || document.title || 'Untitled';
					sendResponse({ success: true, title, markdown, source: document.URL });
				} catch (err) {
					console.error('Failed to save markdown file:', err);
					sendResponse({ success: false, error: (err as Error).message });
				}
			});
			return true;
		}

		if (request.action === 'getExtendedPaperTables') {
			const source = document.URL;
			if (request.source !== source) return;
			readHighWireExtendedTables(document, source).then(tables => {
				sendResponse(document.URL === source ? tables.map(({ url, html }) => ({ url, markdown: createMarkdownContent(html, source) })) : []);
			}).catch(() => sendResponse([]));
			return true;
		}

		if (request.action === "getPageContent") {
			const sourceUrl = document.URL;
			const captureStartedAt = new Date().toISOString();
			// Flatten shadow DOM before extraction (async, needs main world)
			const flattenTimeout = new Promise<void>(resolve => setTimeout(resolve, 3000));
			Promise.race([flattenShadowDom(document), flattenTimeout]).then(async () => {
				let selectedHtml = '';
				const selection = window.getSelection();

				if (selection && selection.rangeCount > 0) {
					const range = selection.getRangeAt(0);
					const clonedSelection = range.cloneContents();
					const div = document.createElement('div');
					div.appendChild(clonedSelection);
					selectedHtml = serializeChildren(div);
				}

				// Use parseAsync to ensure async variables like {{transcript}} are available.
				// If it hangs (e.g. another extension has corrupted fetch), fall back to sync parse.
				const extractionDoc = await captureDocumentForClip(document, 'body');
				const defuddle = new Defuddle(prepareDocumentForExtraction(extractionDoc, document.URL), { url: document.URL });
				const parseTimeout = new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error('parseAsync timeout')), 8000)
				);
				const defuddled = await Promise.race([defuddle.parseAsync(), parseTimeout])
					.catch(() => defuddle.parse());
				assertMathPreserved(extractionDoc, createMarkdownContent(defuddled.content, document.URL));
				const extractedContent: { [key: string]: string } = {
					...defuddled.variables,
				};

				// Create a new DOMParser
				const parser = new DOMParser();
				// Parse the document's HTML
				const doc = parser.parseFromString(extractionDoc.documentElement.outerHTML, 'text/html');
				retainMathForSnapshot(doc);

				// Remove all script and style elements
				doc.querySelectorAll('script, style').forEach(el => el.remove());

				// Remove style attributes from all elements
				doc.querySelectorAll('*').forEach(el => el.removeAttribute('style'));

				// Convert all relative URLs to absolute
				doc.querySelectorAll('[src], [href]').forEach(element => {
					['src', 'href', 'srcset'].forEach(attr => {
						const value = element.getAttribute(attr);
						if (!value) return;

						if (attr === 'srcset') {
							const newSrcset = value.split(',').map(src => {
								const [url, size] = src.trim().split(' ');
								try {
									const absoluteUrl = new URL(url, document.baseURI).href;
									return `${absoluteUrl}${size ? ' ' + size : ''}`;
								} catch (e) {
									return src;
								}
							}).join(', ');
							element.setAttribute(attr, newSrcset);
						} else if (!value.startsWith('http') && !value.startsWith('data:') && !value.startsWith('#') && !value.startsWith('//')) {
							try {
								const absoluteUrl = new URL(value, document.baseURI).href;
								element.setAttribute(attr, absoluteUrl);
							} catch (e) {
								console.warn(`Failed to process ${attr} URL:`, value);
							}
						}
					});
				});

				// Get the modified HTML without scripts, styles, and style attributes
				const cleanedHtml = doc.documentElement.outerHTML;

				if (document.URL !== sourceUrl) throw new Error("htmlExportPageChanged");
				const response: ContentResponse = {
					sourceUrl,
					author: defuddled.author,
					content: defuddled.content,
					description: defuddled.description,
					domain: getDomain(document.URL),
					extractedContent: extractedContent,
					favicon: defuddled.favicon,
					fullHtml: cleanedHtml,
					highlights: readingTools?.highlighter.getHighlights() ?? [],
					image: defuddled.image,
					language: defuddled.language || '',
					parseTime: defuddled.parseTime,
					published: defuddled.published,
					schemaOrgData: defuddled.schemaOrgData,
					selectedHtml: selectedHtml,
					site: defuddled.site,
					title: defuddled.title,
					wordCount: defuddled.wordCount,
					metaTags: defuddled.metaTags || []
				};
				if (defuddled.title) readingTools?.highlighter.setPageTitle(defuddled.title);
				readingTools?.highlighter.updatePageDomainSettings({ site: defuddled.site, favicon: defuddled.favicon });
				sendResponse(response);
			}).catch((error: unknown) => {
				if (error instanceof Error && 'code' in error && error.code === 'formula-preservation') {
					console.warn('[Paper Clipper] Extraction stopped:', error.message, { captureStartedAt, build: PAPER_CLIPPER_BUILD,
						formulaPreservation: 'formulaPreservation' in error ? error.formulaPreservation : undefined });
				} else console.error('[Paper Clipper] getPageContent error:', error);
				sendResponse({ success: false, error: error instanceof Error ? error.message : String(error),
					formulaPreservation: error instanceof Error && 'formulaPreservation' in error ? error.formulaPreservation : undefined,
					code: error instanceof Error && 'code' in error ? error.code : undefined });
			});
			return true;
		} else if (request.action === "extractContent") {
			const content = extractContentBySelector(request.selector, request.attribute, request.extractHtml);
			sendResponse({ content: content });
			return true;
		}
		return readingTools?.handleMessage(request, sendResponse);
	});

	function extractContentBySelector(selector: string, attribute?: string, extractHtml: boolean = false): string | string[] {
		return extractContentBySelectorShared(document, selector, attribute, extractHtml);
	}

	let panelCSS: Promise<void> | undefined;
	function ensurePanelCSS(): Promise<void> {
		if (readingTools) return readingTools.ensureHighlighterCSS();
		if (!panelCSS) {
			panelCSS = new Promise<void>((resolve, reject) => {
				const link = document.createElement('link');
				link.rel = 'stylesheet';
				link.href = browser.runtime.getURL('embedded.css');
				link.onload = () => resolve();
				link.onerror = () => {
					panelCSS = undefined;
					reject(new Error('Could not load the embedded clipper stylesheet.'));
				};
				(document.head || document.documentElement).appendChild(link);
			});
		}
		return panelCSS;
	}
})();
