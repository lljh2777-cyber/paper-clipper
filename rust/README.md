# Paper Clipper and Paper Archive

This package builds two optional commands. `paper-clipper` runs a single
paper workflow. `paper-archive` keeps its offline archive commands and the
`images` worker. All three capture paths still work without Rust.

## Build and verify

From this directory, use stable Rust and Cargo. On Windows use the MSVC
toolchain, Visual C++ build tools and a Windows SDK. Keep existing
`CARGO_HOME` and `RUSTUP_HOME` settings. A terminal opened before installation
may need to be restarted to pick up the Cargo bin directory.

```sh
cargo fmt -p paper-archive --check
cargo clippy --locked -p paper-archive --all-targets -- -D warnings
cargo test --locked -p paper-archive
cargo build --locked --release -p paper-archive --bins
```

Both executables live in `target/release` with a `.exe` suffix on Windows.
Cargo uses the committed application lockfile. After downloading the locked
dependencies once, add `--offline` to Cargo builds and tests. Tests create
fresh fixtures under the repository's ignored `output/rust-tests/` folder.

## Paper Clipper commands

From the repository root with Node dependencies installed, build the shared
converter and choose the command for the task. Use a fresh output directory
for each save. The HTML example expects a Clipper export and its JSON sidecar.

```powershell
node scripts/build-cli.mjs
$clip = '.\rust\target\release\paper-clipper.exe'
& $clip save '10.1234/example' --resolve-only
& $clip save '10.1234/example' --html 'run/capture/paper.html' --download-assets -o 'output/saved'
& $clip browser '10.1234/example' -o 'output/from-browser'
& $clip check 'output/saved/paper.md' --json
& $clip repair 'output/saved/paper.md' --json
```

* A simple DOI lookup with `--resolve-only`, `check` and `repair` run in Rust
  without Node. Checks are offline. Repair can make public network requests
  only for eligible missing files. It checks article and figure URLs, Markdown
  references, file limits and available digests before publishing and rescans
  the archive. It never replaces an existing file.
* Keep the release binaries in this checkout for article capture. The Rust CLI
  runs the workflow and saves its report. A Node child loads `rust/bridge.mjs`
  for title search, HTML acquisition, Markdown conversion, quality gates and
  Vault writes. Set `PAPER_CLIPPER_NODE` to select the Node executable.
  `save` uses remote images unless given `--download-assets`. `browser` waits
  for a [built-in browser snapshot](../docs/in-app-browser.md) and saves images
  by default. Both use the Rust image worker by default. Set
  `PAPER_CLIPPER_IMAGE_ENGINE=typescript` to use the existing downloader for saves.
* The installed Skill prefers these commands when both binaries and the bridge
  exist. The Node entry points remain available, including in a core-only export.
  Choose the route before starting to avoid repeating requests or writes.
* Commands emit one JSON result on stdout and progress on stderr. Exit 0
  indicates success, 1 a failure, 2 a result requiring attention and 3 an
  unresolved choice or existing output. Inspect `status` and `saved` for saves.

## HTML and Markdown conversion

