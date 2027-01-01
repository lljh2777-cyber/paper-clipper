# Paper save regression tests

Run from the full repository with development dependencies installed.

```sh
npm run test:paper-parity
```

This builds the CLI and the Chrome development extension, checks the
comparator, then saves a synthetic PLOS article in three image modes and
ten other layouts with the default image policy.
The GitHub Actions Paper Core workflow runs the same checks after its builds.
The only HTTP server used for capture is the one-use Skill receiver on
loopback. Synthetic cases use local resources and need no account or real
article.

| Image mode | Expected result |
| --- | --- |
| Default (`hd-original`) | Two preferred PNGs, two companion TIFFs and a repair check |
| `hd` | One preferred PNG and one declared medium PNG after an HTTP 403 |
| `standard` | Only the two embedded PNGs |

Each case submits a snapshot to `saveFromBrowser`, runs `clipPaper` separately
on the captured HTML, and executes the packaged Chrome content script,
editor and save page. The popup writes a folder and the side panel writes a ZIP.
All paths use `scripts/in-app-paper.json`. The extension runs in jsdom with
simulated Chrome APIs, a fresh directory picker and recorded image responses.
The existing Chromium tests cover native browser integration separately.

The other fixtures cover Springer Nature, Frontiers, F1000Research,
Copernicus, JMIR, The R Journal, Oxford Academic, PMC, Cell and Wiley.
They use synthetic paragraphs and locally packaged PNGs. Each declares
the expected title, authors, publication date, journal, text fragments,
requested image URLs, filenames and bytes independently of the converter.

## Compare the Rust commands

