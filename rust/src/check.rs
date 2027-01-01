use crate::{
    images,
    local::{self, MARKDOWN, MIB, REPORT, digest, plain, text, valid_hash},
};
use anyhow::{Context, Result, ensure};
use pulldown_cmark::{Event, Parser, Tag};
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, sync::LazyLock};

const FILE_LIMIT: u64 = 20 * MIB;
const TOTAL_LIMIT: u64 = 100 * MIB;

fn image_links(markdown: &str) -> Vec<String> {
    static HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)^\u{feff}?---\r?\n.*?\r?\n---(?:\r?\n|$)").unwrap());
    static IMG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)<img\b[^>]*?\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap()
    });
    let mut links = Vec::new();
    let body = HEADER.replace(markdown, "");
    for event in Parser::new(&body) {
        match event {
            Event::Start(Tag::Image { dest_url, .. }) => links.push(dest_url.into_string()),
            Event::Html(html) | Event::InlineHtml(html) => {
                for c in IMG.captures_iter(&html) {
                    if let Some(src) = c.iter().skip(1).flatten().next() {
                        links.push(src.as_str().to_owned());
                    }
                }
            }
            _ => {}
        }
    }
    links
}

fn metric(matched: usize, expected: usize) -> Value {
    if expected == 0 {
        return json!({"state":"unchecked"});
    }
    let state = if matched == expected {
        "pass"
    } else {
        "attention"
    };
    json!({"state":state, "matched":matched,"expected":expected,"actual":expected})
}

// A storage failure is a conflict, not permission to replace an existing file.
fn read_image(root: &Path, dir: &str, name: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    let parent = root.join(dir);
    if !local::exists(&parent)? {
        return Ok(None);
    }
    ensure!(plain(&parent)?.is_dir(), "Invalid image directory");
    let path = parent.join(name);
    if !local::exists(&path)? {
        return Ok(None);
    }
    Ok(Some(local::read(&path, limit)?))
}

enum Layout {
    Chrome,
    Cli(String),
    Vault,
}

impl Layout {
    fn accepts(&self, dir: &str) -> bool {
        match self {
            Self::Chrome => dir == "images",
            Self::Cli(prefix) => dir.starts_with(prefix),
            Self::Vault => dir != "images",
        }
    }
}

pub fn check(target: &Path) -> Result<Value> {
    inspect(target, false)
}

pub fn inspect(target: &Path, include_recovery: bool) -> Result<Value> {
    let (root, name) = if plain(target)?.is_dir() {
        (target, None)
    } else {
        let name = target
            .file_name()
            .and_then(|s| s.to_str())
            .context("Invalid Markdown path")?;
        (target.parent().context("Missing parent")?, Some(name))
    };
    local::directory(root)?;
    let note = name.unwrap_or("paper.md");
    let cli = root.join(format!("{note}.report.json"));
    let (report, layout, filename) = if local::exists(&cli)? {
        let stem = note
            .strip_suffix(".md")
            .context("Expected a Markdown file")?;
        (
            local::json(&cli, REPORT)?,
            Layout::Cli(format!(
                "{}.assets-",
                stem.chars().take(60).collect::<String>()
            )),
            note.to_owned(),
        )
    } else if local::exists(&root.join("checks.json"))? {
        ensure!(note == "paper.md", "Select the archive's paper.md");
        (
            local::json(&root.join("checks.json"), REPORT)?,
            Layout::Chrome,
            note.to_owned(),
        )
    } else {
        let report = local::json(&root.join("paper.json"), REPORT)?;
        let filename = text(&report, "note")?.to_owned();
        ensure!(name.is_none_or(|n| n == filename), "Unexpected Vault note");
        (report, Layout::Vault, filename)
    };
    ensure!(
        filename.ends_with(".md") && !filename.contains(['/', '\\', ':']),
        "Invalid Markdown name"
    );
    let md = local::read(&root.join(filename), MARKDOWN)?;
    scan(root, &layout, &report["integrity"], &md, include_recovery)
}

pub fn bundle_check(root: &Path, report: &Value) -> Result<Value> {
    scan(
        root,
        &Layout::Chrome,
        &report["integrity"],
        &local::read(&root.join("paper.md"), MARKDOWN)?,
        false,
    )
}

