//! Accelerate supported prose in the HTML fragment produced by Defuddle.
//! The caller retains the original fragment for unsupported markup.

use html5gum::{DefaultEmitter, HtmlString, StartTag, Token, Tokenizer};
use std::borrow::Cow;
use std::fmt::Write;

const MARKER: &str = "PCPROSEBLOCK";
const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct Prose {
    start: usize,
    markdown: String,
    closing: Option<Cow<'static, str>>,
    inner: usize,
    raw: bool,
}

impl Prose {
    // Only flat, unambiguous inline markup. Preserve citations, math, rich
    // links, images and nested formatting for the complete renderer.
    fn open(&mut self, tag: &StartTag<usize>) -> Option<()> {
        if self.closing.is_some() {
            return None;
        }
        let name = tag.name.as_slice();
        let close = if name == b"a" && tag.attributes.len() == 1 {
            let href = std::str::from_utf8(&tag.attributes.get(b"href".as_slice())?.value).ok()?;
            if href.is_empty()
                || href.contains("#fnref")
                || href.contains(['<', '>', '"', '\\'])
                || href.contains(char::is_whitespace)
            {
                return None;
            }
            self.markdown.push('[');
            // Append escaped spans directly to the closing delimiter. Most
            // publication URLs need no escaping at all.
            let mut end = String::with_capacity(href.len() + 3);
            end.push_str("](");
            let mut start = 0;
            for (index, _) in href.match_indices(['(', ')']) {
                end.push_str(&href[start..index]);
                end.push('\\');
                start = index;
            }
            end.push_str(&href[start..]);
            end.push(')');
            Cow::Owned(end)
        } else if tag.attributes.is_empty() {
            let (open, close) = match name {
                b"b" | b"strong" => ("**", "**"),
                b"i" | b"em" => ("*", "*"),
                b"sub" => ("<sub>", "</sub>"),
                b"sup" => ("<sup>", "</sup>"),
                _ => return None,
            };
            self.raw = open.starts_with('<');
            self.markdown.push_str(open);
            Cow::Borrowed(close)
        } else {
            return None;
        };
        self.inner = self.markdown.len();
        self.closing = Some(close);
        Some(())
    }

    fn close(&mut self) -> Option<()> {
        let text = self.markdown.get(self.inner..)?;
        if text.is_empty()
            || text.starts_with(char::is_whitespace)
            || text.ends_with(char::is_whitespace)
        {
            return None;
        }
        self.markdown.push_str(&self.closing.take()?);
        self.raw = false;
        Some(())
    }

    fn text(&mut self, text: &str) -> Option<()> {
        if self.raw {
            if !text
                .chars()
                .all(|c| c.is_alphanumeric() || "+−-.,=".contains(c))
            {
                return None;
            }
            self.markdown.push_str(text);
            return Some(());
        }
        // Ambiguous line starts and literal tags depend on the surrounding
        // HTML. Let the reference renderer handle the entire paragraph.
        let trimmed = text.trim_start();
        if trimmed.starts_with(['-', '+', '=', '#', '~', '>'])
            || trimmed.as_bytes().first().is_some_and(u8::is_ascii_digit)
                && trimmed
                    .trim_start_matches(|c: char| c.is_ascii_digit())
                    .starts_with(". ")
        {
            return None;
        }
        // Copy ordinary prose in runs. Only ASCII bytes split a run, so every
        // slice boundary is also a UTF-8 boundary.
        let mut start = 0;
        for (i, byte) in text.bytes().enumerate() {
            match byte {
                b'<' | b'>' | 0 => return None,
                b' ' if i > start && text.as_bytes()[i - 1] != b' ' => continue,
                b' ' | b'\t' | b'\r' | b'\n' => {
                    self.markdown.push_str(&text[start..i]);
                    if !self.markdown.is_empty() && !self.markdown.ends_with(' ') {
                        self.markdown.push(' ');
                    }
                }
                b'\\' | b'*' | b'\x60' | b'[' | b']' | b'_' => {
                    self.markdown.push_str(&text[start..i]);
                    self.markdown.push('\\');
                    self.markdown.push(char::from(byte));
                }
                _ => continue,
            }
            start = i + 1;
        }
        self.markdown.push_str(&text[start..]);
        Some(())
    }
}

fn void(name: &[u8]) -> bool {
    matches!(
        name,
        b"area"
            | b"base"
            | b"br"
            | b"col"
            | b"embed"
            | b"hr"
            | b"img"
            | b"input"
            | b"link"
            | b"meta"
            | b"param"
            | b"source"
            | b"track"
            | b"wbr"
    )
}

pub fn render(html: &str) -> Option<Vec<u8>> {
    serde_json::to_vec(&render_plan(html)?).ok()
}

