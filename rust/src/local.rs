use anyhow::{Context, Result, bail, ensure};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read},
    path::Path,
    sync::LazyLock,
};

pub const MIB: u64 = 1024 * 1024;
pub const METADATA: u64 = 128 * 1024;
pub const REPORT: u64 = 16 * MIB;
pub const MARKDOWN: u64 = 30 * MIB;

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub fn plain(path: &Path) -> Result<fs::Metadata> {
    let stat = path
        .symlink_metadata()
        .with_context(|| format!("Cannot open {}", path.display()))?;
    ensure!(!stat.is_symlink(), "Linked paths are unsupported");
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            stat.file_attributes() & 0x400 == 0,
            "Reparse points are unsupported"
        );
    }
    Ok(stat)
}

// Check the original path before canonicalizing to avoid following a link.
pub fn directory(path: &Path) -> Result<()> {
    for parent in path.ancestors().filter(|p| !p.as_os_str().is_empty()) {
        ensure!(plain(parent)?.is_dir(), "Expected a directory");
    }
    Ok(())
}

pub fn read(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let stat = plain(path)?;
    ensure!(
        stat.is_file() && stat.len() <= limit,
        "Invalid file or size limit exceeded"
    );
    let mut buf = Vec::with_capacity(stat.len() as usize);
    File::open(path)?.take(limit + 1).read_to_end(&mut buf)?;
    ensure!(
        buf.len() as u64 == stat.len(),
        "File size changed during read"
    );
    Ok(buf)
}

pub fn json(path: &Path, limit: u64) -> Result<Value> {
    Ok(serde_json::from_slice(&read(path, limit)?)?)
}

pub fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .with_context(|| format!("Expected string field {key}"))
}

pub fn decoded(raw: &str) -> Result<String> {
    ensure!(
        !raw.split('%').skip(1).any(|s| s
            .as_bytes()
            .get(..2)
            .is_none_or(|b| !b.iter().all(u8::is_ascii_hexdigit))),
        "Bad percent encoding"
    );
    Ok(percent_decode_str(raw).decode_utf8()?.into_owned())
}

pub fn literal_doi(value: &str) -> Result<String> {
    static DOI: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r##"^10\.[0-9]{4,9}/[^\s<>"#?]+$"##).unwrap());
    ensure!(DOI.is_match(value), "Invalid DOI");
    Ok(value.to_lowercase())
}

pub fn doi(value: &str) -> Result<String> {
    static RESOLVER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^https?://(?:dx\.)?doi\.org/([^?#]+)").unwrap());
    let raw = value.trim();
    let raw = if raw.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("doi:")) {
        raw[4..].trim_start()
    } else {
        raw
    };
    let canonical = if let Some(parts) = RESOLVER.captures(raw) {
        decoded(&parts[1])?
    } else {
        decoded(raw)?
    };
    literal_doi(&canonical)
}

pub fn paper_doi(meta: &Value) -> Result<Option<String>> {
    ensure!(
        meta["schemaVersion"] == 1 && meta["sourceFile"] == "paper.md",
        "Unknown archive schema"
    );
    match &meta["doi"] {
        Value::Null => Ok(None),
        Value::String(s) if s.trim().is_empty() => Ok(None),
        Value::String(s) => Ok(Some(doi(s)?)),
        _ => bail!("Invalid DOI metadata"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_doi_without_using_substrings() {
        for s in [
            "doi: 10.1234/EX",
            "https://dx.doi.org/10.1234%2FEx?q=1",
            "10.1234/ex",
        ] {
            assert_eq!(doi(s).unwrap(), "10.1234/ex");
        }
        for s in [
            "10.12/foo",
            "https://doi.org.example/10.1234/ex",
            "10.1234/a b",
            "10.1234/a%2",
        ] {
            assert!(doi(s).is_err());
        }
    }
}
