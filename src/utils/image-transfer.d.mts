import type { ImageCache } from './image-cache.mjs';
export function retryAfterDelay(header?: string | null, now?: number): number | undefined;
export function accessChallenge(status: number, type?: string | null, mitigation?: string | null): boolean;
export function createImageRange(): {
	headers(): Record<string, string> | undefined;
	open(status: number, get: (name: string) => string | null): {
		chunks: Uint8Array[]; size: number; total?: number; lifetime?: number;
	} | undefined;
};
export function createImageTransfer(options?: { cooldown?: ImageCache['cooldown'];
	now?: () => number; wait?: (ms: number, signal?: AbortSignal) => Promise<void> }): {
	transfer<T>(url: string, operation: () => Promise<T>, options?: { signal?: AbortSignal; retries?: number }): Promise<T>;
	retryAt: Map<string, number>;
	stats: { requests: number; retries: number; hits: number; paused: number };
	resume(): void;
};
