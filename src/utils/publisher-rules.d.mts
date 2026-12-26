export const springerNatureHost: RegExp;
export function springerReferenceOrdinals(document: Document): Map<string, string>;
export function springerCaptionForCheck(paragraph: Element, refMap?: Map<string, string>): Element;
export function normalizePublisherMarkup(source: Document, url?: string, options?: {
	inPlace?: boolean; only?: 'mathJaxTex' | 'mathML' | 'publisherLinks' | 'publisherFigures';
}): { document: Document; normalizations: Record<string, number>; mathMLCount: number };
