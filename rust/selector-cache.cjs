// Reuse compiled rules only. Defuddle edits the document while evaluating
// them, so caching matches or ancestor lookups would produce stale results.
const css = require('css-select');
const { isTraversal, parse } = require('css-what');
const byAdapter = new WeakMap();

// Linkedom joins classList into a new string on each lookup. Defuddle's
// cleanup lists can test dozens of classes on the same element. Share that
// one value only until this invocation returns, including on errors.
function compileGroup(query, options) {
	const { adapter } = options;
	let target, classes;
	const match = css.compile(query, { ...options, adapter: {
		...adapter,
		getAttributeValue(node, name) {
			if (name === 'class' && node === target) return classes ??= adapter.getAttributeValue(node, name);
			return adapter.getAttributeValue(node, name);
		},
	} });
	return element => {
		target = element;
		try { return match(element); }
		finally { target = classes = undefined; }
	};
}

// Only the compound after the final combinator constrains the element
// being tested. Group by one required tag or attribute and let css-select
// evaluate each full rule, including its ancestors, siblings and pseudos.
function compileList(query, options) {
	const { adapter } = options;
	if (options.xmlMode || !adapter.hasAttrib) return compileGroup(query, options);
	const tags = new Map(), attributes = new Map(), other = [];
	for (const rules of parse(query)) {
		const target = rules.slice(rules.findLastIndex(isTraversal) + 1);
		const tag = target.find(rule => rule.type === 'tag');
		// Inequality and empty values can match an absent attribute.
		const attr = target.find(rule => rule.type === 'attribute' && rule.action !== 'not' && rule.value !== '');
		if (!tag && !attr) {
			other.push(rules);
			continue;
		}
		const groups = tag ? tags : attributes;
		const key = (tag ?? attr).name.toLowerCase();
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(rules);
	}
	for (const groups of [tags, attributes]) {
		for (const [name, rules] of groups) groups.set(name, compileGroup(rules, options));
	}
	const rest = other.length ? compileGroup(other, options) : undefined;
	return element => {
		if (!adapter.isTag(element)) return false;
		if (tags.get(adapter.getName(element))?.(element) || rest?.(element)) return true;
		for (const [name, test] of attributes) {
			if (adapter.hasAttrib(element, name) && test(element)) return true;
		}
		return false;
	};
}

function compileRule(query, options) {
	const { adapter } = options;
	if (/^\.[a-zA-Z][\w-]*$/.test(query)) {
		const name = query.slice(1);
		return element => adapter.isTag(element) && element.classList.contains(name);
	}
	if (/^[a-z][a-z0-9-]*$/.test(query)) {
		return element => adapter.isTag(element) && adapter.getName(element) === query;
	}
	if (query.length > 120 && query.includes(',')) return compileList(query, options);
	return css.compile(query, options);
}

function compile(query, options, context) {
	if (context || !options?.adapter || options.context || typeof query !== 'string' ||
		Object.keys(options).some(key => !['adapter', 'strict', 'context', 'xmlMode'].includes(key))) {
		return css.compile(query, options, context);
	}
	if (query.length > 768 || query.includes(':')) {
		return query.length > 120 && query.includes(',') && !query.includes(':scope')
			? compileList(query, { ...options, cacheResults: false }) : css.compile(query, options);
	}
	let rules = byAdapter.get(options.adapter);
	if (!rules) {
		rules = new Map();
		byAdapter.set(options.adapter, rules);
	}
	const key = (options.xmlMode ? 'x' : 'h') + (options.strict ? 's' : 'n') + query;
	let match = rules.get(key);
	if (!match) {
		match = compileRule(query, { ...options, cacheResults: false });
		if (rules.size < 384) rules.set(key, match);
	}
	return match;
}

function is(element, query, options) {
	return typeof query === 'string' ? compile(query, options)(element) : css.is(element, query, options);
}

module.exports = { ...css, compile, is };
