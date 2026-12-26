import { DOMParser, parseHTML } from 'linkedom';
import { afterAll, beforeEach, expect, vi } from 'vitest';

// Match scripts/build-cli.mjs before defuddle/full initializes Turndown.
// A jsdom window exposes getComputedStyle, which rejects linkedom elements.
vi.stubGlobal('window', globalThis);
vi.stubGlobal('DOMParser', DOMParser);
vi.stubGlobal('document', parseHTML('<!doctype html><html><head></head><body></body></html>').document);
afterAll(() => { vi.unstubAllGlobals(); });

// A caught extraction error can still produce plausible fallback Markdown.
beforeEach(() => {
	const errors = vi.spyOn(console, 'error');
	return () => {
		const calls = errors.mock.calls;
		errors.mockRestore();
		expect(calls).toEqual([]);
	};
});
