import { checkIntegrity, imagePath, readInventory } from './paper-integrity.mjs';
import { repairDownloader } from './image-archive';
import { exists, writeFile } from './paper-file-writer';

export type ArchiveDirectory = FileSystemDirectoryHandle & {
	requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
};

async function readText(root: FileSystemDirectoryHandle, name: string, limit: number) {
	const file = await (await root.getFileHandle(name)).getFile();
	if (file.size > limit) throw new Error('Oversized archive metadata');
	return file.text();
}

function entry(path: string) {
	const [dir, name] = imagePath(path);
	if (dir !== 'images') throw new Error('Unsafe archive folder');
	return name;
}

export async function inspectArchive(root: FileSystemDirectoryHandle, repair = false) {
	const { integrity } = JSON.parse(await readText(root, 'checks.json', 16 * 1024 * 1024));
	const markdown = await readText(root, 'paper.md', 30 * 1024 * 1024);
	const inventory = await readInventory(integrity, async () => JSON.parse(await readText(root, 'image-report.json', 2 * 1024 * 1024)));
	return checkIntegrity(inventory, markdown, {
		async read(path, limit) {
			const name = entry(path);
			try {
				const dir = await root.getDirectoryHandle('images');
				const file = await (await dir.getFileHandle(name)).getFile();
				if (file.size > limit) throw new Error('Oversized image');
				return new Uint8Array(await file.arrayBuffer());
			} catch (error) {
				if (error instanceof DOMException && error.name === 'NotFoundError') return null;
				throw error;
			}
		},
		fetch: repairDownloader(),
		async create(path, bytes) {
			const name = entry(path);
			await navigator.locks.request('paper-clipper-directory-write', async () => {
				const dir = await root.getDirectoryHandle('images', { create: true });
				if (await exists(dir, name)) throw new Error('File appeared during repair');
				await writeFile(dir, name, bytes);
			});
		},
	}, repair);
}
