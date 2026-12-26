import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localizeImages } from '../paper-assets.mjs';
export { assessPaperIdentity } from '../paper-metadata.mjs';

// Compare the data actually written by the CLI. Its per-run directory name
// is the only part of a figure path that differs from the extension layout.
export async function cliImageResult(input, url, document, imageQuality, download) {
	const output = fileURLToPath(new URL('../../output/browser-fetch/tests/parity.md', import.meta.url));
	const { markdown, report } = await localizeImages(input, { url, output, document, imageQuality }, { download });
	const { downloaded, occurrences, failed, items, directory } = report;
	const files = {};
	for (const { file, original } of items) {
		for (const path of [file, original?.file].filter(Boolean)) files['images/' + basename(path)] = await readFile(path);
	}
	const { selection, displaySize, width, height } = items[0];
	return { downloaded, occurrences, failed, files, selection: { selection, displaySize, width, height },
		markdown: markdown.replaceAll(basename(directory) + '/', 'images/') };
}
