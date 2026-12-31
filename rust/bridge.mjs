// Only the Rust CLI starts this worker. Keep DOM, title matching, capture
// and Vault rules in the existing JS modules. No shell or user-supplied code.
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { probeConverter } from '../scripts/paper-converter.mjs';
import { clip } from '../scripts/clip.mjs';
import { classifyQuery, resolvePaper } from '../scripts/resolve-paper.mjs';
import * as save from '../scripts/save-paper.mjs';
import * as browser from '../scripts/in-app-browser.mjs';

// A checkout without the optional WebAssembly build retains the Node CLI.
process.env.PAPER_CLIPPER_CONVERTER ??= 'auto';

async function doctor() {
	const cli = fileURLToPath(new URL('../dist/cli.cjs', import.meta.url));
	const binary = fileURLToPath(new URL('target/release/paper-archive' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
	const help = async (bin, args, match) => {
		try {
			const { stdout, stderr } = await promisify(execFile)(bin, [...args, '--help'], { timeout: 10000, windowsHide: true });
			return (stdout + stderr).includes(match);
		} catch { return false; }
	};
	const converter = process.env.PAPER_CLIPPER_CONVERTER;
	const [typescript, images, renderer] = await Promise.all([
		help(process.execPath, [cli], 'obsidian-clipper'), help(binary, [], 'paper-archive images'), probeConverter(converter),
	]);
	const imageEngine = process.env.PAPER_CLIPPER_IMAGE_ENGINE;
	const supported = value => ['auto', 'rust', 'typescript'].includes(value);
	const ok = typescript && (supported(converter) || converter === 'typescript-reuse') && supported(imageEngine) &&
		(converter === 'typescript' || !renderer.reason) && (imageEngine === 'typescript' || images);
	return { schemaVersion: 1, status: ok ? 'ok' : 'attention', exitCode: ok ? 0 : 2,
		node: process.version, converter, imageEngine, typescript, images, renderer };
}

let options, config;
async function request({ op, mode, args, resolution }) {
	switch (op) {
		case 'doctor': return doctor();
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
