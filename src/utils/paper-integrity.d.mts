import type { ImageQuality } from './image-sources.mjs';

export type Metric = { state: 'pass' | 'attention' | 'unchecked'; matched?: number; expected?: number; actual?: number; positions?: number[] };
export type ContentChecks = Record<string, Metric>;
export type ImageRecord = {
	path: string; kind: 'tiff' | 'display'; url?: string; sha256?: string; size?: number;
	width?: number; height?: number; selection?: string; displaySize?: string;
};
export type IntegrityReport = {
	schemaVersion: 1; source?: string; quality: ImageQuality; content: ContentChecks; markdownSha256: string;
	status: Metric['state']; metrics: ContentChecks; files: (ImageRecord & { state: 'missing' | 'conflict' | 'ok' })[];
	changed: boolean; bytes: number; widthMin?: number; widthMax?: number;
	missing: string[]; conflicts: string[]; repairable: string[]; restored: string[]; failed?: string[];
};
export { imageLimits } from './image-policy.mjs';
export function readInventory(inventory: unknown, loadImageReport: () => Promise<unknown>): Promise<unknown>;
export function imagePath(path: string): [string, string];
export function digest(data: string | Uint8Array): Promise<string>;
type SourceCheck = { status: string; expected: number; matched: number };
export function inspectContent(document: Document, source: string, markdown: string,
	checks?: { stages: { output: { captions: SourceCheck; references: SourceCheck } } }): ContentChecks;
export function imageRecord(source: string, path: string, url: string | undefined, data?: Uint8Array,
	quality?: Pick<ImageRecord, 'selection' | 'displaySize'>): Promise<ImageRecord>;
export function createIntegrity(source: string, quality: ImageQuality, content: ContentChecks | undefined, markdown: string, files: ImageRecord[]): Promise<IntegrityReport>;
export function checkIntegrity(manifest: unknown, markdown: string, io: {
	read(path: string, limit: number): Promise<Uint8Array | null>;
	fetch(url: string, source: string, limit: number, tiff: boolean, expectedHash?: string): Promise<Uint8Array>;
	create(path: string, bytes: Uint8Array): Promise<void>;
}, repair?: boolean): Promise<IntegrityReport>;
export function integrityRows(report: Pick<IntegrityReport, 'metrics'>, chinese?: boolean): { state: Metric['state'] | 'info'; label: string; value: string }[];