Build the [native CLI and replay example](../rust/README.md#offline-transport-tests-and-measurements),
the [Wasm module and worker](../rust/README.md#html-and-markdown-conversion)
and the development extension (`npm run build:chrome:dev`). With these builds
in place, choose one offline test from the repository root.

| Command | Input |
| --- | --- |
| `npm run test:rust-parity` | 13 synthetic cases, also run on Windows and Linux in CI |
| `npm run test:rust-corpus` | Local snapshots under `output/publisher-corpus` |

For an independent directory test, run `node --test rust/bench/batch.test.mjs`.
It imports synthetic PLOS and Springer captures with all three converters.
It checks a malformed sidecar, an existing note, a repeated paper, and
agreement between batch reports, individual checks and Markdown bytes.
This test runs on Windows and Linux in CI without private paper snapshots.

Each npm command in the table creates a TypeScript, Skill and Chrome reference run first,
then requires both the TypeScript reuse worker and the Rust/Wasm worker for
`save` and `browser`. The second run checks intermediate Markdown bytes,
quality reports, normalized saved notes, exact image requests and hashes,
inventories and repairs on copies. Each report identifies the converter
used for each route. The [three-way benchmark](../rust/README.md#offline-transport-tests-and-measurements)
uses the same retained corpus for timing and memory comparisons.
For [cold starts, warm sessions and directory imports](../rust/README.md#cold-warm-and-batch-imports),
run `rust/bench/startup.py` with the completed reference directory. Use
`--images` to include the separate image replay measurement.
For [long imports](../rust/README.md#long-directory-imports), use
`rust/bench/stress.py` to repeat the captures in one directory and check
every saved paper against the same reference.
Both output directories are printed. A failed comparison exits nonzero.
The browser input and image server use loopback. No paper leaves the machine.

## Replay a local collection

Keep real snapshots under the ignored `output/` directory. With current builds run

```sh
node scripts/test-paper-parity.mjs --corpus output/publisher-corpus
```

For a clean build use `npm run test:paper-parity -- --corpus output/publisher-corpus`.
The collection is private to the local checkout. CI uses only synthetic data.
One failed paper sets a nonzero exit status while the remaining cases continue.

The local collection was checked against these open-access articles.
Cell and Science Advances use the PMC versions. The last column counts
display images, including a graphical abstract and a table rendered as an image.

| Publication | Article | Images |
| --- | --- | ---: |
| PLOS ONE | [10.1371/journal.pone.0304215](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0304215) | 7 + 7 TIFFs |
| Journal of Hematology & Oncology | [10.1186/s13045-021-01131-0](https://link.springer.com/article/10.1186/s13045-021-01131-0) | 7 |
| Frontiers in Genetics | [10.3389/fgene.2022.1068075](https://www.frontiersin.org/journals/genetics/articles/10.3389/fgene.2022.1068075/full) | 8 |
| Cell | [10.1016/j.cell.2022.05.013](https://pmc.ncbi.nlm.nih.gov/articles/PMC9380471/) | 8 |
| Science Advances | [10.1126/sciadv.aed3414](https://pmc.ncbi.nlm.nih.gov/articles/PMC13557097/) | 5 |
| Plant Physiology | [10.1093/plphys/kiag317](https://academic.oup.com/plphys/article/202/1/kiag317/8694752) | 6 |
| Earth System Science Data | [10.5194/essd-15-1093-2023](https://essd.copernicus.org/articles/15/1093/2023/essd-15-1093-2023.html) | 11 |
| F1000Research | [10.12688/f1000research.27140.2](https://f1000research.com/articles/9-1373/v2) | 4 |

To add a paper, put its UTF-8 snapshot in `<id>/paper.html` and the
verified original bytes in `<id>/<name>` next to it. In the collection
root, `manifest.json` looks like this (replace the example hashes).

```json
{
  "schemaVersion": 1,
  "cases": [{
    "id": "example",
    "publisher": "Example Press",
    "source": "https://example.org/paper",
    "doi": "10.1234/paper",
    "title": "Survey design",
    "published": "2024-05-02",
    "htmlSha256": "sha256 of paper.html",
    "bodySha256": "reviewed article.bodySha256 from report.json",
    "images": [{
      "url": "https://example.org/fig1.png",
      "name": "Fig-1.png",
      "type": "image/png",
      "sha256": "sha256 of Fig-1.png"
    }]
  }]
}
```

Use unique IDs and DOIs. Include one entry for every expected response,
including TIFFs. Review the first output against the source before pinning
the optional `bodySha256`. Subsequent runs check this hash even if all save
routes change together. Use only trusted captures, remove private query
parameters consistently from the snapshot and manifest, and never commit
session data. Reuse saved files. Stop acquisition on a challenge or rate limit.
The runner has no online fallback.

## Replay an actual PLOS paper

Use a complete Paper Clipper Skill run containing `capture/paper.html`,
its sidecar, `paper.md`, `paper.md.report.json` and the corresponding asset
directory. Prefer a run with all high-resolution images and originals.
Keep the source folder intact.

```sh
npm run test:paper-parity -- --replay "output/in-app-browser/run-EXAMPLE"
```

To include an independently downloaded CLI result, use the same HTML, URL,
template and image mode. Pass the directory containing that CLI's
`paper.md` and report. With the builds already current, the short form is

```sh
node scripts/test-paper-parity.mjs --replay "output/in-app-browser/run-EXAMPLE" --compare-cli "output/cli-example"
```

Replay reads the original files and serves their verified bytes to each
downloader in memory. It never fetches a missing image. Unexpected image URLs,
duplicates and unrecorded fallbacks fail the run. This checks reproducibility
independently of publisher availability. The benchmark paper
`10.1371/journal.pone.0304215` also has explicit expectations for its seven
figures, nine caption segments, two area exponents, 57 citations and 52
references.

## Read the results

The command prints a fresh `output/paper-parity/run-*` directory. Its
`report.json` contains the verdict, metadata, normalized article hash, ordered
image links, dimensions, file hashes, source checks and relative output paths.
A failed check sets a nonzero exit status. Inspect the indicated mode and
the saved files in that run. Keep real captures and generated reports local.

- Compare parsed YAML apart from the creation date. Check the canonical
  source URL, DOI, publication date and the extension archive metadata.
- Compare CommonMark trees without source positions. Only tracked image
  destinations lose their per-run directory names. Inline code, ordinary
  links, reference targets, emphasis and caption order still matter.
- Check each file against its save inventory and compare names, SHA-256,
  byte counts, dimensions, resolution choices and ZIP entries. Ignore the
  per-save archive ID and timestamp in `translation.json`.
- For `hd-original`, withhold a display image and a TIFF if present in a
  separate in-memory copy. Repair must recover eligible files byte-for-byte
  and make no further requests on a second pass. Missing files without an
  approved recovery URL must remain listed as unavailable without any request.

The synthetic article has a reviewed body hash to detect a shared regression
even when every route changes together. Inspect the generated Markdown and
the intended change before revising that hash. These checks cover the tested
layouts and save settings. They do not establish full coverage of all publishers.
