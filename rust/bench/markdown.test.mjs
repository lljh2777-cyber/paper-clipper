import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { inspectHtml } from '../../scripts/paper-validation.mjs';
import { proseRenderer } from '../markdown.mjs';

globalThis.window = globalThis;
globalThis.document = parseHTML('<!doctype html><html></html>').document;
globalThis.DOMParser = class { parseFromString(html) { return parseHTML(html).document; } };
const require = createRequire(import.meta.url);
const { createMarkdownContent } = require('../../node_modules/defuddle/dist/index.full.js');
const wasm = readFileSync(new URL('../target/wasm32-unknown-unknown/release/paper_markdown.wasm', import.meta.url));
const render = proseRenderer(wasm, createMarkdownContent);
const url = 'https://example.org/article';

test('compiled selectors track changed ancestors without caching elements or scopes', () => {
	const selectors = require('../selector-cache.cjs');
	const { document } = parseHTML('<html><body><article><div><p>Content</p></div></article></body></html>');
	const article = document.querySelector('article');
	const p = document.querySelector('p');
	const adapter = {
		isTag: node => node.nodeType === 1,
		getName: node => node.localName,
		getParent: node => node.parentNode,
		getAttributeValue: (node, name) => node.getAttribute(name) ?? undefined,
	};
	const options = { adapter, xmlMode: false };
	const test = selectors.compile('.story p', options);
	assert.equal(test, selectors.compile('.story p', options));
	assert.equal(test(p), false);
	article.setAttribute('class', 'story');
	assert.equal(test(p), true);
	article.removeAttribute('class');
	assert.equal(test(p), false);
	assert.notEqual(test, selectors.compile('.story p', { adapter, xmlMode: true }));
	assert.equal(selectors.is(p, ':scope', { adapter, context: p }), true);
	assert.equal(selectors.is(p, ':scope', { adapter, context: article }), false);
});

test('read-only page inspection agrees with a fresh parse and preserves the shared DOM', () => {
	const source = 'https://www.frontiersin.org/article';
	const head = '<html><head><title hidden>Access denied</title><title>Title</title>' +
		'<link rel="canonical" href="/article?full"></head><body>';
	const link = '<a class="ArticleReference" href="#e1">1</a>';
	for (const html of [
		head + '<p>Sign <span hidden>skip</span>in to access the full text</p>',
		head + '<template>Purchase access to this article</template><style>Purchase access to this article</style>',
		head + '<div aria-hidden="true">Purchase access to this article' + link + '</div>',
		head + link + '<div hidden><div id="e1"></div></div>',
		head + link + '<div hidden id="e1"></div><span id="e1"></span>',
		head + '<script>Purchase access to this article</script><noscript>' + link + '</noscript>',
		'<html><body><article>Fragment</article></body></html>',
		'<html><head><title>Just a moment</title></head><body hidden>Article</body></html>',
	]) {
		const { document } = parseHTML(html);
		const before = document.toString();
		assert.deepEqual(inspectHtml(document, source), inspectHtml(html, source));
		assert.equal(document.toString(), before);
	}
});

test('worker selectors match css-select, reading a class string once per list and element', () => {
	const selectors = require('../selector-cache.cjs');
	const css = require('css-select');
	const { document } = parseHTML('<article class="outer"><p class="paper other">A</p><p>B</p></article>');
	const [first, second] = document.querySelectorAll('p');
	let reads = 0;
	const adapter = {
		isTag: node => node.nodeType === 1,
		getName: node => node.localName,
		getParent: node => node.parentNode,
		getAttributeValue(node, name) {
			if (name === 'class') reads++;
			return node.getAttribute(name) ?? undefined;
		},
	};
	const options = { adapter, xmlMode: false };
	const many = Array.from({ length: 32 }, (_, i) => '.missing-' + i).join(',');
	const query = many + ',.last';
	const match = selectors.compile(query, options);
	assert.equal(match(first), false);
	assert.equal(reads, 1);
	first.classList.add('last');
	assert.equal(match(first), true);
	assert.equal(match(second), false);
	first.classList.remove('last');
	assert.equal(match(first), false);
	for (const rule of ['p', '.paper', '.Paper', '.other', query, many + ',.outer p', many + ',p:not(.other)']) {
		const expected = css.compile(rule, { ...options, cacheResults: false });
		const actual = selectors.compile(rule, options);
		for (const node of [first, second, first.firstChild]) assert.equal(actual(node), expected(node), rule);
	}
});

