# Paper Archive

This optional Rust CLI works with files already saved by Paper Clipper. Chrome,
the Node CLI and the Skill keep their existing capture and download paths.
The native program makes no network requests. It does not need a browser or
a Node runtime.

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

## Commands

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

## Offline comparison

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
