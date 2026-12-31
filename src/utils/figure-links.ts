import { indexMarkdown } from './markdown-images.mjs';
import { collectImageSources, figureLinksForImages } from './image-sources.mjs';

export function collectFigureLinks(document: Document, source: string, markdown: string): Record<string, string> {
	return figureLinksForImages(document, source, indexMarkdown(markdown).images, collectImageSources(document, source));
}