test('long selector lists use the target of combinators and respect negative and empty attributes', () => {
	const selectors = require('../selector-cache.cjs');
	const css = require('css-select');
	const { document } = parseHTML('<article><div class="intro"><p>A</p></div><p>B</p><span>C</span></article>');
	const adapter = {
		isTag: node => node.nodeType === 1,
		getName: node => node.localName,
		getParent: node => node.parentNode,
		getChildren: node => node.childNodes,
		getSiblings: node => node.parentNode.childNodes,
		hasAttrib: (node, name) => node.hasAttribute(name),
		getAttributeValue: (node, name) => node.getAttribute(name) ?? undefined,
	};
	const options = { adapter, xmlMode: false };
	const filler = Array.from({ length: 24 }, (_, i) => '.absent-' + i).join(',');
	const [first, second] = document.querySelectorAll('p');
	const article = document.querySelector('article');
	const checks = [
		'div.intro > P,div + p,article .target', 'P[data-x="a,b"],[Id="target" i],.Target',
		'[data-x!="no"]', '[class=""]', ':not(p):not(div)', 'article > :is(span,p),div ~ .next',
	].map(rule => {
		const query = filler + ',' + rule;
		return [rule, selectors.compile(query, options), css.compile(query, { ...options, cacheResults: false })];
	});
	const compareAll = () => {
		for (const [rule, actual, expected] of checks) {
			for (const node of [article, ...article.querySelectorAll('*'), first.firstChild]) {
				assert.equal(actual(node), expected(node), rule);
			}
		}
	};
	compareAll();
	first.parentNode.removeAttribute('class');
	first.setAttribute('data-x', 'a,b');
	second.id = 'TARGET';
	second.className = 'next';
	compareAll();
	first.setAttribute('data-x', 'no');
	article.append(first);
	second.removeAttribute('id');
	second.className = 'Target';
	compareAll();
});

test('a valid but unrelated Wasm module cannot pose as the prose renderer', () => {
	const emptyModule = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
	assert.throws(() => proseRenderer(emptyModule, createMarkdownContent), /Incompatible/);
});

function compare(html) {
	const { markdown, blocks } = render(html, url);
	assert.equal(markdown, createMarkdownContent(html, url), html.slice(0, 180));
	return blocks;
}

test('Rust renders adjacent headings, paragraphs, text styles, links and superscripts', () => {
	const html = '<article><H2>方法</H2> <p>α &amp; β [1] 10<sup>2</sup></p> <p>CO<sub>2</sub> and ' +
		'<strong>bold</strong> or <em>italic</em>. <a href="https://example.org/a(b)">A link</a></p></article>';
	assert.equal(compare(html), 3);
});

test('Wasm preserves Unicode link destinations, adjacent parentheses and all supported heading levels', () => {
	for (const depth of [2, 3, 4, 5, 6]) {
		const tag = 'h' + depth;
		const html = '<' + tag + '>附录</' + tag + '><p><a href="/文()/(α)">A</a> <a href="/b">B</a></p>';
		assert.equal(compare(html), 2);
	}
});

test('a single bare prose run needs no second HTML renderer', () => {
	const fast = proseRenderer(wasm, () => assert.fail('unexpected second render'));
	const html = '<h2>结果</h2><p>α  β <em>text</em> 10<sup>−2</sup> [1]</p>';
	const result = fast(html, url);
	assert.equal(result.markdown, createMarkdownContent(html, url));
	assert.equal(result.bytes, Buffer.byteLength(html));
	assert.equal(result.blocks, 2);
});

test('mixed content preserves references, tables, figures and math', () => {
	for (const fragment of [
		'<p>We observed &gt;500 genes and &lt;6 samples.</p>',
		'<p><sup id="fnref:8"><a href="#fn:8">8</a></sup> m<sup>2</sup></p>',
		'<p><a href="#fnref:2">Back</a></p>',
		'<div class="callout" data-callout="note"><p>First</p><p>Second</p></div>',
		'<p><math><mi>x</mi><mo>=</mo><mn>3</mn></math></p>',
		'<figure><img alt="A" src="https://example.org/a.png"><figcaption>Figure 1.</figcaption></figure>',
		'<table><tr><td><p>One</p></td><td>Two</td></tr></table>',
		'<ul><li><p>List</p></li></ul>', '<blockquote><p>Quote</p></blockquote>',
		'<pre><code>let x = 1;</code></pre>', '<p><strong>outer <i>inner</i></strong></p>',
		'<p><a href="https://example.org/" title="X">Link title</a></p>',
	]) assert.equal(compare('<main><p>Start</p>' + fragment + '<p>End</p></main>'), 2);
});

test('inline escaping, whitespace and non-ASCII remain byte identical', () => {
	for (const text of ['粒子 Ω 🧪', 'x_y * z [1] \\a', 'A  B\n C\tD', 'a <b>b</b> c', 'α\u00a0β',
		'2019. Numbered', '## not a heading', '&lt;script&gt;', 'a&#62;b', 'A &amp; B',
		'a <i>space </i>b', 'Dr. <a href="#ref">1</a>!', '<em>a</em> <strong>b</strong>',
		'a <sup>−3</sup> &gt; x', 'a+b <sub>2</sub>', 'C#', 'x <a href="#q"> [1] </a> y',
		'one&nbsp;two', 'a&nbsp;<em>b</em>', '<i>x</i>_y', '<b>a</b>-test', '<b>yes</b>_two',
		'B&lt;tag&gt;', '&#65;-x', 'one &amp;# unknown', 'A&#45;z', 'x&#91;12&#93;']) {
		compare('<main><p>Before.</p><p>' + text + '</p><p>After.</p></main>');
	}
});

test('marker collisions, malformed input and unsupported markup retain the reference path', () => {
	for (const html of ['<p>PCPROSEBLOCK0END</p>', '<p>unclosed', '<p>1. List</p>',
		'<p>PCPROSE&#66;LOCK0END</p>', '<p>Line\r\nbreak</p>', '<article><p><img src="a.png"></p></article>']) {
		assert.equal(compare(html), 0);
	}
	const oversized = 'x'.repeat(4 * 1024 * 1024 + 1);
	const fallback = proseRenderer(wasm, html => html);
	assert.equal(fallback(oversized, url).markdown, oversized);
});
