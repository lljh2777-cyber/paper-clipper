import type { ImageQuality } from '../../src/utils/image-sources.mjs';

export function assessPaperIdentity(html: string, expectedDoi: string): { actual: string[]; status: string };
export function cliImageResult(input: string, url: string, document: Document, quality: ImageQuality,
	download: (url: string) => Promise<{ bytes: Uint8Array; contentType: string }>): Promise<{
	downloaded: number; occurrences: number; failed: number; files: Record<string, Uint8Array>;
	selection: { selection: string; displaySize: string; width: number; height: number }; markdown: string;
}>;
