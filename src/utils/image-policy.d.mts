import type { ImageQuality, ImageSources, imageDownloadPlan } from './image-sources.mjs';
import type { ImageOccurrence } from './markdown-images.mjs';

export const imageLimits: Readonly<{ count: number; file: number; total: number }>;
export const imageTimeout: number;
export const retryDelays: readonly number[];
export function isRetryableImageStatus(status: number): boolean;
export function isDisplayMime(type: string): boolean;
export function imageExtension(bytes: Uint8Array, contentType: string, options?: { tiff?: boolean }): string;
export function dimensions(bytes: Uint8Array): { width?: number; height?: number };

type ImageJob = ReturnType<typeof imageDownloadPlan> & { url: string; index: number; stem: string; occurrences: number };
type ImageData = { bytes: Uint8Array; extension: string };
export type DisplayImage = ImageData & {
	selectedUrl: string;
	selection: 'preferred' | 'original-fallback' | 'medium-fallback' | 'original';
	displaySize?: string;
};
export function imageJobs(images: ImageOccurrence[], source: string, sources: ImageSources, quality: ImageQuality, numberWidth?: number): ImageJob[];
export function selectDisplayImage(job: ImageJob, retrieve: (url: string) => Promise<ImageData>, signal?: AbortSignal): Promise<DisplayImage>;
export function displayDetails(image: DisplayImage): Pick<DisplayImage, 'selection' | 'displaySize'> & ReturnType<typeof dimensions>;