The optional `paper-markdown` crate runs locally as WebAssembly inside a Node
worker. From the repository root, install the target once, then build the
module and the worker alongside the native binaries.

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo build --manifest-path rust/Cargo.toml --locked --release -p paper-markdown --target wasm32-unknown-unknown
node scripts/build-cli.mjs
```

Run the CLI build again when changing the shared TypeScript conversion code.
The worker at `rust/target/paper-worker.cjs` includes the DOM parser and
Defuddle. Only the hybrid path loads
`rust/target/wasm32-unknown-unknown/release/paper_markdown.wasm`.
The browser extension uses its existing converter without loading this module.

| PAPER_CLIPPER_CONVERTER | Behavior |
| --- | --- |
| `auto` | Default for Rust save and browser commands. Try the local worker, then use TypeScript on the same snapshot if conversion fails. |
| `typescript` | Default for the Node commands. Run the existing CLI converter per template. |
| `typescript-reuse` | Require the bundled worker for built-in templates. Reuse the TypeScript extraction and Markdown without loading Wasm. |
| `rust` | Require the worker and a compatible Wasm module for built-in templates. Worker errors fail the conversion. |

The image engine has a separate setting. Custom template files and template
directories retain the original converter. In either worker mode, the parent
uses one read-only source DOM for page inspection and content checks. The
isolated worker parses the prepared snapshot once and shares one Defuddle
extraction and Markdown rendering across the built-in templates. The two
notes have separate front matter. Identical bodies share the same quality
result. A different output body must pass the checks independently before
any images or Vault entries are written.

The CLI and the worker each bundle a single DOM parser. Only an actual browser
capture imports Playwright. The parent reuses its document for page and content
checks, including in the original TypeScript mode. Template rendering in that
mode still starts a separate CLI process per template.

For a directory import, the two worker modes reuse one Node worker for the
duration of the import. Rust also reuses the Wasm instance. Each paper has
a separate reply channel, timeout, DOM and template variables. The worker
caches up to 384 short compiled CSS selectors per DOM adapter. It skips
scope-dependent selectors and matches every query against the current DOM.
For long HTML selector lists, the worker groups rules by a required tag
or attribute on the target element. The CSS engine still evaluates the
complete rule. Each group shares the class string only for one match. Batch
workers use a 12 MiB young generation for short-lived DOM objects and retain
the existing 256 MiB old generation limit. These are V8 heap settings, not a
limit on total resident memory.
A failed worker is discarded. The next paper can start a clean worker.
Single-paper commands still wait for their isolated worker to exit.

The module parses the extracted HTML fragment with html5gum. Once it owns
the render plan it can reuse the input allocation for its response. It renders
supported paragraphs, headings and simple inline markup, then passes the
remaining HTML through the existing renderer. Formulae, tables, figures and
rich citations keep their existing rules. If the renderer cannot restore the
original order of the prose blocks, it converts the unmodified fragment.
Fragments over 4 MiB and unsupported structures also keep the original rules.
This fallback only processes data in memory and never repeats a download.
The conversion attempt in `paper.md.report.json` includes the number of
blocks handled by Rust, their input bytes and the full extracted fragment size.

### Offline diagnosis and recovery

Run `paper-clipper doctor` from the release directory, or use the full binary
path. It reports the CLI version, platform, Node version, engine choices,
both CLI help probes and the result of rendering a small paragraph with a
superscript. The hybrid probe requires protocol and Wasm version 1. The
`typescript-reuse` probe checks the worker without Wasm. The command uses no
article, network connection, Vault or browser. Exit 2 means a selected
component needs attention. If Node or the bridge cannot start, it exits 1.
Rebuild the worker and module together after changes to their interface.

In `auto`, a missing or incompatible build, worker exception, memory error,
timeout or invalid reply selects TypeScript once for that capture. The worker
has a 256 MiB V8 old-generation limit. Total process memory can exceed
this value. The worker must exit before the reference
converter starts. Each conversion phase has its own timeout. This cannot
recover from termination of the host process or exhaustion of system memory.

If an accelerated result fails output checks, the reference converter can
verify the same saved HTML. Access, identity and unresolved equation failures
retain the original handling. All content checks still apply. The fallback
runs before image localization, publication and Vault writes. It never
restarts a save or acquires a new snapshot. Look for
`conversion.converter.fallback` in the CLI result and `attempts[].converter`
in `paper.md.report.json`. A failed TypeScript conversion remains a failure.

From the `rust` directory, verify the module with the stable toolchain.

```sh
cargo fmt -p paper-markdown --check
cargo test --locked -p paper-markdown
cargo clippy --locked -p paper-markdown --all-targets -- -D warnings
cargo clippy --locked -p paper-markdown --target wasm32-unknown-unknown -- -D warnings
node --test bench/markdown.test.mjs
```

## Offline archive commands

Run these examples from the repository root after a release build.

```powershell
$tool = '.\rust\target\release\paper-archive.exe'
& $tool check '.\papers\example'
& $tool check '.\papers\example' '.\papers\another'
& $tool find '.\library' '10.1234/example'
& $tool archive '.\papers\example' '.\library'
& $tool zip '.\papers\example' '.\example.zip'
```

- `check` accepts a Chrome folder, a CLI or Skill Markdown file with its report,
  or a Vault folder with `paper.json`. One input returns one JSON object.
  Multiple inputs return an array in input order. It compares Markdown SHA-256,
  image links, file sizes, file signatures, TIFF directories and image digests.
  PNG and JPEG dimensions follow the existing checker. Saved content metrics
  apply only while the Markdown hash matches. A passing local check cannot
  establish completeness against a publisher's live page.
- `find` normalizes the DOI and reads immediate child `translation.json` files.
- `archive` copies a complete Chrome paper folder into a library and retains
  the source folder name. The library's parent must exist. A repeated DOI returns
  `duplicate` with existing folder names. Without a DOI only directory collision
  protection applies. An empty `.paper-archive.lock` coordinates native writers.
  Keep Chrome saves and native writes to the same destination sequential.
- `zip` creates a new stored ZIP with one top-level paper folder. It checks the
  same inputs as `archive`. Unpack existing ZIP files before checking them.

Writes require a complete Chrome folder with `translation.json`, `checks.json`
and `paper.md`. The tool keeps the images, reports, optional BibTeX,
`paper.zh-CN.md` and inventoried supplements byte-for-byte. It refuses altered
or missing assets, unknown files, linked paths and existing destinations. Review
a source before sharing it, since the archive retains its original metadata.
Completion metadata is written last. A disk failure may leave a partial output.
Inspect it and select a fresh destination before retrying.

Exit 0 indicates a completed operation, including a duplicate or a lookup with
no matches. Exit 2 indicates an integrity check requiring attention. Exit 1
indicates a command, input or I/O error. Use `paper-clipper check` for recovery
URLs and download eligibility. For intentional repairs use `paper-clipper repair`
or the [Node image checker](../docs/paper-assets.md) with `--repair-images`.

## Opt into Rust image downloads

Build the release executable as shown above. In the terminal launching the
CLI or the Skill, set the engine for the current process. From the repository
root, a PowerShell session can use a retained capture like this.

```powershell
$env:PAPER_CLIPPER_IMAGE_ENGINE = 'rust'
node scripts/save-paper.mjs '10.1234/example' --html 'run/capture/paper.html' --download-assets --output-dir 'output/resumed'
$env:PAPER_CLIPPER_IMAGE_ENGINE = 'typescript'
```

The setting also applies to `scripts/check-paper.mjs --repair-images`. Chrome
continues to use the browser transport. The Rust CLI defaults to
`PAPER_CLIPPER_IMAGE_ENGINE=auto`. If the image process cannot start, the
TypeScript downloader takes over before the first request. The report records
`conversion.assets.fallback`. If a request may already have been sent, a
worker failure pauses downloads. Inspect the saved inventory before retrying.
An explicit `rust` selection requires the release binary. Direct Node commands
default to TypeScript.

Node selects renditions and TIFF companions, derives privacy-filtered cache
keys, enforces the paper budget and writes Markdown and image records. A single
worker per paper accepts JSON lines on stdin and returns a JSON header followed
by the declared number of raw image bytes. It rejects credentials and nonpublic
destinations at each hop, checks DNS answers before connecting, disables proxies
and automatic redirects, and sends no browser cookies. It limits each response
to 20 MiB and verifies the MIME type and image signature.

Both downloaders follow the [download limits and recovery rules](../docs/paper-assets.md#download-limits-and-recovery).
They share `output/image-cache-v1/` or the directory set by
`PAPER_CLIPPER_IMAGE_CACHE`. Set that variable to `off` to disable persistent
images and cooldowns. The 512 slots hold up to 256 MiB of image data, with a
maximum lifetime of 24 hours. A validated byte prefix can resume during retries
of the current URL. After restarting, only completed files can be reused.

### Offline transport tests and measurements

From the repository root with project dependencies installed, build the
loopback-only example and run the synthetic fault tests. The example routes
each URL, including redirects, to a local server by its SHA-256 digest.

```sh
cargo build --release --locked --manifest-path rust/Cargo.toml --bins --example replay
node scripts/build-cli.mjs
node --test rust/bench/transfers.test.mjs rust/bench/cli.test.mjs rust/bench/markdown.test.mjs rust/bench/recovery.test.mjs
node --test rust/bench/batch.test.mjs
```

With a local [publisher corpus](../docs/paper-parity.md) and the current CLI
and Chrome development build, run both parity checks and use fresh benchmark
output directories. Keep all captures, request plans and caches private.

```sh
node scripts/test-paper-parity.mjs --corpus output/publisher-corpus
node scripts/test-paper-parity.mjs --corpus output/publisher-corpus --rust-images
python3 rust/bench/downloads.py output/publisher-corpus output/download-engines
python3 rust/bench/downloads.py output/publisher-corpus output/download-integrated --integrated
```

To compare the complete CLI, replace `run-EXAMPLE` with the successful
TypeScript corpus run. For a synthetic run from `node scripts/test-paper-parity.mjs`,
pass only its run directory to `cli-parity.mjs`.

```sh
node rust/bench/cli-parity.mjs output/paper-parity/run-EXAMPLE output/publisher-corpus
python3 rust/bench/cli.py output/publisher-corpus output/paper-parity/run-EXAMPLE output/cli-comparison --rounds 3
python3 rust/bench/cli.py output/publisher-corpus output/paper-parity/run-EXAMPLE output/conversion-comparison --conversion --rounds 3
```

The `--conversion` benchmark keeps the same native CLI and image worker for
all three modes. It rotates the order of `typescript`, `typescript-reuse`
and `rust` each round. The first comparison measures the combined effect of
worker startup, parser reuse and shared checks. The last two modes use the
same worker and differ only in how they render Markdown. The benchmark times
a single-template conversion with remote links and a two-template save with
local images using the browser template. The latter includes replayed image
transfers. Both start from retained HTML and include process startup, checks
and disk writes. Neither measures browser navigation or live publisher latency.
It verifies the exact intermediate Markdown and quality reports as well as the
final normalized note and image hashes. Each round records per-paper timings,
Markdown hashes, peak memory and prose coverage in `results.json`. The summary
reports the median time for the entire batch and highest sampled process-tree
RSS across papers and rounds. Sampling at about 5 ms can miss short peaks
and count shared pages more than once.

The parity test compares both capture commands, check reports and missing-file
repairs against Chrome, Node and Skill saves. The benchmark requires `psutil`.
It alternates the order of the two CLIs and checks the same captures, Markdown
with per-run image directories normalized, asset hashes and loopback requests.
Each time is the median total for the corpus. Peak memory is the largest
individual invocation. Saves sample the whole process tree approximately every
5 ms with the image cache off. Checks and DOI lookups use OS peak RSS.

The benchmark requires Python 3.10+ on Windows or Linux with GNU time. It
checks MIME, length, SHA-256 and actual requests on cold and warm saves, on
cross-engine reuse and when the last asset of each paper is missing. The
default run times separate processes for Node and native Rust, with Rust cache
keys prepared by the shared JS policy before timing. The `--integrated` run
requires `psutil`. It measures the Node caller including worker startup and
pipe transfers, sampling the combined resident memory of parent and child
approximately every 5 ms. Shared pages can count twice and short peaks may be
missed. Both modes include per-origin pacing and digest checks, excluding the
server, HTML conversion, browser and final archive writes. See `downloads.json`
for individual runs and median times.

### Cold, warm and batch imports

Build the CLI and release binaries as above. Use a passing local corpus run
and a fresh destination with Python 3.10+ and `psutil`.

```sh
python3 rust/bench/startup.py output/publisher-corpus output/paper-parity/run-EXAMPLE output/startup --rounds 5 --images
```

The benchmark rotates the three converter modes each round. All modes use
the same retained Skill captures, the minimal and browser templates, quality
checks and local writes. The scenarios use the Node importer from the CLI.

| Scenario | Timed work |
| --- | --- |
| `cold` | Start a fresh process for each paper and sum the times. The OS file cache is left intact. |
| `warm` | Prime one process and conversion session with a rotating article, then time sequential single-file imports. Warm-up time and samples are excluded. |
| `batch` | Start one fresh process and import the whole directory in a single call. |
| `images` | Repeat the directory import with the Rust image engine, normal pacing, cache off and loopback-only image replay. Enabled by `--images`. |

The first three scenarios keep image links. The output directory retains the
notes, each completed measurement in `measurements.jsonl` and the final
`results.json`. The benchmark checks extraction against the retained reference,
compares quality reports and Markdown across modes after standardizing generated
asset paths, and verifies image requests and file digests. The summary uses
median elapsed time per corpus and the largest sampled process-tree RSS across
rounds. The warm and batch processes retain memory between papers. The 5 ms
sampler can miss short peaks or count shared pages twice.

### Long directory imports

Use the same inputs with a fresh output directory for each engine.

```sh
python3 rust/bench/stress.py output/publisher-corpus output/paper-parity/run-EXAMPLE output/stress-rust --engine rust
python3 rust/bench/stress.py output/publisher-corpus output/paper-parity/run-EXAMPLE output/stress-reuse --engine typescript-reuse
```

The default sizes are 100 and 500 files. Use `--counts 8 16` for a shorter
check or `--engine typescript` for the original converter. Each size starts a
new importer and cycles through the same captures in one directory. Copies
use distinct names and retain the original HTML bytes. The test checks the
batch report, converter, raw extraction, saved Markdown and quality results
for every copy. It keeps remote image links and rejects image requests.
The input copies and run artifacts can take several GiB. See `stress.json`
for elapsed time, peak process-tree RSS and final report size. Each
`memoryTrend` entry pairs the number of published notes with process-tree
RSS in MiB, sampled about once per second. Use the more frequent peak
measurement for short spikes. Report checks compare quality, integrity
and the actual converter for each paper against its batch entry.

The importer keeps a readable JSON checkpoint after each item. It appends
the new item in place of the closing array and counters, then writes the
new counters. It detaches retained quality data from the source text in
multi-paper imports. After closing the batch worker, the importer writes
the final report one entry at a time in the same directory, then renames
it over the running checkpoint. If staging fails the checkpoint remains
readable. The in-memory list still grows with the number of reports.

## Offline archive comparison

Use an authorized, local [eight-paper corpus replay](../docs/paper-parity.md).
From the repository root, pass its successful run directory and a new output
directory. The benchmark needs Python 3.10+, Node.js and project dependencies.
It supports Windows and Linux with GNU time. It keeps the generated files locally.

```sh
python3 rust/bench/compare.py output/paper-parity/run-EXAMPLE output/native-comparison --rounds 3
```

The benchmark compares all local JSON fields for Chrome, CLI and Skill saves,
excluding publisher recovery URLs and repair eligibility. It checks native
copies and DOI collisions, then verifies every uncompressed ZIP member against
the source using SHA-256. ZIP container bytes and timestamps may differ.
Each round alternates implementation order. Batch checks use one process for
all papers. The check-and-ZIP workload uses one fresh process per paper and
includes startup, reading, validation and writing. The Node reference uses
`checkPaper` and the same level-zero `fflate` operation as Chrome. This measures
offline file processing only. Capture, conversion, downloads, verification of
benchmark results and browser UI time are excluded. See `results.json` for
individual measurements, median elapsed time and maximum peak working set.
