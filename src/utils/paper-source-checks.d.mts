import type { ManualChecks } from './manual-export-report';

export function inspectSource(snapshot: { document: Document; source: string }, markdown: string, skippedImages?: ReadonlySet<string>): ManualChecks;
export function inspectReferences(document: Document, source: string, markdown: string): ManualChecks['references'] | undefined;
