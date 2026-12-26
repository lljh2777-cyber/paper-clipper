import { fromMarkdown } from 'mdast-util-from-markdown';

const header = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
export const bodyOnly = markdown => markdown.replace(header, '');

export function descendants(root) {
	const nodes = [];
	function visit(node) {
		nodes.push(node);
		node.children?.forEach(visit);
	}
	root.children?.forEach(visit);
	return nodes;
}

// Offsets always address the original text, including BOM, YAML and CRLF.
// Reference definitions are case-folded by mdast. CommonMark uses the first.
export function indexMarkdown(markdown, htmlImages) {
	const frontmatter = markdown.match(header)?.[0] ?? '';
	const offset = frontmatter.length;
	const tree = fromMarkdown(markdown.slice(offset));
	const nodes = descendants(tree);
	const definitions = new Map();
	for (const node of nodes) {
		if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
	}
	const images = [];
	for (const node of nodes) {
		if (node.type === 'html' && htmlImages) {
			htmlImages(node.value, offset + node.position.start.offset, images);
		} else if (node.type === 'image' || node.type === 'imageReference') {
			const definition = node.type === 'image' ? node : definitions.get(node.identifier);
			if (!definition) throw new Error('Unresolved Markdown image reference.');
			images.push({ format: 'markdown', start: offset + node.position.start.offset, end: offset + node.position.end.offset,
				url: definition.url, alt: node.alt ?? '', title: definition.title });
		}
	}
	return { frontmatter, tree, nodes, definitions, images };
}

function markdownImage(image, destination) {
	const alt = (image.alt ?? '').replace(/[\\[\]]/g, '\\$&').replace(/\r?\n/g, ' ');
	const title = image.title ? ` "${image.title.replace(/[\\"]/g, '\\$&').replace(/\r?\n/g, ' ')}"` : '';
	return `![${alt}](<${destination}>${title})`;
}

// Only rewrite successfully saved images. In particular, do not edit a shared
// reference definition: ordinary text links can also point to that definition.
export function imageEdits(images, destinations) {
	const edits = [];
	for (const image of images) {
		const path = destinations.get(image.url);
		if (!path) continue;
		const replacement = image.format === 'html' ? `src="${path}"` : markdownImage(image, path);
		edits.push({ start: image.start, end: image.end, replacement });
		if (image.remove) edits.push({ ...image.remove, replacement: '' });
	}
	return edits;
}

export function applyEdits(markdown, edits) {
	for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start)) {
		markdown = markdown.slice(0, start) + replacement + markdown.slice(end);
	}
	return markdown;
}
