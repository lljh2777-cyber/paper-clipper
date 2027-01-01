// Bundled with the same DOM globals, Defuddle version and templates as the
// regular CLI. A worker keeps expensive extraction under the capture timeout.
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { createMarkdownContent } from 'defuddle/full';
import { prepareClip } from '../src/api';
import { proseRenderer } from './markdown.mjs';

const { engine, wasm } = workerData;
const reuse = engine === 'typescript-reuse';
const render = reuse
	? (html, source) => ({ markdown: createMarkdownContent(html, source), blocks: 0, bytes: 0 })
	: proseRenderer(readFileSync(wasm), createMarkdownContent);

async function convert({ htmlPath, url, templates, maxBytes }) {
	const html = readFileSync(htmlPath, 'utf8');
	if (Buffer.byteLength(html) > maxBytes) throw new Error('HTML exceeds the converter limit.');
	let stats;
	const compile = prepareClip({
		html, url, documentParser: new DOMParser(),
	}, (content, source) => {
		const { markdown, blocks, bytes } = render(content, source);
		stats = { engine, blocks, bytes, readerBytes: Buffer.byteLength(content) };
		return markdown;
	});
	const results = [];
	for (const path of templates) {
		const template = JSON.parse(readFileSync(path, 'utf8'));
		const { fullContent } = await compile(template);
		if (Buffer.byteLength(fullContent) > maxBytes) throw new Error('Markdown exceeds the converter limit.');
		results.push(fullContent);
	}
	return { protocol: 1, results, stats };
}

if (workerData.probe) {
	const result = render('<p>Paper <sup>2</sup></p>', 'https://example.org/');
	if (result.blocks !== (reuse ? 0 : 1) || result.markdown !== 'Paper <sup>2</sup>') throw new Error('Renderer probe failed.');
	parentPort.postMessage(reuse ? { protocol: 1, engine } : { protocol: 1, wasmVersion: 1 });
} else if (workerData.batch) {
	parentPort.on('message', async ({ input, port }) => {
		port.postMessage(await convert(input));
		port.close();
	});
} else {
	convert(workerData).then(result => parentPort.postMessage(result));
}
