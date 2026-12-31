export interface CacheEntry {
	slot: number;
	key: string;
	expires: number;
	size: number;
	type?: string;
	sha256?: string;
}
export interface ImageStorage {
	list(): Promise<CacheEntry[]>;
	read(slot: number): Promise<Uint8Array>;
	write(meta: CacheEntry, bytes: Uint8Array): Promise<void>;
}
export interface ImageCache {
	get(source: string, url: string, tiff: boolean, limit: number, expectedHash?: string):
		Promise<{ bytes: Uint8Array; contentType: string; extension: string } | undefined>;
	save(source: string, url: string, tiff: boolean, value: { bytes: Uint8Array; contentType: string; lifetime?: number }): Promise<void>;
	cooldown: { read(origin: string): Promise<number | undefined>; write(origin: string, until: number): Promise<void> };
}
export function createImageCache(storage?: ImageStorage, now?: () => number): ImageCache | undefined;
export function cacheKey(source: string, url: string, tiff: boolean): Promise<string | undefined>;
export function cacheLifetime(control?: string | null, age?: string | null): number;
