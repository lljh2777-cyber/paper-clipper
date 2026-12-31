use crate::{
    check,
    local::{
        self, MARKDOWN, METADATA, MIB, REPORT, digest, directory, exists, plain, text, valid_hash,
    },
};
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

pub fn matches(library: &Path, doi: &str) -> Result<Vec<String>> {
    directory(library)?;
    let mut found = Vec::new();
    for child in fs::read_dir(library)? {
        let entry = child?;
        if !plain(&entry.path())?.is_dir() {
            continue;
        }
        let path = entry.path().join("translation.json");
        if !exists(&path)? {
            continue;
        }
        let meta = local::json(&path, METADATA)?;
        if meta["schemaVersion"] == 1
            && meta["sourceFile"] == "paper.md"
            && local::paper_doi(&meta)?.as_deref() == Some(doi)
        {
            found.push(
                entry
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("Non-UTF8 directory name"))?,
            );
        }
    }
    found.sort();
    Ok(found)
}

struct Entry {
    size: u64,
    sha: String,
}

pub struct Bundle {
    root: PathBuf,
    name: String,
    doi: Option<String>,
    entries: BTreeMap<String, Entry>,
}

impl Bundle {
    // Keep only fingerprints between validation and writing. Read one file
    // at a time, and check its bytes again before they leave the source.
    fn remember(&mut self, name: &str, data: &[u8]) -> Result<()> {
        self.insert(name, data.len() as u64, &digest(data))
    }

    fn insert(&mut self, name: &str, size: u64, sha: &str) -> Result<()> {
        let key = name.to_ascii_lowercase();
        ensure!(
            valid_hash(sha) && !self.entries.keys().any(|k| k.to_ascii_lowercase() == key),
            "Invalid or duplicated entry"
        );
        self.entries.insert(
            name.to_owned(),
            Entry {
                size,
                sha: sha.to_owned(),
            },
        );
        Ok(())
    }

    pub fn open(root: &Path) -> Result<Self> {
        directory(root)?;
        let root = root.canonicalize()?;
        let name = root
            .file_name()
            .and_then(|n| n.to_str())
            .context("Invalid archive directory")?
            .to_owned();
        ensure!(
            !name.contains([':', '\\', '/'])
                && !name.ends_with([' ', '.'])
                && !name.chars().any(char::is_control),
            "Invalid archive directory name"
        );
        let raw = local::read(&root.join("translation.json"), METADATA)?;
        let meta: Value = serde_json::from_slice(&raw)?;
        let doi = local::paper_doi(&meta)?;
        ensure!(
            meta["archiveStatus"] == "complete" && meta["sourceVersion"]["algorithm"] == "sha256",
            "Incomplete source archive"
        );
        let checks = local::read(&root.join("checks.json"), REPORT)?;
        let report: Value = serde_json::from_slice(&checks)?;
        let scan = check::bundle_check(&root, &report)?;
        let hash = text(&scan, "markdownSha256")?;
        ensure!(
            scan["status"] != "attention"
                && meta["sourceVersion"]["value"] == hash
                && report["artifact"]["value"] == hash,
            "Archive needs attention"
        );
        let mut bundle = Self {
            root,
            name,
            doi,
            entries: BTreeMap::new(),
        };
        bundle.remember("translation.json", &raw)?;
        bundle.remember("checks.json", &checks)?;
        bundle.insert(
            "paper.md",
            plain(&bundle.root.join("paper.md"))?.len(),
            hash,
        )?;
        for item in scan["files"]
            .as_array()
            .context("Expected image inventory")?
        {
            let path = text(item, "path")?;
            let (dir, file) = crate::images::image_path(path)?;
            ensure!(dir == "images", "Expected a Chrome image directory");
            let path = format!("images/{file}");
            if let Some(sha) = item["sha256"].as_str() {
                bundle.insert(
                    &path,
                    item["size"].as_u64().context("Missing file size")?,
                    sha,
                )?;
            } else {
                let data = local::read(&bundle.root.join(&path), 20 * MIB)?;
                ensure!(crate::images::matches_format(file, &data), "Invalid TIFF");
                bundle.remember(&path, &data)?;
            }
        }
        for (file, limit) in [
            ("citation.bib", REPORT),
            ("paper.zh-CN.md", MARKDOWN),
            ("image-report.json", REPORT),
        ] {
            let p = bundle.root.join(file);
            if exists(&p)? {
                bundle.remember(file, &local::read(&p, limit)?)?;
            }
        }
        if report["integrity"].get("recoveryFile").is_some() {
            ensure!(
                bundle.entries.contains_key("image-report.json"),
                "Missing image recovery file"
            );
        }
        let declared = meta["acquisition"]
            .get("attachments")
            .or_else(|| report["attachments"].get("downloaded"));
        bundle.supplements(declared)?;
        bundle.validate_names("")?;
        Ok(bundle)
    }

