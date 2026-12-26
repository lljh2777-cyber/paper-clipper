# Paper save regression tests

Run from the full repository with development dependencies installed.

```sh
npm run test:paper-parity
```

This builds the CLI and the Chrome development extension, checks the
comparator, then saves a synthetic PLOS article in three image modes.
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
- For `hd-original`, withhold one PNG and one TIFF in a separate in-memory
  copy. The repair must recover both byte-for-byte and make no further
  requests on a second pass.

The synthetic article has a reviewed body hash to detect a shared regression
even when every route changes together. Inspect the generated Markdown and
the intended change before revising that hash. These checks cover the tested
layouts and save settings. They do not establish full coverage of all publishers.
