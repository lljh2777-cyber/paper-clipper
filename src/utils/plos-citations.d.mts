export function plosBibliography(document: Document): Array<{
	entry: Element; order: Element | null; number?: string; href?: string;
}>;
export function plosReferenceTargets(document: Document): Map<string, string>;
export function plosCitationNumber(link: Element, targets: ReadonlyMap<string, unknown>): string | undefined;
export function plosReferenceText(entry: Element): string;