// Keep non-prose ranges byte-for-byte. Each run of adjacent paragraphs
// becomes one isolated block, so tables and footnote lists still see the
// original document context. Spans index UTF-8 bytes, not JS characters.
fn render_plan(html: &str) -> Option<(String, Vec<String>, usize, usize)> {
    if html.len() > LIMIT || html.contains(MARKER) || html.contains('\r') {
        return None;
    }
    let mut emitter = DefaultEmitter::<usize>::new_with_span();
    emitter.naively_switch_states(true);
    // A container with class-specific rules (for example a callout) may
    // prefix every line. Such subtrees must stay intact, including children.
    let mut stack: Vec<(HtmlString, bool)> = Vec::new();
    let mut block: Option<Prose> = None;
    let mut fragments: Vec<String> = Vec::new();
    let mut reduced = String::new();
    let (mut last, mut count, mut bytes) = (0, 0, 0);
    for token in Tokenizer::new_with_emitter(html, emitter) {
        match token.ok()? {
            Token::StartTag(tag) => {
                let name = tag.name.as_slice();
                let prose = stack.last().is_none_or(|(_, transparent)| *transparent);
                if stack.len() >= 128 {
                    return None;
                }
                if let Some(p) = &mut block {
                    if p.open(&tag).is_none() {
                        block = None;
                    }
                } else if matches!(name, b"p" | b"h2" | b"h3" | b"h4" | b"h5" | b"h6")
                    && tag.attributes.is_empty()
                    && !tag.self_closing
                    && prose
                {
                    let mut p = Prose {
                        start: tag.span.start,
                        ..Prose::default()
                    };
                    if name[0] == b'h' {
                        p.markdown
                            .push_str(&"######"[..usize::from(name[1] - b'0')]);
                        p.markdown.push(' ');
                    }
                    block = Some(p);
                }
                if !void(name) && !tag.self_closing {
                    let transparent = prose
                        && matches!(name, b"article" | b"main" | b"section" | b"div")
                        && tag
                            .attributes
                            .keys()
                            .all(|attr| matches!(attr.as_slice(), b"lang" | b"dir" | b"id"));
                    stack.push((tag.name, transparent));
                }
            }
            Token::String(text) => {
                if let Some(p) = &mut block
                    && p.text(std::str::from_utf8(&text.value).ok()?).is_none()
                {
                    block = None;
                }
            }
            Token::EndTag(tag) => {
                if stack.pop()?.0 != tag.name {
                    return None;
                }
                let Some(mut p) = block.take() else {
                    continue;
                };
                if p.closing.is_some() {
                    if p.close().is_some() {
                        block = Some(p);
                    }
                    continue;
                }
                // The DOM tokenizer splits text around character references.
                // A fresh node can change Markdown line-start escaping.
                if html
                    .get(p.start..tag.span.end)?
                    .split('&')
                    .skip(1)
                    .any(|part| !part.starts_with("amp; "))
                {
                    continue;
                }
                let body = p.markdown.trim_end_matches(' ');
                if body.is_empty()
                    || body.trim_matches('#').is_empty()
                    || body.starts_with(char::is_whitespace)
                    || body.ends_with(char::is_whitespace)
                    || body.contains(MARKER)
                    || body.contains("![")
                    || body.contains("[](")
                {
                    continue;
                }
                let gap = html.get(last..p.start)?;
                if !fragments.is_empty() && gap.bytes().all(|b| b.is_ascii_whitespace()) {
                    let prev = fragments.last_mut()?;
                    prev.push_str("\n\n");
                    prev.push_str(body);
                } else {
                    reduced.push_str(gap);
                    write!(reduced, "<p>{MARKER}{}END</p>", fragments.len()).ok()?;
                    p.markdown.truncate(body.len());
                    fragments.push(p.markdown);
                }
                last = tag.span.end;
                bytes += last.checked_sub(p.start)?;
                count += 1;
            }
            Token::Error(_) => return None,
            _ => block = None,
        }
    }
    if !stack.is_empty() || fragments.is_empty() {
        return None;
    }
    reduced.push_str(html.get(last..)?);
    Some((reduced, fragments, count, bytes))
}

