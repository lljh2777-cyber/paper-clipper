import type { ManualExportChecks } from './manual-export-report';
import { canonicalUrl, normalizeDoi as parseDoi } from './paper-identity.mjs';
import { digest } from './paper-integrity.mjs';
export { paperFolderName } from './paper-identity.mjs';

export interface PaperIdentity { doi: string | null; published: string | null }

// The editor also sees empty fields and ordinary search strings.
export function normalizeDoi(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	try { return parseDoi(/^(?:doi:\s*)?https?:\/\//i.test(value.trim()) ? value : decodeURIComponent(value)); }
	catch { return null; }
}

export function canonicalPaperUrl(value: string): string {
	try { return canonicalUrl(value); } catch { return value; }
}

export async function paperTranslationMetadata(input: { title: string; source: string; identity: PaperIdentity },
	prepared: { files: Record<string, Uint8Array>; checks: ManualExportChecks; imageCount: number }, id: string) {
	const hash = await digest(prepared.files['paper.md']);
	return {
		schemaVersion: 1, id, doi: input.identity.doi, title: input.title, published: input.identity.published,
		sourceUrl: canonicalPaperUrl(input.source), sourceFile: 'paper.md', translationFile: 'paper.zh-CN.md',
		sourceVersion: { algorithm: 'sha256', value: hash },
		createdAt: new Date().toISOString(), status: 'not-started', model: null, completedSections: [], archiveStatus: 'writing',
		acquisition: { method: 'extension-editor', completeness: prepared.checks.completeness, preservation: prepared.checks.preservation,
			coverage: prepared.checks.coverage, images: prepared.imageCount, checksFile: 'checks.json',
			...(prepared.checks.attachments ? { attachments: prepared.checks.attachments.downloaded, attachmentsReport: 'supplement-report.json' } : {}) },
		translationChecks: 'not-run', humanReview: 'not-reviewed',
	};
}
