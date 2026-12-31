import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkIntegrity, imagePath, integrityRows, readInventory } from '../src/utils/paper-integrity.mjs';
import { fetchImage, imageSession } from './paper-assets.mjs';
import { withImageEngine } from './rust-images.mjs';

async function readRegular(file, limit) {
	const stat = await lstat(file);
	if (!stat.isFile() || stat.size > limit) throw new Error('Unsafe or oversized file.');
	return readFile(file);
}

export async function checkPaper(target, { repair = false, download } = {}) {
	if (repair) return withImageEngine(download, engine => inspectPaper(target, true, engine ?? fetchImage));
	return inspectPaper(target, false);
}

async function inspectPaper(target, repair, download) {
	const session = repair ? imageSession() : undefined;
	const input = path.resolve(target), info = await lstat(input);
	if (!info.isDirectory() && !info.isFile()) throw new Error('Expected a regular Markdown file or an archive folder.');
	const root = await realpath(info.isDirectory() ? input : path.dirname(input));
	let name = info.isDirectory() ? 'paper.md' : path.basename(input);
	let folder = false;
	const readJson = async file => JSON.parse((await readRegular(path.join(root, file), 16 * 1024 * 1024)).toString('utf8'));
	let report, vault = false;
	try { report = await readJson(name + '.report.json'); }
	catch (error) {
		if (error.code !== 'ENOENT') throw error;
		folder = true;
	}
	if (folder) {
		try {
			report = await readJson('checks.json');
			if (name !== 'paper.md') throw new Error('Select the archive’s paper.md.');
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
			report = await readJson('paper.json');
			if (!info.isDirectory() && report.note !== name) throw new Error('Select the archived note.');
			name = report.note;
			vault = true;
		}
	}
	if (typeof name !== 'string' || /[\\/:]/.test(name) || !/\.md$/i.test(name)) throw new Error('Expected a Markdown file.');
	const markdown = (await readRegular(path.join(root, name), 30 * 1024 * 1024)).toString('utf8');
	if (!report.integrity) throw new Error('缺少图片清单，无法核对或补下载。请使用带有完整性检查的归档。');
	const prefix = path.basename(name, path.extname(name)).slice(0, 60) + '.assets-';
	async function resolveImage(relative, create = false) {
		const [dir, file] = imagePath(relative);
		if (vault ? dir === 'images' : folder ? dir !== 'images' : !dir.startsWith(prefix)) throw new Error('Unexpected asset directory.');
		const parent = path.join(root, dir);
		if (create) {
			try { await mkdir(parent); } catch (error) { if (error.code !== 'EEXIST') throw error; }
		}
		const stat = await lstat(parent);
		if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(parent) !== parent) throw new Error('Unsafe asset directory.');
		return path.join(parent, file);
	}
	const inventory = await readInventory(report.integrity, () => readJson('image-report.json'));
	return checkIntegrity(inventory, markdown, {
		async read(relative, limit) {
			try { return await readRegular(await resolveImage(relative), limit); }
			catch (error) { if (error.code === 'ENOENT') return null; throw error; }
		},
		async fetch(url, source, maxBytes, tiff, expectedHash) {
			return (await download(url, { maxBytes, tiff, expectedHash, source, session })).bytes;
		},
		async create(relative, data) {
			await writeFile(await resolveImage(relative, true), data, { flag: 'wx' });
		},
	}, repair);
}

function notes(report) {
	return [
		...(report.changed ? ['Markdown 已变化，原有正文检查不再适用。'] : []),
		...report.restored.map(p => '已补回 ' + p),
		...report.conflicts.map(p => '内容不同或不可读，已保留 ' + p),
		...report.missing.map(p => (report.failed?.includes(p) ? '补下载失败 ' : report.repairable.includes(p) ? '缺失，可补下载 ' : '缺失，无可用来源或正文未引用 ') + p),
	];
}

export function printIntegrity(report, log = console.log) {
	log('  完整性检查  ' + ({ pass: '已检查项通过', attention: '需要核对', unchecked: '未检查' })[report.status]);
	for (const row of integrityRows(report)) log('    ' + (row.state === 'attention' ? '! ' : '  ') + row.label + '  ' + row.value);
	for (const note of notes(report)) log('    ' + note);
}

// A static snapshot: no scripts, file reads, requests, or private source URLs.
export function integrityHtml(report) {
	const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	const rows = integrityRows(report).map(row => '<div class="' + row.state + '"><dt>' + row.label + '</dt><dd>' + escape(row.value) + '</dd></div>').join('');
	const files = report.files.map(f => '<tr><td>' + escape(f.path.split('/').pop()) + '</td><td>' +
		(f.width ? escape(f.width) + ' × ' + escape(f.height) : '—') + '</td><td>' +
		(f.state === 'ok' ? (f.size / 1000000).toFixed(2) + ' MB' : '—') + '</td><td>' +
		({ ok: '通过', missing: '缺失', conflict: '需核对' })[f.state] + '</td></tr>').join('');
	return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
		'<title>Paper Clipper · 完整性检查</title><style>body{margin:0;background:#f4f7f8;color:#1a3441;font:16px/1.6 system-ui,sans-serif}main{max-width:720px;margin:6vh auto;padding:24px}small{letter-spacing:2px;font-weight:bold;color:#147165}h1{margin:8px 0}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(255px,1fr));gap:1px;background:#dae3e7;border:1px solid #dae3e7;border-radius:12px;overflow:hidden}dl div{display:flex;justify-content:space-between;gap:1em;padding:16px;background:white}dd{margin:0;font-variant-numeric:tabular-nums;font-weight:600}.pass dd{color:#05695a}.attention{background:#fff3dc;color:#864600}.unchecked,p{color:#576874}li{overflow-wrap:anywhere}</style>' +
		'<style>summary{cursor:pointer;font-weight:600}table{width:100%;text-align:left;border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}td,th{padding:8px 2px;border-bottom:1px solid #dae3e7;overflow-wrap:anywhere}</style>' +
		'<main><small>PAPER CLIPPER</small><h1>完整性检查</h1><p>保存时的快照 · ' + escape(report.quality) + ' · ' +
		({ pass: '已检查项通过', attention: '需要核对', unchecked: '未检查' })[report.status] + '</p><dl>' + rows + '</dl><ul>' +
		notes(report).map(note => '<li>' + escape(note) + '</li>').join('') +
		'</ul>' + (files ? '<details><summary>图片明细（' + report.files.length + '）</summary><table><thead><tr><th>文件</th><th>像素</th><th>占用</th><th>检查</th></tr></thead><tbody>' + files + '</tbody></table></details>' : '') +
		'<p>仅核对可识别的页面结构和图片。可在扩展论文库或用 paper:check 重新检查磁盘文件。</p></main></html>';
}

export async function main(args = process.argv.slice(2)) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
		json: { type: 'boolean' }, 'repair-images': { type: 'boolean' }, help: { type: 'boolean' },
	} });
	if (values.help || positionals.length !== 1) {
		console.log('Usage: npm run paper:check -- <paper.md | archive-folder> [--repair-images] [--json]');
		return values.help ? 0 : 1;
	}
	try {
		const result = await checkPaper(positionals[0], { repair: values['repair-images'] });
		if (values.json) console.log(JSON.stringify(result));
		else printIntegrity(result);
		return result.status === 'attention' ? 2 : 0;
	} catch (error) {
		if (values.json) console.log(JSON.stringify({ status: 'error', error: error.message }));
		else console.error(error.message);
		return 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
