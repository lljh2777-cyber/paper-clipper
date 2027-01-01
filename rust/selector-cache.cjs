// Reuse compiled rules only. Defuddle edits the document while evaluating
// them, so caching matches or ancestor lookups would produce stale results.
const css = require('css-select');
const byAdapter = new WeakMap();

function compile(query, options, context) {
	if (context || !options?.adapter || options.context || typeof query !== 'string' ||
		query.length > 768 || query.includes(':') ||
		Object.keys(options).some(key => !['adapter', 'strict', 'context', 'xmlMode'].includes(key))) {
		return css.compile(query, options, context);
	}
	let rules = byAdapter.get(options.adapter);
	if (!rules) {
		rules = new Map();
		byAdapter.set(options.adapter, rules);
	}
	const key = (options.xmlMode ? 'x' : 'h') + (options.strict ? 's' : 'n') + query;
	let match = rules.get(key);
	if (!match) {
		match = css.compile(query, { ...options, cacheResults: false });
		if (rules.size < 384) rules.set(key, match);
	}
	return match;
}

function is(element, query, options) {
	return typeof query === 'string' ? compile(query, options)(element) : css.is(element, query, options);
}

module.exports = { ...css, compile, is };
