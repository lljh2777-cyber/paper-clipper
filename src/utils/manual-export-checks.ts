import { bodyOnly } from './markdown-images.mjs';
import { inspectContent } from './paper-integrity.mjs';
import { inspectSource as inspect } from './paper-source-checks.mjs';
import { ManualExportChecks, ManualExportCheckContext,
	manualCheckLimitations, markdownSha256, unassessedManualExportChecks } from './manual-export-report';

export interface ManualExportSnapshot {
	document: Document;
	source: string;
	extractedMarkdown: string;
	templateMarkdown: string;
}

export function checkManualExport(snapshot: ManualExportSnapshot | undefined, output: string, skippedImages?: ReadonlySet<string>): ManualExportChecks {
	if (!snapshot) return unassessedManualExportChecks();
	const extraction = inspect(snapshot, snapshot.extractedMarkdown);
	const template = snapshot.templateMarkdown === snapshot.extractedMarkdown ? extraction : inspect(snapshot, snapshot.templateMarkdown);
	const final = output === snapshot.templateMarkdown && !skippedImages?.size ? template : inspect(snapshot, output, skippedImages);
	const all = [...Object.values(extraction), ...Object.values(template), ...Object.values(final)];
	return {
		schemaVersion: 1, completeness: 'not-assessed',
		preservation: all.some(check => check.status === 'failed') ? 'attention-required' : all.some(check => check.status === 'passed') ? 'passed-within-scope' : 'not-assessed',
		coverage: all.some(check => check.status !== 'not-covered') ? 'partial-source' : 'not-assessed',
		source: 'captured-page',
		changes: { template: snapshot.templateMarkdown === snapshot.extractedMarkdown ? 'unchanged' : 'changed',
			editor: output === snapshot.templateMarkdown ? 'unchanged' : 'changed' },
		stages: { extraction, template, output: final },
		limitations: [...manualCheckLimitations, ...(skippedImages?.size ? ['Extended images excluded by the save selection are outside the output preservation check.'] : [])],
	};
}

export async function prepareManualExportChecks(snapshot: ManualExportSnapshot | undefined, markdown: string, skippedImages?: ReadonlySet<string>): Promise<ManualExportCheckContext> {
	const report = checkManualExport(snapshot, bodyOnly(markdown), skippedImages);
	const content = snapshot && inspectContent(snapshot.document, snapshot.source, markdown, report);
	const compared = Object.entries(content ?? {}).filter(([name, metric]) => name !== 'doi' && metric.state !== 'unchecked');
	if (compared.length) {
		report.coverage = 'partial-source';
		if (compared.some(([, metric]) => metric.state === 'attention')) report.preservation = 'attention-required';
		else if (report.preservation === 'not-assessed') report.preservation = 'passed-within-scope';
	}
	return { inputSha256: await markdownSha256(markdown), report, content };
}