// Once tokenization is complete the plan owns its strings. Reuse the input
// allocation for the response instead of growing a second Wasm buffer.
#[cfg(any(test, target_arch = "wasm32"))]
fn render_in_place(buffer: &mut Vec<u8>) -> Option<usize> {
    let plan = render_plan(std::str::from_utf8(buffer).ok()?)?;
    buffer.clear();
    serde_json::to_writer(&mut *buffer, &plan).ok()?;
    Some(buffer.len())
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::RefCell;
    thread_local! {static BUFFER: RefCell<Vec<u8>> = const {RefCell::new(Vec::new())};}

    // SAFETY: These uniquely named exports belong to this standalone module.
    // JS writes into an initialized allocation and reads the result before
    // the next call. No pointer from the caller is ever dereferenced by Rust.
    #[unsafe(no_mangle)]
    pub extern "C" fn paper_version() -> u32 {
        1
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn paper_input(len: usize) -> *mut u8 {
        if len > super::LIMIT {
            return std::ptr::null_mut();
        }
        BUFFER.with_borrow_mut(|buf| {
            buf.resize(len, 0);
            buf.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn paper_render() -> usize {
        BUFFER.with_borrow_mut(|buf| super::render_in_place(buf).unwrap_or(0))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn paper_output() -> *const u8 {
        BUFFER.with_borrow(|buf| buf.as_ptr())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn plan(html: &str) -> serde_json::Value {
        serde_json::from_slice(&render(html).unwrap()).unwrap()
    }
    #[test]
    fn reuse_input_for_output_across_different_sizes_and_invalid_html() {
        let mut buffer = Vec::with_capacity(4096);
        let original = buffer.as_ptr();
        for html in ["<p>中文 🙂</p>", "<p>short</p>"] {
            buffer.clear();
            buffer.extend_from_slice(html.as_bytes());
            assert_eq!(render_in_place(&mut buffer), Some(buffer.len()));
            assert_eq!(buffer.as_ptr(), original);
            assert_eq!(buffer, render(html).unwrap());
        }
        for bytes in [b"<p>broken".as_slice(), &[0xff]] {
            buffer.clear();
            buffer.extend_from_slice(bytes);
            assert_eq!(render_in_place(&mut buffer), None);
        }
        let html = "<p>Study \"quoted\"</p><img src=\"x\">".repeat(1000);
        buffer.clear();
        buffer.extend_from_slice(html.as_bytes());
        assert_eq!(render_in_place(&mut buffer), Some(buffer.len()));
        assert_eq!(buffer, render(&html).unwrap());
    }

    #[test]
    fn links_escape_adjacent_parentheses_without_splitting_utf8() {
        let result = plan(r#"<h6>附录</h6><p><a href="/文()/(α)">A</a> <a href="/b">B</a></p>"#);
        assert_eq!(
            result[1][0],
            "###### 附录\n\n[A](/文\\(\\)/\\(α\\)) [B](/b)"
        );
        assert_eq!(result[2], 2);
    }

    #[test]
    fn utf8_entities_and_ranges() {
        let result = plan(
            r#"<main><H2>方法</H2> <p>α &amp; β [1] <i>測試</i> 10<sup>2</sup>.</p><img src="x"></main>"#,
        );
        assert_eq!(
            result[0],
            r#"<main><p>PCPROSEBLOCK0END</p><img src="x"></main>"#
        );
        assert_eq!(
            result[1][0],
            "## 方法\n\nα & β \\[1\\] *測試* 10<sup>2</sup>."
        );
        assert_eq!(result[2], 2);
    }
    #[test]
    fn preserve_utf8_runs_and_collapse_spaces_across_inline_tags() {
        let result = plan("<p>  α\t β   *中_[1]  <i>文</i>\n λ 🙂 </p><p>A  B</p>");
        assert_eq!(result[1][0], "α β \\*中\\_\\[1\\] *文* λ 🙂\n\nA B");
        assert_eq!(result[2], 2);
    }

    #[test]
    fn leave_sensitive_contexts_intact() {
        for value in [
            "<p>more &gt;500</p>",
            "<p>&#65;-x</p>",
            r#"<div class="callout" data-callout="note"><div><p>Quote</p></div></div>"#,
            r##"<p><a href="#fnref:2">back</a></p>"##,
            "<p><math>x</math></p>",
            "<table><tr><td><p>cell</p></td></tr></table>",
            "<script>let x='<p>hidden</p>'</script>",
            "<p><sup id=\"fnref:1\">1</sup></p>",
            "<p>PCPROSEBLOCK0END</p>",
            "<p><i>open</p>",
            "<p>1. List</p>",
            "<p><em>a<b>b</b></em></p>",
        ] {
            assert_eq!(render(value), None, "{value}");
        }
    }
    #[test]
    fn bounded_or_malformed_input_does_not_poison_the_next_document() {
        for html in [
            "x".repeat(LIMIT + 1),
            "<div>".repeat(129),
            "<p>Good</p><div><a></div>".to_owned(),
        ] {
            assert!(render(&html).is_none());
            assert_eq!(plan("<p>Next</p>")[1][0], "Next");
        }
    }

    #[test]
    fn inline_links_and_fallback() {
        let result = plan(
            r#"<p><a href="https://x/y(a)">Link</a> and a_b</p><p><img src="x"></p><p>Last</p>"#,
        );
        assert_eq!(result[1][0], "[Link](https://x/y\\(a\\)) and a\\_b");
        assert_eq!(result[1][1], "Last");
        assert_eq!(
            result[0],
            r#"<p>PCPROSEBLOCK0END</p><p><img src="x"></p><p>PCPROSEBLOCK1END</p>"#
        );
    }
}
