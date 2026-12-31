import { createImageCache, type CacheEntry } from './image-cache.mjs';

// Keep images out of browser sync, extension preferences and archive files.
function openDatabase(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open('paper-clipper-image-cache', 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore('entries');
			request.result.createObjectStore('images');
		};
		request.onblocked = request.onerror = () => reject(new Error('Image cache unavailable'));
		request.onsuccess = () => resolve(request.result);
	});
}

function result<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

export function browserImageCache() {
	if (typeof indexedDB === 'undefined') return;
	let db: Promise<IDBDatabase> | undefined;
	const database = () => db ??= openDatabase();
	return createImageCache({
		async list() {
			const store = (await database()).transaction('entries').objectStore('entries');
			return result<CacheEntry[]>(store.getAll());
		},
		async read(slot) {
			const store = (await database()).transaction('images').objectStore('images');
			return result<Uint8Array>(store.get(slot));
		},
		async write(meta, bytes) {
			const transaction = (await database()).transaction(['entries', 'images'], 'readwrite');
			return new Promise<void>((resolve, reject) => {
				transaction.oncomplete = () => resolve();
				transaction.onabort = transaction.onerror = () => reject(transaction.error);
				transaction.objectStore('images').put(bytes, meta.slot);
				transaction.objectStore('entries').put(meta, meta.slot);
			});
		},
	});
}
