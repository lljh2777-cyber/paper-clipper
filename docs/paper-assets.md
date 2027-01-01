# Local image attachments

## Verify an archive or restore missing images

Each accepted conversion records a snapshot in `paper.md.report.json` under
`integrity`. Open `integrityPath` for the offline HTML panel. CLI folder
archives also carry `integrity.html` next to `paper.md`. The current
files can be checked without a browser or another conversion.

```powershell
npm run paper:check -- "papers/example/paper.md"
npm run paper:check -- "papers/example" --repair-images
node scripts/check-paper.mjs "papers/example" --json
```

Supply a converted Markdown file, a Vault note or its directory, or an
unpacked CLI/Chrome paper directory. Keep the adjacent report and image
folder. Chrome stores public recovery addresses separately in
`image-report.json`. Extract ZIPs before checking. Archives predating the
inventory need a new save for this feature.

The default check is offline. It compares the Markdown hash, actual image
links, file sizes and SHA-256 digests. The panel shows captured content
checks only while the note matches. It compares recognized headings, ordered
prose paragraphs, supported citations and bibliography entries, figures,
captions, HTML and Markdown table cells and spans, MathJax and native MathML
equations, superscripts, subscripts and DOI metadata. The first six reported
positions count from one within the relevant source check. An absent or
unchecked metric gives no evidence about preservation.

These comparisons use the captured HTML. Very short paragraphs, unsupported
layouts and unloaded content can fall outside their scope. Author-year labels
can survive without a resolvable citation link. A changed note, a 320 px
preview returned by an HD request, a fallback size or a missing file can
need review even when other checks pass. An advisory difference preserves the
saved note and leaves the existing extraction and validation rules in force.
Coverage is limited to recognizable structures. The image storage total
counts verified files once. The width range covers measurable display images.

`--repair-images` requests only missing, referenced files and matching TIFF
companions from supported public publisher routes. It uses the selected
resolution, preserves existing files and rechecks the result. A TIFF missing
at save time has no original digest, so its format is checked instead. An
unavailable or signed-only source, an altered file, and a remote link left
by an incomplete conversion require review. The original reports remain
snapshots. Existing translations and notes are never rewritten.

Exit codes are 0 for no detected issues, 2 for review and 1 for a command or
inventory error. JSON consumers should inspect `status` for `unchecked` and
compare `missing`, `repairable`, `restored` and `conflicts`.

Add `--download-assets` to the unified command to save paper images beside the
Markdown and replace their embedded URLs with portable relative paths. Without
this flag, existing behavior is unchanged: HTML imports make no network requests
and image URLs remain remote.

Run from the repository root:

```powershell
npm run clip -- "https://journals.plos.org/ploscompbiol/article?id=10.1371/journal.pcbi.1012386" --download-assets
npm run clip -- "E:\Paper_Clipper\exported-paper.html" --download-assets
npm run clip -- "E:\Paper_Clipper" --download-assets -o "E:\Paper_Clipper\converted"
```

Both lower-level commands, `clip:paper` and `clip:import`, accept the same flag.
With local HTML the page is still never fetched again and no browser is opened,
but **image downloads do use the network**. No browser cookies, authorization
headers or login profiles are read or transferred. Images requiring authentication
may therefore fail even when the captured article contains full text.

## Image quality

Choose **Images** in the Chrome editor for folder and ZIP exports. The
extension remembers the selection. CLI and Skill calls use an independent
per-save setting. For example, this saves the larger images without TIFFs.

```sh
node scripts/clip.mjs "<URL or exported HTML>" --download-assets --image-quality hd
```

| Mode | Display image | Extra files |
| --- | --- | --- |
| `standard` | Image already embedded by the Markdown converter | None |
| `hd` | Prefer a verified larger source with fallback to the embedded image | None |
| `hd-original` (default) | Same display choice as HD | Matching original TIFFs when declared |

The in-app receiver downloads by default. Other CLI commands require
`--download-assets` with `--image-quality`. A standard image may already
be full size. The downloader never resizes or synthesizes pixels.

