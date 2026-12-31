//! Disk format shared with scripts/image-cache.mjs. A slot is replaced only
//! after a complete, validated response has been written beside it.
use super::{FILE_LIMIT, Image, Request, now, valid_image};
use crate::local;
use anyhow::{Result, ensure};
use reqwest::header::{AGE, CACHE_CONTROL, HeaderMap};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const HEADER: usize = 512;
const DAY: u64 = 86_400_000;
const CAPACITY: usize = 256 * 1024 * 1024;
const SLOTS: usize = 512;

pub(super) fn lifetime(headers: &HeaderMap) -> u64 {
    let age = headers
        .get(AGE)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .unwrap_or(0);
    let mut ttl = DAY;
    for value in headers.get_all(CACHE_CONTROL) {
        let Ok(value) = value.to_str() else { return 0 };
        for part in value.split(',') {
            let (key, raw) = part.split_once('=').unwrap_or((part, ""));
            match key.trim().to_ascii_lowercase().as_str() {
                "no-store" | "no-cache" | "private" => return 0,
                "max-age" => {
                    let seconds = raw
                        .trim()
                        .trim_matches('"')
                        .parse::<u64>()
                        .unwrap_or_default();
                    ttl = ttl.min(seconds.saturating_sub(age).saturating_mul(1000));
                }
                _ => {}
            }
        }
    }
    ttl
}

#[derive(Deserialize, Serialize, PartialEq)]
struct Entry {
    slot: usize,
    key: String,
    expires: u64,
    size: usize,
    #[serde(rename = "type", default, skip_serializing_if = "String::is_empty")]
    mime: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    sha256: String,
}

pub(super) struct Cache {
    root: PathBuf,
    entries: Vec<Entry>,
}

fn header(file: &mut File, slot: usize) -> Result<Entry> {
    let mut buf = [0; HEADER];
    file.read_exact(&mut buf)?;
    let entry: Entry = serde_json::from_slice(&buf)?;
    ensure!(
        entry.slot == slot
            && entry.size <= FILE_LIMIT
            && local::valid_hash(&entry.key)
            && file.metadata()?.len() == (HEADER + entry.size) as u64,
        "Invalid cache slot"
    );
    Ok(entry)
}

fn open(path: &Path) -> Result<File> {
    ensure!(local::plain(path)?.is_file(), "Invalid cache path");
    Ok(File::open(path)?)
}

impl Cache {
    pub(super) fn load(root: &str) -> Result<Self> {
        let root = std::env::current_dir()?.join(root);
        if let Some(parent) = root.ancestors().find(|path| path.exists()) {
            local::directory(parent)?;
        }
        let mut dirs = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.recursive(true).create(&root)?;
        local::directory(&root)?;
        let mut entries = vec![];
        for child in fs::read_dir(&root)? {
            let path = child?.path();
            if let Some(slot) = path
                .file_stem()
                .and_then(|v| v.to_str())
                .and_then(|v| v.parse::<usize>().ok())
                && slot < SLOTS
                && path == root.join(format!("{slot}.pcache"))
                && let Ok(mut file) = open(&path)
                && let Ok(entry) = header(&mut file, slot)
            {
                entries.push(entry);
            }
        }
        Ok(Self { root, entries })
    }

    pub(super) fn cooldown(&self, origin: &str) -> Option<u64> {
        let key = local::digest(origin.as_bytes());
        self.entries
            .iter()
            .filter(|e| e.size == 0 && e.key == key)
            .map(|e| e.expires)
            .max()
    }

    pub(super) fn read(&self, request: &Request, key: &str) -> Option<Image> {
        let time = now();
        let entry = self.entries.iter().find(|e| {
            e.key == key
                && e.size > 0
                && e.expires > time
                && e.expires <= time + DAY
                && e.size <= request.max_bytes
                && request
                    .expected_hash
                    .as_ref()
                    .is_none_or(|hash| hash == &e.sha256)
        })?;
        let mut file = open(&self.root.join(format!("{}.pcache", entry.slot))).ok()?;
        if header(&mut file, entry.slot).ok()? != *entry {
            return None;
        }
        let mut bytes = vec![0; entry.size];
        file.read_exact(&mut bytes).ok()?;
        if local::digest(&bytes) != entry.sha256 || !valid_image(&entry.mime, request.tiff, &bytes)
        {
            return None;
        }
        Some(Image {
            bytes,
            content_type: entry.mime.clone(),
            final_url: request.url.clone(),
            cached: true,
        })
    }

    pub(super) fn put(&mut self, key: &str, expires: u64, mime: &str, data: &[u8]) -> Result<()> {
        let time = now();
        let total: usize = self.entries.iter().map(|e| e.size).sum();
        let fits = |entry: &&Entry| total - entry.size + data.len() <= CAPACITY;
        let mut entries = self.entries.iter().filter(fits);
        let old = entries
            .clone()
            .find(|e| e.key == key)
            .or_else(|| entries.find(|e| e.expires <= time))
            .or_else(|| {
                if total + data.len() <= CAPACITY && self.entries.len() < SLOTS {
                    return None;
                }
                self.entries
                    .iter()
                    .filter(fits)
                    .filter(|e| e.size > 0)
                    .min_by_key(|e| e.expires)
            });
        let slot = if let Some(old) = old {
            old.slot
        } else {
            ensure!(total + data.len() <= CAPACITY, "Full cache");
            (0..SLOTS)
                .find(|slot| {
                    !self.entries.iter().any(|e| e.slot == *slot)
                        && matches!(
                            local::exists(&self.root.join(format!("{slot}.pcache"))),
                            Ok(false)
                        )
                })
                .ok_or_else(|| anyhow::anyhow!("No free slot"))?
        };
        let target = self.root.join(format!("{slot}.pcache"));
        // Ignore external replacements and files we do not own.
        if local::exists(&target)? {
            ensure!(
                Some(&header(&mut open(&target)?, slot)?) == old,
                "Slot changed"
            );
        }
        let entry = Entry {
            slot,
            key: key.into(),
            expires,
            size: data.len(),
            mime: mime.into(),
            sha256: if data.is_empty() {
                String::new()
            } else {
                local::digest(data)
            },
        };
        let mut buf = [b' '; HEADER];
        serde_json::to_writer(&mut buf[..], &entry)?;
        let tmp = self
            .root
            .join(format!("{}.{}.partial", std::process::id(), slot));
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.write(true).create_new(true).open(&tmp)?;
        file.write_all(&buf)?;
        file.write_all(data)?;
        drop(file);
        fs::rename(tmp, target)?;
        self.entries.retain(|e| e.slot != slot);
        self.entries.push(entry);
        Ok(())
    }
}