    fn supplements(&mut self, declared: Option<&Value>) -> Result<()> {
        static NAME: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^supplements/attachment-[0-9]+-[a-zA-Z0-9_-]{1,65}\.(?:pdf|csv|tsv|txt|xlsx|docx|zip)$").unwrap()
        });
        let path = self.root.join("supplement-report.json");
        if !exists(&path)? {
            ensure!(declared.is_none_or(|n| n == 0), "Missing supplement report");
            return Ok(());
        }
        let raw = local::read(&path, REPORT)?;
        let report: Value = serde_json::from_slice(&raw)?;
        let entries = report["items"]
            .as_array()
            .context("No supplement inventory")?;
        ensure!(
            report["schemaVersion"] == 1
                && entries.len() <= 20
                && declared.is_none_or(|n| n == entries.len()),
            "Invalid supplement report"
        );
        let mut remaining = 100 * MIB;
        directory(&self.root.join("supplements"))?;
        for item in entries {
            let file = text(item, "file")?;
            let size = item["bytes"].as_u64().context("Missing supplement size")?;
            ensure!(
                NAME.is_match(file) && size > 0 && size <= remaining.min(50 * MIB),
                "Invalid supplement"
            );
            remaining -= size;
            self.insert(file, size, text(item, "sha256")?)?;
            self.verified(file)?;
        }
        self.remember("supplement-report.json", &raw)
    }

    fn validate_names(&self, folder: &str) -> Result<()> {
        for entry in fs::read_dir(self.root.join(folder))? {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("Invalid filename"))?;
            let stat = plain(&entry.path())?;
            if folder.is_empty()
                && matches!(name.as_str(), "images" | "supplements")
                && stat.is_dir()
            {
                self.validate_names(&format!("{name}/"))?;
            } else {
                ensure!(
                    stat.is_file() && self.entries.contains_key(&format!("{folder}{name}")),
                    "Unexpected file in archive: {name}"
                );
            }
        }
        Ok(())
    }

    fn verified(&self, name: &str) -> Result<Vec<u8>> {
        let expected = &self.entries[name];
        let path = self.root.join(name);
        directory(path.parent().context("Missing parent")?)?;
        let data = local::read(&path, expected.size)?;
        ensure!(
            data.len() as u64 == expected.size && digest(&data) == expected.sha,
            "Source changed: {name}"
        );
        Ok(data)
    }

    fn outside(&self, dir: &Path) -> Result<()> {
        directory(dir)?;
        ensure!(
            !dir.canonicalize()?.starts_with(&self.root),
            "Destination must be outside the source"
        );
        Ok(())
    }

    pub fn archive(&self, library: &Path) -> Result<Value> {
        if !exists(library)? {
            self.outside(library.parent().context("Missing library parent")?)?;
            fs::create_dir(library)?;
        }
        self.outside(library)?;
        // A persistent, empty file serializes native writers across the DOI
        // scan and exclusive directory creation. No background service needed.
        let lock_path = library.join(".paper-archive.lock");
        if exists(&lock_path)? {
            ensure!(plain(&lock_path)?.is_file(), "Invalid library lock");
        }
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)?;
        lock.try_lock().context("Library is busy")?;
        if let Some(doi) = &self.doi {
            let hits = matches(library, doi)?;
            if !hits.is_empty() {
                return Ok(json!({"status":"duplicate","doi":doi,"matches":hits}));
            }
        }
        let dir = library.join(&self.name);
        fs::create_dir(&dir).context("Cannot create a new archive directory")?;
        fs::create_dir(dir.join("images"))?;
        if self.entries.contains_key("supplement-report.json") {
            fs::create_dir(dir.join("supplements"))?;
        }
        // Publish the completion metadata last. Existing archives are never opened for writing.
        for name in self
            .entries
            .keys()
            .map(String::as_str)
            .filter(|n| *n != "translation.json")
            .chain(["translation.json"])
        {
            let bytes = self.verified(name)?;
            let path = dir.join(name);
            directory(path.parent().context("Missing archive directory")?)?;
            File::create_new(&path)?.write_all(&bytes)?;
        }
        Ok(json!({"status":"saved","output":dir,"files":self.entries.len(),"doi":self.doi}))
    }

    pub fn zip(&self, path: &Path) -> Result<Value> {
        ensure!(
            path.extension().is_some_and(|e| e == "zip")
                && path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| !s.contains([':', '\\'])),
            "Choose a .zip file"
        );
        self.outside(path.parent().context("Missing ZIP directory")?)?;
        let mut zip = ZipWriter::new(BufWriter::new(File::create_new(path)?));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zip.add_directory(format!("{}/images/", self.name), options)?;
        for name in self.entries.keys() {
            let data = self.verified(name)?;
            zip.start_file(format!("{}/{name}", self.name), options)?;
            zip.write_all(&data)?;
        }
        zip.finish()?.flush()?;
        Ok(json!({"status":"saved","output":path,"files":self.entries.len()}))
    }
}