| Source | How an HD candidate is selected |
| --- | --- |
| PLOS | Match the article and figure DOI to the PNG, preview and TIFF links in the [figure block](#plos-figures). |
| Nature and Springer | Use the Springer Nature CDN full-size variant for recognized `lwNNN` and `mNNN` paths. |
| Frontiers | Validate the article ID and extract the original figure URL from the responsive IPX path. |
| ScienceDirect (Elsevier) | Match the article PII and figure name to a declared Elsevier CDN asset. |
| Science and Wiley Online Library | Match figure assets on the article host using enlargement links, image attributes or larger responsive candidates. |
| PubMed Central | Check the article's figure files and NCBI blob links for matching variants. |
| Cell, bioRxiv and medRxiv | Use validated viewer or large-figure links supplied by the page. |

The converter keeps the embedded URL when it cannot establish a match.
Publishers vary by journal and article. A selected mode records the request,
and the per-image report records what was saved. A separate TIFF requires
an explicit matching source and a valid TIFF response. Identical pixel
dimensions in the TIFF and display copy are possible.

## Output and preservation

For `paper.md`, attachments go into a new sibling directory such as
`paper.assets-Ab12Cd/Fig-1.png`. Long paper basenames are shortened for the
directory prefix. Keep the Markdown and its attachment directory together when
moving them, including when copying into an Obsidian Vault.

The CLI, Skill and extension use the PLOS figure DOI or an explicit number in
the image alt text to name files such as `Fig-3.png`, `Table-S2.png` or
`Extended-Fig-1.jpg`. Different URLs with the same label get a numeric suffix
such as `Fig-3-2.png`. Unnumbered or conflicting labels use the position of
the unique image URL in the paper, such as `image-1.webp`. Existing archives
keep their original paths, including names such as `image-001.webp`.

The downloader runs only after the paper body passes existing content checks.
Repeated image URLs share one attachment. Links to saved images and their
matching TIFFs point to local files. A figure reference such as `[1b](#Fig1)`
also points to the local image when the page associates that target with one
image in the Markdown. Missing or ambiguous targets and unrelated links keep
their original URLs. Resolving a link never starts another download.

HD downloads use the publisher rules above. A failed preferred request falls
back to the embedded URL, with the selection recorded in `assets.items[].selection`
(`preferred`, `original-fallback`, or `original`). Signed URLs stay intact.
Unfamiliar Nature query parameters are preserved. Image formulas remain images.
A Markdown parser uses source positions to edit the image and link uses while
preserving prose, code, dollar-delimited formulas, citations and frontmatter.
Reference-style uses are made inline while shared link definitions are retained.
The CLI supports HTML `img src`. A localized `img` loses its
own `srcset` so the reader uses the saved source.

Supported downloadable types are PNG, JPEG, GIF, WebP and AVIF, with both MIME
and file-signature checks. SVG, data/blob URLs, local-file URLs and other formats
are retained with an unresolved-image report. PLOS TIFF originals are stored
separately from display images. This is not an HTML page archiver:
CSS backgrounds, unused responsive alternatives, video, PDFs, supplementary files
and external links are not downloaded. `assets.status: complete` refers to the
detected Markdown images and HTML `img src` values, not every possible page resource.

Existing Markdown is still skipped by default, including when adding the flag.
To intentionally regenerate a previously saved paper with local images:

```powershell
npm run clip -- "E:\Paper_Clipper\exported-paper.html" --download-assets --overwrite
```

Every conversion uses a fresh attachment directory, including overwrites. Old
attachments, original exports and earlier reports are never deleted or overwritten.
If publishing Markdown fails, downloaded files remain as diagnostic artifacts.
Users manage old run and attachment directories separately from the cache.

## Download limits and recovery

The CLI and Skill use the TypeScript downloader by default. In a source checkout
you can build `paper-archive` with `cargo build --locked --release --manifest-path rust/Cargo.toml`
and set `PAPER_CLIPPER_IMAGE_ENGINE=rust` in the calling process to use the Rust
worker for image saves and repairs. Set it to `typescript` to switch back.
Both use the same cache format and publication rules. Chrome keeps its own
browser downloader and cache. The standalone core export works without Rust.

Chrome, the CLI and the Skill use the same image policy. Within a save or
repair, requests to a single origin run one at a time with at least 500 ms
between starts. The extension can work on three distinct origins at once.
Keep separate conversions sequential. These limits do not coordinate
independent processes or different browser profiles.

- Network errors, timeouts, HTTP 408, 429 and 5xx get at most two retries.
  A 429 or a 503 with `Retry-After` applies a cooldown to the whole origin.
  The delay may be seconds or an HTTP date. Waits over ten seconds and
  exhausted rate-limit retries pause new requests to that host. When
  storage is available a hashed deadline can survive a restart.
- An authentication response or HTML access challenge pauses that origin.
  Confirm access before retrying. Ordinary 403/404 errors may use another
  declared size. Invalid files and oversized responses are never cached.
- During automatic retries, a response with a known length, byte range
  support, a strong ETag and no content encoding can resume from its last
  received byte. The downloader sends `Range` and `If-Range` and verifies
  the returned ETag, MIME type, offset and total length. A complete 200
  response replaces the prefix. A mismatched partial response is discarded.
- Across saves, a checkpoint is one complete image or TIFF. Partial bytes
  stay in memory only during the current transfer and expire with it.
  Retry in the open Chrome save page or start a new save.
  To reuse a Skill capture, pass the retained `capture/paper.html` with
  its sidecar, the verified DOI and a fresh output directory.

```sh
node scripts/save-paper.mjs "10.1234/example" --html "run/capture/paper.html" --download-assets --output-dir "output/resumed"
```

The CLI and Skill share `output/image-cache-v1/`. Set
`PAPER_CLIPPER_IMAGE_CACHE` to a dedicated local directory to isolate runs
or to `off` to bypass persistent storage. Chrome uses extension-local IndexedDB.
Each store uses at most 512 slots and a 256 MiB image budget. Checkpoints
expire after at most 24 hours and can be replaced sooner. Expiration stops
reuse without immediately removing bytes from disk. No credentials, raw URLs
or signed query strings go into these stores. Only HTTPS requests with clean
URLs or validated PLOS parameters qualify. Private, no-store and no-cache
responses are excluded. Storage failures leave regular downloads available.

Lookup uses the article URL, exact requested rendition and image kind.
Before reuse the clipper checks the byte count, SHA-256, MIME type, file
signature and remaining paper budget. Repair also checks the archive digest
when known. A local hit does not verify whether a publisher has replaced
an image at the same URL since the previous download.

See `assets.transfer` in CLI/Skill reports and `images.transfer` in Chrome
checks for request, retry, cache hit and pause counts. `assets.retryAt` is
a Unix timestamp in milliseconds. The Skill also returns an ISO date in
`retryAfter` for image-host rate limits. A saved paper may still have a
missing optional TIFF. Keep the original reports and inspect the inventory.

## Failure reporting

An image failure does **not** discard otherwise accepted Markdown. Its original
image syntax/URL stays intact; successful images use local relative paths.
The terminal prints downloaded/unresolved totals. Each paper, batch and unified
item includes `assets` when the flag was used:

- `quality` records the selected image mode.
- `status`: `complete` or `partial`.
- `occurrences`: embedded image uses, including repeats.
- `downloaded` / `failed`: unique source totals; `bytes`: saved image bytes.
- `directory`: attachment directory, absent if nothing was saved.
- `items`: original source, occurrences and status; saved path/type/size/final URL
  for successes, or error text for failures.

The unified next step is `review-assets` when an accepted paper has unresolved
images when `--vault` is absent. Without `--vault`, exit codes describe **paper
conversion**: a saved paper with partial images exits `0`. With `--vault`, those
images block archiving, produce `repair-assets-before-archive`, and exit `1`.
Automation using conversion alone must also require
`assets.status === "complete"`, then validate rendering for its target reader.
The stricter `accept:assets` command below exits nonzero for any unresolved image
or failed decode. Source/final URLs in reports may include transient signed query
parameters; keep the reports private along with other captures.

Limits per paper: 200 unique URLs, 20 MiB per image, 100 MiB saved image bytes,
five redirects per request, and 15 seconds per candidate request (lowered by a smaller
`--timeout`). Downloads are sequential. Only public HTTP(S) destinations without
embedded credentials are allowed. Private/reserved IP literals, DNS results and
redirect destinations are rejected; validated DNS results are supplied directly
to the connection. Publisher-provided filenames are never used for local paths.
These checks do not authenticate a publisher or prove that a decoded image is
scientifically correct.

The extension's ZIP and directory downloads share these publisher rules.
Those bundles record the selected mode in `checks.json` under `images.quality`
and image selections in `image-report.json` when applicable.
In the full repository, `docs/manual-image-archive.md` covers the extension's
handling of local figure links and download warnings.
Source selection is not proof that every publisher exposes a higher-resolution
image or that every preferred request succeeds. Existing notes and attachments
are not upgraded in place.

## PLOS figures

The Codex Skill and the local CLI with `--download-assets` use the links in
each PLOS figure block. The display order is large PNG, linked medium preview,
then inline image. The page, journal endpoint and figure DOI must match.
The extraction copy omits duplicate carousel thumbnails, the matching
medium-preview wrapper and the PNG/TIFF download menu. The original HTML
still supplies the download URLs. A numbered caption links its figure label
to the matching DOI. A separate legend keeps its panel text and formatting.
Unique slides, equation bitmaps and unrelated links stay in the document.

When PLOS offers a TIFF original, `hd-original` also saves its unmodified
bytes next to the PNG under the same stem, such as `Fig-1.tif`. Each pair
is saved once and follows the paper through both archive layouts. Display
images get priority within the shared file count and byte limits. A missing
TIFF leaves the display image usable.

- `assets.items[].displaySize` records `large`, `medium` or `inline`. PNG
  records include pixel width and height. A medium retry uses `medium-fallback`.
- `assets.originals` counts downloaded and failed TIFFs and their bytes.
  `assets.items[].original` records the file or error. `assets.bytes` includes
  both formats. The main download counts and status describe embedded images.
- The Skill enables this by default. `--no-assets` skips both formats.

## Verification

```powershell
npm run test:assets
npm run test:clip
npm run accept:papers
npm run accept:assets
```

`test:assets` uses authored/local fixtures. The unified tests cover flag forwarding,
partial-image advice, imports with and without network opt-in, skip behavior and
the rule that rejected content never reaches image downloading.

`accept:papers` remains an offline conversion replay. The separate `accept:assets`
uses the same five retained full-content samples, explicitly downloads live image
URLs, checks text/reference preservation, and loads a local image gallery in
Chromium **with networking disabled**. It checks every image's decode and natural
dimensions, records screenshots, closes the browser, and creates a fresh run in
`output/browser-fetch/asset-acceptance/`. Local captures and Chromium are required;
missing inputs fail instead of being silently skipped. It is not an Obsidian UI
test or a validation of scientific notation/whole-page layout.

Verified on 2026-10-08:

| Sample | Unique saved images | Offline decoded uses | Notes |
| --- | ---: | ---: | --- |
| Hi-C | 7 | 7/7 | Existing reference comparison retained. |
| DeepMet | 5 | 5/5 | Existing reviewed math corrections retained. |
| Novae extension export | 6 | 6/6 | Original legacy body reference matched before image localization; subsequent full-legend verification is documented below. |
| PLOS binomial model | 18 | 24/24 | Includes all 11 equation images; repeated figures share files. |
| Frontiers LFSC | 9 | 9/9 | Includes the source's extra Crossmark graphic. |

All five passed: **45 attachments, 51 decoded image uses, zero unresolved images**.
The PLOS gallery screenshot was also visually checked. Original image resolution
is preserved, so small publisher equation bitmaps can look blurred when enlarged.
These results validate the retained samples and this download run, not universal
publisher support or future remote availability.

The earlier Nature manual references also omitted long figure legends. The
subsequent [source-backed caption checks](paper-acceptance.md#nature-full-figure-legends)
verify six restored Novae legends and five DeepMet legends independently of those
legacy references. Image localization continues to compare all non-image content
exactly; it does not remove or relax caption checks.
