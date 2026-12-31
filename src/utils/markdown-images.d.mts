import type { Root, RootContent, Definition } from 'mdast';

export type ImageOccurrence = { format: 'markdown' | 'html'; start: number; end: number; url: string;
	alt: string; title?: string | null; remove?: { start: number; end: number } };
export type MarkdownEdit = { start: number; end: number; replacement: string };
export function bodyOnly(markdown: string): string;
export function descendants(root: Root | RootContent): RootContent[];
export function indexMarkdown(markdown: string): {
	frontmatter: string; tree: Root; nodes: RootContent[]; definitions: Map<string, Definition>; images: ImageOccurrence[];
};
export function imageEdits(images: ImageOccurrence[], destinations: Map<string, string>): MarkdownEdit[];
export function applyEdits(markdown: string, edits: MarkdownEdit[]): string;
export function imageDestinations(): {
	files: Map<string, string>;
	selected: Map<string, string>;
	plosPreviews: Map<string, string>;
	addDisplay(job: { url: string; plos?: { medium?: string } }, image: { selectedUrl: string; displaySize?: string }, file: string): void;
};
export function localizeMarkdownImages(markdown: string, source: string, index: ReturnType<typeof indexMarkdown>,
	destinations: ReturnType<typeof imageDestinations>, figureLinks?: Record<string, string>): string;
