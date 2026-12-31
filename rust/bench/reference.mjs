// Benchmark adapter for the existing offline check and Chrome's stored ZIP format.
// Only run this on unpacked Chrome fixtures produced by test-paper-parity.mjs.
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { checkPaper } from '../../scripts/check-paper.mjs';

const [mode, ...paths] = process.argv.slice(2);
if (mode === 'check') {
	const results = [];
	for (const path of paths) results.push(await checkPaper(path));
	console.log(JSON.stringify(results));
} else {
	assert.equal(mode, 'zip');
	const [root, output] = paths;
	const { zip } = await import('fflate');
	const scan = await checkPaper(root);
	assert.equal(scan.status, 'pass');
	const files = Object.create(null);
	const prefix = basename(root) + '/';
	files[prefix + 'images/'] = new Uint8Array();
	async function collect(folder = '') {
		for (const item of await readdir(join(root, folder), { withFileTypes: true })) {
			const name = folder + item.name;
			if (item.isDirectory() && ['images', 'supplements'].includes(name)) {
				await collect(name + '/');
			} else {
				assert.ok(item.isFile());
				files[prefix + name] = await readFile(join(root, name));
			}
		}
	}
	await collect();
	const bytes = await new Promise((resolve, reject) => zip(files, { level: 0 }, (err, data) => err ? reject(err) : resolve(data)));
	await writeFile(output, bytes, { flag: 'wx' });
	console.log(JSON.stringify({ status: 'saved' }));
}
