# Paper Archive

This optional Rust program checks and archives saved papers offline. Its
separate `images` command is a network worker for the Node CLI and Skill.
All three capture paths still work without Rust.

## Build and verify

From this directory, use stable Rust and Cargo. On Windows use the MSVC
toolchain, Visual C++ build tools and a Windows SDK. Keep existing
`CARGO_HOME` and `RUSTUP_HOME` settings. A terminal opened before installation
may need to be restarted to pick up the Cargo bin directory.

```sh
cargo fmt -p paper-archive --check
cargo clippy --locked -p paper-archive --all-targets -- -D warnings
cargo test --locked -p paper-archive
cargo build --locked --release -p paper-archive
```

The executable is `target/release/paper-archive` with a `.exe` suffix on Windows.
Cargo uses the committed application lockfile. After downloading the locked
dependencies once, add `--offline` to Cargo builds and tests. Tests create
fresh fixtures under the repository's ignored `output/rust-tests/` folder.

## Offline commands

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
indicates a command, input or I/O error. Recovery URLs and download eligibility
stay with the publisher rules in the existing [image checker](../docs/paper-assets.md).
Use `node scripts/check-paper.mjs <path> --repair-images` for intentional repairs.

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
continues to use the browser transport. An explicit Rust selection requires
the release binary in this checkout. A failed worker does not trigger a second
download via Node. The default TypeScript path never starts a native process.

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
cargo build --release --locked --manifest-path rust/Cargo.toml --example replay
node --test rust/bench/transfers.test.mjs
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
