import { parseHTML } from 'linkedom';
import { checkDocumentSections } from '../src/utils/paper-section-checks.mjs';
export { sourceSectionsVersion } from '../src/utils/paper-section-checks.mjs';

export function checkSourceSections(html, markdown, url) {
	return checkDocumentSections(() => parseHTML(html).document, markdown, url);
}
