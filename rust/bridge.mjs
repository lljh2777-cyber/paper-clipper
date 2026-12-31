// Only the Rust CLI starts this worker. Keep DOM, title matching, capture
// and Vault rules in the existing JS modules. No shell or user-supplied code.
import { createInterface } from 'node:readline';
import { clip } from '../scripts/clip.mjs';
import { classifyQuery, resolvePaper } from '../scripts/resolve-paper.mjs';
import * as save from '../scripts/save-paper.mjs';
import * as browser from '../scripts/in-app-browser.mjs';

// A checkout without the optional WebAssembly build retains the Node CLI.
process.env.PAPER_CLIPPER_CONVERTER ??= 'auto';

let options, config;
async function request({ op, mode, args, resolution }) {
	switch (op) {
		case 'prepare': {
			const adapter = mode === 'browser' ? browser : save;
			options = adapter.parseOptions(args, { allowTemplate: true });
			if (options.help) {
				const usage = adapter.usage.replace(/^Usage: node scripts\/[^ ]+/, 'Usage: paper-clipper ' + mode);
				return { help: mode === 'browser' ? usage : usage.replace('For machine calls use node directly; npm itself may print extra lifecycle output.',
					'  --template <path>         Optional Clipper template, subject to output checks') };
			}
			if (mode === 'browser') await browser.preflightBrowser(options);
			else await save.preflightSave(options);
			return { input: classifyQuery(options.query), outputDir: options.outputDir, resolveOnly: options.resolveOnly };
		}
		case 'resolve':
			return resolvePaper(options.query, { timeout: options.resolveTimeout, mailto: options.mailto });
		case 'receive':
			options = await browser.captureFromBrowser(options, resolution);
			await save.preflightSave(options);
			return { outputDir: options.outputDir };
		case 'plan':
			config = await save.conversionConfig(options, resolution.selected);
			return {};
		case 'convert':
			return save.outcome(await clip(config));
		default:
			throw new Error('Unknown paper operation.');
	}
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	try {
		const result = await request(JSON.parse(line));
		process.stdout.write(JSON.stringify({ result }) + '\n');
	} catch (error) {
		process.stdout.write(JSON.stringify({ error: error.message, code: error.code, retryAfter: error.retryAfter }) + '\n');
	}
}
