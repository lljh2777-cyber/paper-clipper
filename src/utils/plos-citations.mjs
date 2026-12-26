// Keep malformed entries visible to completeness checks. Only an explicit
// anchor and printed number can turn an in-text citation into a footnote.
export function plosBibliography(document) {
	return Array.from(document.querySelectorAll('ol.references > li'), entry => {
		const anchor = entry.querySelector(':scope > a.link-target[id]');
		const order = entry.querySelector(':scope > span.order');
		const number = order?.textContent?.trim().match(/^(\d+)\.$/)?.[1];
		return { entry, order, number, href: anchor?.id ? '#' + anchor.id : undefined };
	});
}

export function plosReferenceTargets(document) {
	const targets = new Map();
	for (const { entry, number, href } of plosBibliography(document)) {
		if (entry.id && href && number) targets.set(href, number);
	}
	return targets;
}

export function plosCitationNumber(link, targets) {
	const href = link.getAttribute('href');
	if (!href?.startsWith('#') || link.closest('pre, code')) return;
	// The publisher also marks ordinary fragment links with ref-tip.
	if (!targets.has(href) && !/(?:^#|\.)ref\d+$/i.test(href)) return;
	const match = link.textContent?.trim().match(/^(?:\[(\d+)\]|(\d+))$/);
	return match?.[1] ?? match?.[2];
}

export function plosReferenceText(entry) {
	const copy = entry.cloneNode(true);
	copy.querySelectorAll(':scope > span.order, :scope > a.link-target, :scope > ul.reflinks, :scope > ul.find-nolinks')
		.forEach(node => node.remove());
	return copy.textContent ?? '';
}
