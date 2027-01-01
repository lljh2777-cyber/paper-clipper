// Fresh Node process per cold import or directory. Only the warm measurement
// keeps the importer and its conversion session alive after a primer.
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConversionSession } from '../../scripts/paper-converter.mjs';
import { importPapers, parseOptions } from '../../scripts/import-papers.mjs';

const [scenario, input, output, primer] = process.argv.slice(2);
const template = fileURLToPath(new URL('../../scripts/in-app-paper.json', import.meta.url));
const warm = scenario === 'warm';
const session = warm ? new ConversionSession() : undefined;

async function run(source, destination) {
	const args = [source, '-o', destination, '--template', template];
	if (scenario === 'images') args.push('--download-assets');
	const { exitCode, report } = await importPapers(parseOptions(args), { session, log() {} });
	if (exitCode || report.counts.success !== report.discovered) throw new Error('Incomplete offline import');
	return report.counts.success;
}

let count = 0;
try {
	if (warm) {
		const inputs = (await readdir(input)).filter(file => file.endsWith('.html')).sort();
		await run(join(input, inputs[Number(primer)]), join(output, 'primer'));
		process.stdout.write('ready\n');
		await once(process.stdin, 'data');
		process.stdin.pause();
		for (const file of inputs) count += await run(join(input, file), output);
	} else {
		count = await run(input, output);
	}
} finally {
	await session?.close();
}
process.stdout.write(JSON.stringify({ count }) + '\n');
