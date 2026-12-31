// Offline reference for downloads.py. All GETs are redirected to loopback.
import { readFile } from 'node:fs/promises';
import { imageSession, fetchImage } from '../../scripts/paper-assets.mjs';
import { cacheKey } from '../../src/utils/image-cache.mjs';
import { imageLimits, imageTimeout } from '../../src/utils/image-policy.mjs';
import { withImageEngine } from '../../scripts/rust-images.mjs';
import { digest, routeNode, routeWorker } from './loopback.mjs';

const [port, cache, path, engine = 'typescript'] = process.argv.slice(2);
const plan = JSON.parse(await readFile(path, 'utf8'));
const results = [];
if (port === 'plan') {
	for (const { source, images } of plan.cases) {
		results.push(await Promise.all(images.map(async ({ url, type }) => {
			const tiff = type === 'image/tiff';
			return { source, url, tiff, timeout: imageTimeout, maxBytes: imageLimits.file,
				cacheKey: await cacheKey(source, url, tiff) };
		})));
	}
} else {
	process.env.PAPER_CLIPPER_IMAGE_CACHE = cache;
	const guards = [...routeNode(Number(port)), routeWorker(Number(port))];
	process.env.PAPER_CLIPPER_IMAGE_ENGINE = engine;
	for (const paper of plan) {
		const session = imageSession(), files = [];
		await withImageEngine(undefined, async (download = fetchImage) => {
			for (const request of paper) {
				const image = await download(request.url, { ...request, session });
				files.push([image.contentType, image.bytes.length, digest(image.bytes)]);
			}
		});
		results.push({ files, stats: session.stats });
	}
	for (const guard of guards) guard.mock.restore();
}
console.log(JSON.stringify(results));
