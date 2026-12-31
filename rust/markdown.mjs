// Only the optional Node conversion worker loads this local, import-free module.
export function proseRenderer(wasm, reference) {
	const { memory, paper_input, paper_render, paper_output, paper_version } =
		new WebAssembly.Instance(new WebAssembly.Module(wasm)).exports;
	if (!(memory instanceof WebAssembly.Memory) || paper_version?.() !== 1 ||
		![paper_input, paper_render, paper_output].every(fn => typeof fn === 'function')) {
		throw new Error('Incompatible paper-markdown WebAssembly module.');
	}
	const decoder = new TextDecoder('utf-8', { fatal: true });
	return (html, url) => {
		const original = () => ({ markdown: reference(html, url), blocks: 0, bytes: 0 });
		const length = Buffer.byteLength(html);
		const address = paper_input(length);
		if (!address) return original();
		Buffer.from(memory.buffer, address, length).write(html);
		const size = paper_render();
		if (!size) return original();
		// Re-read the buffer after Rust allocations, which may grow Wasm memory.
		const output = new Uint8Array(memory.buffer, paper_output(), size);
		const [reduced, parts, blocks, bytes] = JSON.parse(decoder.decode(output));
		// With one bare marker there is no remaining HTML for Turndown.
		if (parts.length === 1 && reduced === '<p>PCPROSEBLOCK0END</p>') {
			return { markdown: parts[0], blocks, bytes };
		}
		const rendered = reference(reduced, url);
		let seen = 0;
		const markdown = rendered.replace(/PCPROSEBLOCK(\d+)END/g, (token, id) =>
			id === String(seen) && seen < parts.length ? parts[seen++] : token);
		// If the renderer moved or dropped a marker, use the original fragment.
		if (seen !== parts.length || markdown.includes('PCPROSEBLOCK')) return original();
		return { markdown, blocks, bytes };
	};
}
