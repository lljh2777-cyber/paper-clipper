# Manual Markdown And Image ZIP

Open **Check before saving** in the popup for a preview against the captured
page. After saving, open the paper in the library and expand **Integrity check**
to validate current local image files. The directory scan reads metadata only.
Expanding a single check reads its Markdown, reports and listed images locally.
**Restore missing images** asks for write access to that paper and downloads
only eligible missing files. An existing file with different contents is
reported and preserved. Extract a ZIP first and select its parent directory
in the library. See [verification and recovery](paper-assets.md#verify-an-archive-or-restore-missing-images).

To save the same local images directly into a translation-ready directory,
configure [Default Paper Directory](default-paper-directory.md). The ZIP uses the same destination switch as the unpacked folder.

Explicitly selected [supplementary files](paper-attachments.md) can now accompany
either output in `supplements/`, with a separate receipt. They are unchecked by
default.

Reload the updated extension, open a paper, and open Paper Clipper. Review or
edit the note, then use the arrow next to the main save button and choose
**Paper archive (.zip, with images)**. The editor hands its current snapshot to a
background save tab. You can close the popup/sidebar after handoff; keep the
browser and save tab open until it finishes. No local service, pairing key or
Vault permission is needed.

Turn **Use default folder** on to use the configured paper folder, or off to
choose a folder for this save. Paper Clipper writes the ZIP after preparing its
contents. If a filename is taken, it adds a numbered suffix. A successful save
is recorded after the file closes. The save tab displays any permission request,
failure or content review warning. Image download failures can be retried there.
Automatic retries can resume interrupted images when the server supports
byte ranges and supplies a strong ETag. Retry uses completed files from
the open save page. After closing it, save
the article again to reuse [verified cached images](paper-assets.md#download-limits-and-recovery).
Follow any rate-limit or access prompt before trying again.

ZIP and default-directory saves share the `year_short-title__DOI` folder layout
(spaces and unsafe filename characters become underscores). The ZIP filename
matches this folder. Missing years use `unknown`; missing DOIs use a UUID, never
an inferred DOI. Each folder contains `paper.md`, `images/` (even without images),
`checks.json` and `translation.json`; image source selections may also produce
`image-report.json`. Translation metadata hashes the final localized `paper.md`,
starts at `not-started`, and names the future `paper.zh-CN.md` without creating it.

Extraction is manual. ZIP export cannot inspect or deduplicate your destination
folders. Repeated ZIP filenames receive a numbered suffix, but their internal
folder names can match. Do not merge or overwrite an existing translated folder;
extract into a separate location or use the default-directory duplicate controls.

This command archives the **current editor contents**, not a newly fetched
article. It preserves frontmatter, prose and captions, downloads inline and
reference-style Markdown images, and rewrites their displayed references to
relative local paths. Repeated URLs are downloaded once. Unused reference
definitions and frontmatter values remain unchanged. Figure citations with an
explicit single-image association in the captured page now link to that archived
image locally (including panel labels such as Fig. 1b). Unknown, ambiguous or
unarchived targets and unrelated hyperlinks stay unchanged; figure order is
never used to guess a destination. This applies to ZIP and default-directory
saves, not the unsaved editor preview or previously exported notes.
Responsive `picture`/`srcset` and lazy image candidates are matched against the
actual Markdown image, rather than only the original `img.src`. Nature Extended
Data IDs and declared figure-page links also resolve to their archived images.
Duplicate IDs and multiple matching image variants stay remote rather than
choosing an uncertain destination.
It does not prove article completeness or replace the Core's DOI, preservation
and Vault checks. Single-file Markdown downloads retain image links.

## Image resolution

Choose **Images** in the footer before saving. **Standard** keeps the image
embedded in the note, **HD** prefers a larger copy and **HD + originals**
(default) also requests matching TIFFs. The extension remembers the choice for
directory and ZIP saves. Markdown with remote links, clipboard copies and
explicitly selected supplementary files are independent of this preference.

ZIP and directory saves use the same selection rules. For PLOS figures in HD modes, the
extension checks the article DOI, figure ID and publisher links before each
download. Markdown displays the large PNG when available. If unavailable, the
extension tries the linked medium preview, then the inline image. Equations
and figures removed from the editor do not trigger additional downloads.

The clipper keeps the body figure and its legend, omits matching carousel
duplicates and download controls, and links the figure number to its DOI.
It still reads download URLs from the source page. In **HD + originals** the available TIFF
is saved beside the PNG as `images/Fig-1.tif` and `images/Fig-1.png`.
The editor can retain a custom link or a caption. Repeated references to the
same image share one pair. Other numbered figures and tables follow the
[shared file naming rules](paper-assets.md#output-and-preservation).
When an original cannot be saved, the display image stays usable
and the save page shows a warning. `checks.json` records the separate original
counts in `images.originals`. `image-report.json` records the selected display
size, PNG dimensions when available, the TIFF file or its failure reason.

The [publisher rules](paper-assets.md#image-quality) also cover Nature, Springer,
Frontiers, ScienceDirect, Science, Wiley, PMC, Cell and supported preprints.
The report records
`preferred`, `medium-fallback`, `original-fallback` or `original` for display
images. No image resampling or AI upscaling occurs.
Signed URLs are kept intact; unfamiliar Nature query parameters are not rewritten.
No cookies or browser permissions are added. Existing paper/translation folders
are not upgraded in place; reload the extension and re-export into a new folder.

Nature Extended Data figure links are also embedded as images when the article
declares their image URL in `data-supp-info-image`. This includes the known
Springer Nature `/esm/` image route and uses the same full-size/fallback rules.
The exporter does not crawl figure-viewer pages or invent missing image URLs.

Novae Figure 1 was checked locally: the thumbnail is 685 x 395 pixels, versus
2169 x 1251 for the full-size PNG. Cell large-image URLs were verified against
the supplied HTML, but unauthenticated requests returned 403 in the local test
environment; actual availability there still depends on the publisher/browser.

## Captions and references

Nature captions keep comma/semicolon separators outside adjacent italic labels
when needed for valid Markdown (for example, `7, *GENE*`). Scientific text,
numbers and italic labels are retained; source-caption checks remain unchanged.

On supported Cell pages, full figure captions already present inside a collapsed
caption panel are retained without clicking **Show full caption**. Only the
identified caption content is preserved, not unrelated hidden panels. Cell
bibliography entries are emitted as complete rich-text footnote definitions,
including authors, title, journal and available links; inline citation previews
are still removed from the body. These rules are shared by manual clipping,
HTML imports and the API/CLI conversion paths.

Author–year controls retain their original author/year labels alongside the
numeric footnote links. Preview removal requires a control bound to its own
reference panel; unrelated popovers remain untouched. Caption checks resolve
those links against complete bibliography definitions and allow repeated
paragraphs only at their source occurrence count.

Content absent from the captured HTML cannot be recovered by these rules. Reload
the extension and refresh the paper before exporting again. Existing notes and
translations are not repaired or overwritten automatically.

## Export checks

ZIP and default-directory saves now include the same `checks.json`, bound by
SHA-256 to the final `paper.md` after localizing images. Checks run locally with
no additional network requests. The source is the capture that populated the
editor, not a fresh extraction at save time. Image hints and DOI metadata also
come from that capture. The top-level save-page handoff carries only the compact
report and an input hash, not an additional copy of publisher HTML.

The report distinguishes three stages: `extraction` (before selections/highlights
and templates), `template` (the initial editor content), and `output` (the content
being saved). Changed templates, selections, highlights, AI processing or editor
changes are recorded without guessing whether an omission was intentional.
Text is never repaired or restored automatically.
The captured snapshot retains recoverable MathJax TeX/display information before
generic script/style cleanup, so spacing encoded in CHTML styles is not lost from
the later check baseline. The original page and formula comparison rules are unchanged.

Implemented scopes are Cell/Nature main caption paragraphs, order and links;
Cell full bibliography text/links, author–year labels and per-reference inline
citation counts (including visible footnote links in retained HTML tables);
Nature explicitly declared Extended Data image URLs under their headings; and
the existing MathJax formula-preservation check. Numeric footnotes use the
converter's paragraph/indented-continuation format. This does not verify citation
semantics, every alternative Markdown dialect, extended captions, all ordinary
paragraphs, complete table contents, non-MathJax equations, or content absent from
the capture. HTML table citations cannot replace citations missing from prose;
hidden, styled and code-contained table markers do not count as visible evidence.

- `completeness` remains `not-assessed`: these checks cannot prove full-text access.
- `preservation` is `passed-within-scope`, `attention-required`, or `not-assessed`.
  A failure at any stage remains visible even if later editing restores it.
- `coverage` is `partial-source` when supported checks ran, otherwise `not-assessed`.
  Individual unavailable/unsupported checks say `not-covered`, never "complete".
- Image download checks are separate and record original-resolution fallbacks.
  Response type/signature checks are not image decoding or visual-quality checks.

Content differences produce a visible review warning while retaining the edited
note and report. A completed ZIP/directory save with differences or preferred-image
fallbacks activates and keeps its save page open as **Saved, but review is needed**.
It lists affected checks and stages, and states that selections/templates/edits
may explain the differences. Image fallback is reported separately and is not a
clarity assessment. No retry button is offered after confirmed completion. Close
the page after review; the terminal warning remains in the editor's last result
for this browser session. Ordinary success still closes silently. Unknown
publishers are not rejected or interrupted solely for missing coverage.
Failure to download a required display image prevents publishing a ZIP or
creating a paper directory. Unavailable companion TIFFs produce a warning.
Single-file Markdown downloads omit this report.

Synthetic tests cover missing captions, reference text/links/counts, formulas and
extended images, edited/custom-template outputs, absent coverage, stale report
binding, ZIP/file consistency and save-page handoff. A read-only local replay on
2026-10-15 matched Cell's 5 captions, 112 references and 29 formulas, plus DeepMet's
5 main captions and 10 extended images. Private captures are not CI fixtures and
were not modified; these counts do not establish universal publisher coverage.
A separate read-only Cell replay on 2026-10-27 matched 15 captions, 74 references
and 9 formulas. Public synthetic author–year fixtures cover prose, captions and
merged-cell tables, including negative checks for changed labels, missing links,
hidden table citations and extra repeated caption text.

## Limits

See [MathJax capture and formula preservation](mathjax-preservation.md) for lazy
formulas, rich captions and numbered-equation handling.

- PNG, JPEG, GIF, WebP and AVIF with matching response type and file signature.
- Maximum 200 image files, 20 MiB per response, 100 MiB saved image data
  including original TIFFs, 5 MiB Markdown characters, and 30 seconds per
  request attempt. Display images have priority within the shared limits.
- HTTP(S) public hostname URLs only. No embedded URL credentials, literal IP
  addresses, local hostnames, data/blob/file URLs, SVG, HTML media or Obsidian
  wiki embeds. Such media produces an explicit error instead of a partial ZIP.
- Downloads omit cookies and referrer. For PLOS figures from the current paper,
  the browser allows redirects only between the journal and its designated image
  storage host. The storage path must match the article and figure IDs. All other
  image requests reject redirects. Authentication-dependent, expired or blocked image
  requests may fail even when the webpage can display the image. Browser
  network protections apply; this route does not perform Core's DNS pinning.
- A missing required display image aborts the ZIP. The editor and existing Vault
  remain unchanged; the error does not print signed URLs or credentials.
- No private publisher captures are included in tests. Synthetic Chromium
  coverage does not establish compatibility with every publisher or browser.

## PMC article headers and figure titles

On `pmc.ncbi.nlm.nih.gov`, the duplicate top-of-article byline is removed from
the extraction copy only when every displayed name is already present in
`citation_author` metadata. Metadata, author notes, affiliations, copyright
information, scientific prose and bibliography are not removed by this rule.
If the metadata does not cover the byline, the original byline remains.

PMC figure headings (`figure.fig > .obj_head`) are preserved before their image,
and panel paragraphs retain their rich text and links after the image. This
applies to manual clipping, ZIP/directory exports and the shared CLI/API
converter. It does not rewrite existing archives or translations. Regression
fixtures are synthetic; an actual publisher page still needs source-specific
acceptance when its structure differs.