fn scan(
    root: &Path,
    layout: &Layout,
    manifest: &Value,
    md: &[u8],
    include_recovery: bool,
) -> Result<Value> {
    let items = manifest["files"]
        .as_array()
        .context("No supported image inventory")?;
    let quality = text(manifest, "quality")?;
    let hash = text(manifest, "markdownSha256")?;
    ensure!(
        manifest["schemaVersion"] == 1
            && items.len() <= 400
            && valid_hash(hash)
            && (matches!(quality, "standard" | "hd" | "hd-original")
                || quality == "links" && items.is_empty()),
        "Invalid image inventory"
    );
    if let Some(recovery) = manifest.get("recoveryFile") {
        ensure!(recovery == "image-report.json", "Invalid recovery file");
    }
    let changed = digest(md) != hash;
    let links = image_links(std::str::from_utf8(md)?);
    let mut seen = HashSet::new();
    let mut found = HashSet::new();
    let mut remaining = TOTAL_LIMIT;
    let mut bytes = 0u64;
    let mut files = Vec::new();
    let mut widths = Vec::new();
    let (mut missing, mut conflicts) = (Vec::new(), Vec::new());
    let (mut displays, mut originals, mut tiff_ok, mut measured, mut hd) = (0, 0, 0, 0, 0);

    for f in items {
        let path = text(f, "path")?;
        let (dir, name) = images::image_path(path)?;
        let tiff = name.ends_with(".tif");
        let kind = if tiff { "tiff" } else { "display" };
        ensure!(
            seen.insert(format!("{dir}/{name}").to_lowercase()) && f["kind"] == kind,
            "Duplicate or inconsistent image"
        );
        let signed = !tiff || f.get("sha256").is_some();
        if signed {
            ensure!(
                valid_hash(text(f, "sha256")?)
                    && f["size"]
                        .as_u64()
                        .is_some_and(|n| (1..=FILE_LIMIT).contains(&n)),
                "Invalid image digest or size"
            );
        }
        let mut file = json!({"path":path,"kind":kind});
        for key in ["size", "sha256", "selection", "displaySize"] {
            if let Some(value) = f.get(key) {
                file[key] = value.clone();
            }
        }
        let state = if !layout.accepts(&dir) {
            "conflict"
        } else {
            match read_image(root, &dir, name, remaining.min(FILE_LIMIT)) {
                Ok(None) => "missing",
                Err(_) => "conflict",
                Ok(Some(data)) => {
                    let size = data.len() as u64;
                    remaining -= size;
                    if images::matches_format(name, &data)
                        && (!signed || f["size"] == size && f["sha256"] == digest(&data))
                    {
                        bytes += size;
                        file["size"] = json!(size);
                        if !tiff && let Some((w, h)) = images::dimensions(&data) {
                            file["width"] = json!(w);
                            file["height"] = json!(h);
                            if w != 0 {
                                widths.push(w);
                            }
                        }
                        "ok"
                    } else {
                        "conflict"
                    }
                }
            }
        };
        match state {
            "missing" => missing.push(path),
            "conflict" => conflicts.push(path),
            _ => {}
        }
        if tiff {
            originals += 1;
            tiff_ok += usize::from(state == "ok");
        } else {
            displays += 1;
            if state == "ok" {
                found.insert(path);
            }
            let size = f["displaySize"].as_str();
            if size.is_some() || f["selection"].as_str().is_some_and(|v| v != "original") {
                measured += 1;
                hd += usize::from(
                    state == "ok"
                        && file["width"] != 320
                        && size.map_or_else(|| f["selection"] == "preferred", |s| s == "large"),
                );
            }
        }
        file["state"] = json!(state);
        files.push(file);
    }
    let content = manifest["content"].as_object().cloned().unwrap_or_default();
    let mut metrics = if changed {
        serde_json::Map::new()
    } else {
        content.clone()
    };
    metrics.insert(
        "localLinks".into(),
        metric(
            links.iter().filter(|s| found.contains(s.as_str())).count(),
            if quality == "links" { 0 } else { links.len() },
        ),
    );
    metrics.insert("displays".into(), metric(found.len(), displays));
    metrics.insert(
        "hd".into(),
        metric(hd, if quality == "standard" { 0 } else { measured }),
    );
    metrics.insert("originals".into(), metric(tiff_ok, originals));
    let status = if changed
        || !missing.is_empty()
        || !conflicts.is_empty()
        || metrics.values().any(|m| m["state"] == "attention")
    {
        "attention"
    } else if metrics.values().any(|m| m["state"] == "pass") {
        "pass"
    } else {
        "unchecked"
    };
    let mut report = json!({"schemaVersion":1,"quality":quality,"content":content,"markdownSha256":hash,"files":files,
        "changed":changed,"metrics":metrics,"status":status,"bytes":bytes,"missing":missing,"conflicts":conflicts,"restored":[]});
    if !widths.is_empty() {
        report["widthMin"] = json!(widths.iter().min());
        report["widthMax"] = json!(widths.iter().max());
    }
    if include_recovery {
        let sidecar = manifest
            .get("recoveryFile")
            .and_then(|_| local::json(&root.join("image-report.json"), REPORT).ok());
        crate::recovery::enrich(&mut report, manifest, sidecar.as_ref(), &links);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn markdown_refs_and_html_but_no_examples() {
        let md = "---\r\nx: ![skip](bad)\r\n---\r\n![a](<a>)\n\n![b][r]\n\n[r]: b\n\n\x60![code](bad)\x60\n\n<img src='c'>\n\n~~~\n![no](bad)\n~~~";
        assert_eq!(image_links(md), ["a", "b", "c"]);
    }
}
