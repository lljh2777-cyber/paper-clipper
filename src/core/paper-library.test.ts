// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPaperDirectory } from '../utils/paper-directory';
import { readArchiveCatalog } from '../utils/paper-library';

vi.mock('lucide', () => ({ createIcons: vi.fn(), Search: {}, RefreshCw: {}, FolderOpen: {}, Copy: {}, Check: {}, AlertTriangle: {} }));
vi.mock('../utils/i18n', () => ({ getMessage: (key: string) => key, setupLanguageAndDirection: vi.fn(), translatePage: vi.fn() }));
vi.mock('../utils/paper-directory', () => ({ getPaperDirectory: vi.fn() }));
vi.mock('../utils/paper-library', async original => ({ ...await original<typeof import('../utils/paper-library')>(), readArchiveCatalog: vi.fn() }));
const permission = vi.fn(), request = vi.fn(), picker = vi.fn();
const handle = { name: 'Papers', queryPermission: permission, requestPermission: request };
beforeEach(() => {
	vi.resetAllMocks(); vi.resetModules();
	document.documentElement.innerHTML = readFileSync('src/paper-library.html', 'utf8');
	vi.stubGlobal('showDirectoryPicker', picker);
	vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
	permission.mockResolvedValue('granted');
	vi.mocked(getPaperDirectory).mockResolvedValue(handle as never);
	vi.mocked(readArchiveCatalog).mockResolvedValue({ entries: [
		{ folder: 'one', title: '<img src=x onerror=alert(1)>', doi: '10.1234/test', year: '2026', createdAt: '', archiveStatus: 'complete', translationStatus: 'not-started', preservationStatus: 'attention-required' },
		{ folder: 'two', title: 'Reviewed paper', doi: null, year: '2025', createdAt: '', archiveStatus: 'complete', translationStatus: 'reviewed', preservationStatus: 'passed-within-scope' },
	], issues: [], skipped: 0, truncated: false });
});
afterEach(() => vi.unstubAllGlobals());

it('scans images only on expansion and asks for write access only on explicit repair', async () => {
	const requestPermission = vi.fn().mockResolvedValue('denied');
	const png = 'images/Fig-1.png';
	const source = 'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0123456';
	const checks = { integrity: {
		schemaVersion: 1, quality: 'hd', source, markdownSha256: '0'.repeat(64), content: {},
		files: [{ path: png, kind: 'display', size: 9, sha256: 'a'.repeat(64),
			url: source.split('?')[0] + '/figure/image?download&size=large&id=10.1371/journal.pone.0123456.g001' }],
	} };
	const getFileHandle = vi.fn(async (name: string) => ({
		getFile: async () => ({ size: 20, text: async () => name === 'checks.json' ? JSON.stringify(checks) : '![Fig 1](images/Fig-1.png)' }),
	}));
	const directory = { requestPermission, getFileHandle,
		getDirectoryHandle: async () => { throw new DOMException('Missing', 'NotFoundError'); } };
	const root = { ...handle, getDirectoryHandle: vi.fn().mockResolvedValue(directory) };
	vi.mocked(getPaperDirectory).mockResolvedValue(root as never);
	vi.stubGlobal('crypto', (await import('node:crypto')).webcrypto);
	await import('./paper-library');
	await vi.waitFor(() => expect(document.querySelectorAll('.archive-row')).toHaveLength(2));
	expect(getFileHandle).not.toHaveBeenCalled();
	const details = document.querySelector<HTMLDetailsElement>('.integrity-panel')!;
	details.open = true;
	await vi.waitFor(() => expect(details.textContent).toContain('integrityMissing'));
	expect(root.getDirectoryHandle).toHaveBeenCalledWith('one');
	expect(requestPermission).not.toHaveBeenCalled();
	details.querySelectorAll('button')[1].click();
	await vi.waitFor(() => expect(details.textContent).toContain('integrityPermission'));
	expect(requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' });
	expect(request).not.toHaveBeenCalled();
});

it('renders metadata as text and filters immediately without reading files again', async () => {
	await import('./paper-library');
	await vi.waitFor(() => expect(document.querySelectorAll('.archive-row')).toHaveLength(2));
	expect(document.querySelector('#library-results img')).toBeNull();
	expect(document.querySelectorAll('.archive-warning')).toHaveLength(1);
	(document.querySelector('.archive-copy-doi') as HTMLButtonElement).click();
	await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('10.1234/test'));
	const filter = document.getElementById('library-filter') as HTMLSelectElement;
	filter.value = 'reviewed'; filter.dispatchEvent(new Event('change'));
	expect(document.querySelectorAll('.archive-row')).toHaveLength(1);
	filter.value = 'attention'; filter.dispatchEvent(new Event('change'));
	expect(document.querySelectorAll('.archive-row')).toHaveLength(1);
	filter.value = 'all'; filter.dispatchEvent(new Event('change'));
	const query = document.getElementById('library-query') as HTMLInputElement;
	query.value = 'missing'; query.dispatchEvent(new Event('input'));
	expect(document.querySelectorAll('.archive-row')).toHaveLength(0);
	query.value = '10.1234/test'; query.dispatchEvent(new Event('input'));
	expect(document.querySelectorAll('.archive-row')).toHaveLength(1);
	expect(readArchiveCatalog).toHaveBeenCalledOnce();
});

it('requests only read permission on an explicit click and clears stale results on revocation', async () => {
	permission.mockResolvedValue('prompt');
	await import('./paper-library');
	const authorize = document.getElementById('library-authorize') as HTMLButtonElement;
	await vi.waitFor(() => expect(authorize.hidden).toBe(false));
	expect(request).not.toHaveBeenCalled(); expect(readArchiveCatalog).not.toHaveBeenCalled();
	request.mockImplementation(async () => { permission.mockResolvedValue('granted'); return 'granted'; });
	authorize.click();
	await vi.waitFor(() => expect(document.querySelectorAll('.archive-row')).toHaveLength(2));
	expect(request).toHaveBeenCalledWith({ mode: 'read' });
	permission.mockResolvedValue('denied');
	(document.getElementById('library-refresh') as HTMLButtonElement).click();
	await vi.waitFor(() => expect(authorize.hidden).toBe(false));
	expect(document.querySelectorAll('.archive-row')).toHaveLength(0);
});

it('uses a read-only picker without changing the saved default directory', async () => {
	vi.mocked(getPaperDirectory).mockResolvedValue(undefined);
	picker.mockResolvedValue(handle);
	await import('./paper-library');
	await vi.waitFor(() => expect(document.getElementById('library-status')?.textContent).toBe('paperLibraryNoDirectory'));
	(document.getElementById('library-choose') as HTMLButtonElement).click();
	await vi.waitFor(() => expect(readArchiveCatalog).toHaveBeenCalledOnce());
	expect(picker).toHaveBeenCalledWith({ id: 'paper-clipper-library', mode: 'read' });
});
