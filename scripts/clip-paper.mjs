import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { converterMode, convertBuiltins } from './paper-converter.mjs';
import { access, copyFile, mkdir, mkdtemp, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { parseHTML } from 'linkedom';
import { bodyOnly } from '../src/utils/markdown-images.mjs';
import { normalizePublisherMarkup } from '../src/utils/publisher-rules.mjs';
export { plosReferenceTargets } from '../src/utils/plos-citations.mjs';
import { browserFlags, fetchPage, resolveBrowserOptions } from './fetch-page.mjs';
import { localizeImages, parseImageQuality } from './paper-assets.mjs';
import { createIntegrity, inspectContent } from '../src/utils/paper-integrity.mjs';
import { integrityHtml, printIntegrity } from './check-paper.mjs';
import { assessPaper, bodyCheckVersion, inspectHtml, qualitySummary, qualityVersion, reviewSectionRule, withContentCoverage, withOutputQuality } from './paper-validation.mjs';
import { sourceSectionsVersion } from './paper-sections.mjs';

export { assessMarkdown } from './paper-validation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(root, 'dist/cli.cjs');
const defaultTemplate = path.join(root, 'src/utils/fixtures/templates/minimal.json');
const browserTemplate = path.join(root, 'scripts/in-app-paper.json');
const exec = promisify(execFile);
const maxHtmlBytes = 30 * 1024 * 1024;

const usage = `Usage: node scripts/clip-paper.mjs <url> -o <paper.md> [options]

  -o, --output <path>         Destination Markdown (required)
  -t, --template <path>       Clipper template JSON or directory (default: minimal)
      --fetch <mode>          auto, http, or browser (default: auto)
      --html <path>           Read saved HTML (no page fetch/browser)
      --download-assets      Download image attachments; enables image network requests
      --image-quality <mode>  standard, hd, or hd-original (default) with --download-assets
      --min-words <count>     Minimum main-section prose words (default: 1000)
      --require-section <h>  Required nonempty section; repeat for multiple headings
      --overwrite            Replace existing output only after checks pass
      --profile <path>       Dedicated Playwright profile
      --login                Start browser mode and pause for manual login
      --headed               Show the browser (selects browser mode in auto)
      --wait-for <selector>  Browser readiness selector (selects browser mode in auto)
      --timeout <ms>         Timeout per fetch/conversion phase (default: 60000)
      --settle <ms>          Browser text stability interval (default: 1500)
  -h, --help                  Show this help

Exit: 0 passed basic checks, 1 operational error, 2 incomplete/blocked content.
The report beside an existing Markdown belongs to its accepted run.
The Report path printed on stderr identifies this run's diagnostics.
Checks are heuristic, not proof of full-text completeness.
Known Nature legends are checked against source HTML before publishing.
`;

export function parseOptions(args) {
	const { values, positionals } = parseArgs({
		args, allowPositionals: true,
		options: {
			...browserFlags,
			output: { type: 'string', short: 'o' },
			template: { type: 'string', short: 't' },
			fetch: { type: 'string', default: 'auto' },
			html: { type: 'string' },
			'min-words': { type: 'string', default: '1000' },
			'require-section': { type: 'string', multiple: true, default: [] },
			overwrite: { type: 'boolean', default: false },
			'download-assets': { type: 'boolean', default: false },
			'image-quality': { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	if (values.help) return { help: true };
	if (positionals.length !== 1) throw new Error('Provide exactly one HTTP(S) URL.');
	const url = new URL(positionals[0]);
	if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP(S) URLs are supported.');
	if (!values.output || path.extname(values.output).toLowerCase() !== '.md') throw new Error('--output must name a .md file.');
	if (!['auto', 'http', 'browser'].includes(values.fetch)) throw new Error('--fetch must be auto, http, or browser.');
	const needsBrowser = values.login || values.headed || values['wait-for'];
	if (values.html && (values.fetch !== 'auto' || needsBrowser || values.profile)) {
		throw new Error('--html cannot be combined with fetch mode or browser options.');
	}
	if (values.fetch === 'http' && needsBrowser) throw new Error('Browser interaction options cannot be used with --fetch http.');
	const minWords = Number(values['min-words']);
	if (!Number.isSafeInteger(minWords) || minWords < 1) throw new Error('--min-words must be a positive integer.');
	const requiredSections = values['require-section'].map(value => value.trim());
	if (requiredSections.some(value => !value)) throw new Error('--require-section cannot be empty.');
	const output = path.resolve(values.output);
	const htmlPath = values.html ? path.resolve(values.html) : undefined;
	const template = path.resolve(values.template ?? defaultTemplate);
	if ([htmlPath, template].some(input => input && input.toLowerCase() === output.toLowerCase())) {
		throw new Error('Output must not replace an input file.');
	}
	return {
		...resolveBrowserOptions(values), url: url.href, output, htmlPath, template, minWords, requiredSections,
		mode: values.html ? 'file' : needsBrowser ? 'browser' : values.fetch,
		overwrite: values.overwrite, downloadAssets: values['download-assets'],
		imageQuality: parseImageQuality(values),
	};
}

// Keep the individual HTML adapters available to callers that audit a single rule.
function normalizeHtml(html, only, url) {
	const { document, normalizations, mathMLCount } = normalizePublisherMarkup(parseHTML(html).document, url, { inPlace: true, only });
	const count = only === 'mathML' ? mathMLCount : normalizations[only] ?? 0;
	return { html: count ? document.toString() : html, count, ...(only === 'mathML' ? {
		ellipses: normalizations.mathMLEllipses ?? 0, nestedTables: normalizations.mathMLTables ?? 0,
	} : {}) };
}

export const normalizeMathJaxTex = html => normalizeHtml(html, 'mathJaxTex');
export const normalizeMathMLForReader = html => normalizeHtml(html, 'mathML');
export const normalizePublisherLinks = (html, url) => normalizeHtml(html, 'publisherLinks', url);
export const normalizePublisherFigures = (html, url) => normalizeHtml(html, 'publisherFigures', url);

async function fetchHttp(url, timeout) {
	const response = await fetch(url, {
		signal: AbortSignal.timeout(timeout),
		headers: { Accept: 'text/html, application/xhtml+xml' },
	});
	const contentType = response.headers.get('content-type') ?? '';
	if (!response.ok || !/^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
		await response.body?.cancel();
		throw new Error(!response.ok ? `HTTP ${response.status} at ${response.url}` : `Expected HTML, received ${contentType || 'no Content-Type'}.`);
	}
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > maxHtmlBytes) throw new Error('HTML exceeds the 30 MiB capture limit.');
		chunks.push(chunk);
	}
	return { html: Buffer.concat(chunks).toString('utf8'), report: { url: response.url, httpStatus: response.status, capturedAt: new Date().toISOString() } };
}

async function convert(htmlPath, url, template, timeout) {
	try {
		const { stdout } = await exec(process.execPath, [cliPath, url, '--html', htmlPath, '-t', template], {
			timeout, maxBuffer: maxHtmlBytes, windowsHide: true,
		});
		return stdout;
	} catch (error) {
		throw new Error(`Clipper conversion failed: ${error.stderr?.trim() || error.message}`);
	}
}

function missingFile(error) {
	if (error.code === 'ENOENT') return null;
	throw error;
}

async function publishRun(report, overwrite, runReport) {
	const { artifactDirectory: directory, output, outputWritten } = report;
	// Failed retries only need their run report. Leave the published pair alone.
	if (!outputWritten && await stat(output).catch(missingFile)) return;
	const sidecar = `${output}.report.json`;
	const lockPath = path.join(path.dirname(directory), 'publish.lock');
	const lock = await open(lockPath, 'wx').catch(error => {
		if (error.code === 'EEXIST') throw new Error(`Another run may be publishing this paper. Check ${lockPath} before retrying.`);
		throw error;
	});
	try {
		const existing = await stat(output).catch(missingFile);
		if (existing && !outputWritten) return;
		if (existing && (!overwrite || !existing.isFile())) throw new Error('Output already exists.');

		const stagedReport = path.join(directory, 'publish.report.json');
		await copyFile(runReport, stagedReport);
		if (!outputWritten) {
			await rename(stagedReport, sidecar);
			return;
		}
		const candidate = path.join(directory, 'accepted.md');
		const stagedMarkdown = path.join(directory, 'publish.md');
		if (overwrite) await copyFile(candidate, stagedMarkdown);
		const previousMarkdown = path.join(directory, 'previous.md');
		if (existing) await copyFile(output, previousMarkdown, constants.COPYFILE_FICLONE);
		if (overwrite) await rename(stagedMarkdown, output);
		else await copyFile(candidate, output, constants.COPYFILE_EXCL);
		try {
			await rename(stagedReport, sidecar);
		} catch (error) {
			// The previous report is still in place. Restore its Markdown before unlocking.
			if (existing) await rename(previousMarkdown, output);
			else await unlink(output);
			throw error;
		}
		if (existing) await unlink(previousMarkdown).catch(error => console.error(`Could not remove publication backup: ${error.message}`));
	} finally {
		await lock.close().then(() => unlink(lockPath)).catch(error => console.error(`Could not release publication lock: ${error.message}`));
	}
}

export async function clipPaper(options, session) {
	const converter = converterMode(options.template === defaultTemplate || options.template === browserTemplate);
	await access(cliPath).catch(() => { throw new Error('Build the Clipper CLI first: npm run build:cli'); });
	const templateInfo = await stat(options.template);
	if (!templateInfo.isDirectory()) JSON.parse(await readFile(options.template, 'utf8'));
	if (options.login && !process.stdin.isTTY) throw new Error('--login requires an interactive terminal.');
	const outputInfo = await stat(options.output).catch(missingFile);
	if (outputInfo && (!outputInfo.isFile() || !options.overwrite)) throw new Error('Output already exists. Choose a different name or use --overwrite for a file.');
	await mkdir(`${options.output}.runs`, { recursive: true });
	const directory = await mkdtemp(path.join(`${options.output}.runs`, 'run-'));
	const report = {
		requestedUrl: options.url, mode: options.mode, startedAt: new Date().toISOString(),
		status: 'error', output: options.output, outputWritten: false, artifactDirectory: directory,
		checks: { quality: qualityVersion, bodyCheck: bodyCheckVersion, sourceSections: sourceSectionsVersion, minWords: options.minWords, requiredSections: options.requiredSections, minMainSections: 2, alternativeSectionRule: reviewSectionRule, figureCaptions: 'nature-v1', expectedDoi: options.expectedDoi },
		attempts: [],
	};
	let exitCode = 1;
	try {
		const modes = options.mode === 'auto' ? ['http', 'browser'] : [options.mode];
		for (const mode of modes) {
			const attempt = { mode, status: 'error' };
			report.attempts.push(attempt);
			console.error(`Fetching via ${mode}: ${options.url}`);
			let captured;
			try {
				if (mode === 'file') {
					if ((await stat(options.htmlPath)).size > maxHtmlBytes) throw new Error('HTML exceeds the 30 MiB capture limit.');
					captured = { html: await readFile(options.htmlPath, 'utf8'), report: { url: options.url } };
				} else if (mode === 'http') captured = await fetchHttp(options.url, options.timeout);
				else captured = await fetchPage(options);
				if (Buffer.byteLength(captured.html, 'utf8') > maxHtmlBytes) throw new Error('HTML exceeds the 30 MiB capture limit.');
			} catch (error) {
				attempt.error = error.message;
				console.error(attempt.error);
				continue;
			}
			attempt.url = captured.report.url;
			attempt.capture = captured.report;
			attempt.html = path.join(directory, `${mode}.html`);
			await writeFile(attempt.html, captured.html, 'utf8');
			const { document } = parseHTML(captured.html);
			const page = inspectHtml(document, attempt.url);
			attempt.contentUrl = page.contentUrl;
			const prepared = normalizePublisherMarkup(document, attempt.contentUrl);
			let conversionHtml = attempt.html;
			if (prepared.document !== document) {
				attempt.preparedHtml = path.join(directory, `${mode}.prepared.html`);
				attempt.normalizations = prepared.normalizations;
				await writeFile(attempt.preparedHtml, prepared.document.toString(), 'utf8');
				conversionHtml = attempt.preparedHtml;
			}
			page.preview ||= captured.report.status === 'subscription-preview';
			attempt.title = page.title;
			const templates = options.template === defaultTemplate ? [defaultTemplate] : [defaultTemplate, options.template];
			const batch = await convertBuiltins({ htmlPath: conversionHtml, url: attempt.contentUrl, templates,
				maxBytes: maxHtmlBytes }, options.timeout, converter, attempt, session);
			const evaluate = async results => {
				// A recovery pass gets fresh input even if a failed check mutated the DOM.
				const snapshot = batch && !results ? captured.html : document;
				const render = template => convert(conversionHtml, attempt.contentUrl, template, options.timeout);
				const extracted = results ? results[0] : await render(defaultTemplate);
				const quality = assessPaper(snapshot, extracted, attempt.contentUrl, options, page);
				if (!quality.passed) return { extracted, quality };
				const markdown = templates.length === 1 ? extracted : results ? results[1] : await render(options.template);
				// Quality checks consume only the body. Compare the actual outputs, even
				// for built-ins, so a changed or damaged second template is still checked.
				const sameBody = !extracted.includes('\r') && !markdown.includes('\r') &&
					bodyOnly(extracted) === bodyOnly(markdown);
				const output = templates.length === 1 || sameBody ? quality :
					assessPaper(snapshot, markdown, attempt.contentUrl, options, page);
				return { extracted, markdown, quality: withOutputQuality(quality, output) };
			};
			let evaluation = await evaluate(batch);
			// Damaged prose can look like an incomplete page. Check the retained
			// HTML with the reference converter before trying any other capture.
			if (batch && converter === 'auto' && !evaluation.quality.passed &&
				!evaluation.quality.reasons.some(reason => /(?:subscription-preview|access-challenge|paper-identity|unrendered-equations)$/.test(reason))) {
				attempt.converter = { engine: 'typescript', fallback: 'quality-mismatch' };
				await session?.close();
				evaluation = await evaluate(null);
			}
			attempt.markdown = path.join(directory, `${mode}.md`);
			await writeFile(attempt.markdown, evaluation.extracted, 'utf8');
			attempt.quality = evaluation.quality;
			let markdown = evaluation.markdown;
			if (!attempt.quality.passed) {
				attempt.status = 'incomplete';
				console.error('Content check failed: ' + attempt.quality.reasons.join(', '));
				if (markdown === undefined) continue;
				attempt.renderedMarkdown = path.join(directory, `${mode}.rendered.md`);
				await writeFile(attempt.renderedMarkdown, markdown, 'utf8');
				break;
			}
			let records = [];
			if (options.downloadAssets) {
				console.error('Downloading image attachments (without browser credentials)...');
				const assets = await localizeImages(markdown, { output: options.output, url: attempt.contentUrl, timeout: options.timeout, imageQuality: options.imageQuality, document });
				markdown = assets.markdown;
				report.assets = assets.report;
				records = assets.records;
				console.error(`Images: ${report.assets.downloaded} downloaded, ${report.assets.failed} unresolved.`);
				if (report.assets.transfer?.hits) console.error(`Reused ${report.assets.transfer.hits} verified image files from cache.`);
				if (report.assets.paused) console.error(report.assets.retryAt
					? 'Image host rate limit. Retry after ' + new Date(Math.min(report.assets.retryAt, 8.64e15)).toISOString()
					: 'Image requests paused. Check access on the article page before retrying.');
				const originals = report.assets.originals;
				if (originals) console.error(`TIFF originals: ${originals.downloaded} downloaded, ${originals.failed} unavailable.`);
			}
			report.integrity = await createIntegrity(attempt.contentUrl, report.assets?.quality ?? 'links',
				inspectContent(document, attempt.contentUrl, markdown, attempt.quality), markdown, records);
			attempt.quality = withContentCoverage(attempt.quality, report.integrity.content);
			report.integrityPath = path.join(directory, 'integrity.html');
			await writeFile(report.integrityPath, integrityHtml(report.integrity), { flag: 'wx' });
			const candidate = path.join(directory, 'accepted.md');
			await writeFile(candidate, markdown, 'utf8');
			attempt.status = report.status = 'passed-checks';
			report.outputWritten = true;
			report.url = attempt.url;
			report.contentUrl = attempt.contentUrl;
			report.capturedAt = mode === 'file' ? options.capturedAt ?? null : captured.report.capturedAt ?? null;
			exitCode = 0;
			break;
		}
		if (!report.outputWritten) {
			report.status = report.attempts.some(attempt => attempt.status === 'incomplete') ? 'incomplete' : 'error';
			exitCode = report.status === 'incomplete' ? 2 : 1;
		}
	} catch (error) {
		report.error = error.message;
	} finally {
		report.finishedAt = new Date().toISOString();
		const runReport = path.join(directory, 'report.json');
		const writeReport = () => writeFile(runReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
		await writeReport();
		try {
			await publishRun(report, options.overwrite, runReport);
		} catch (error) {
			report.status = 'error';
			report.outputWritten = false;
			report.error = error.message;
			exitCode = 1;
			await writeReport();
		}
	}
	return { exitCode, report };
}

export async function main(args = process.argv.slice(2)) {
	const options = parseOptions(args);
	if (options.help) { console.log(usage); return 0; }
	const { exitCode, report } = await clipPaper(options);
	console.error(`Status: ${report.status}\nReport: ${path.join(report.artifactDirectory, 'report.json')}`);
	console.error(qualitySummary(report.attempts.findLast(attempt => attempt.quality)?.quality));
	if (report.outputWritten) console.error(`Markdown: ${options.output}\nBasic checks passed; this is not a guarantee of full-text completeness.`);
	else console.error(report.error ?? 'No new Markdown published. Inspect the retained diagnostics.');
	if (report.integrity) {
		printIntegrity(report.integrity, console.error);
		console.error('  ' + report.integrityPath);
	}
	if (report.assets?.failed) console.error('Warning: some images remain remote/unresolved. This paper is not fully offline; see report.assets.items.');
	return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().then(code => { process.exitCode = code; }).catch(error => {
		console.error(error.message ?? error);
		process.exitCode = 1;
	});
}
