//! Repair only validated, missing and referenced inventory entries. The scan
//! rejects wrong-layout paths and marks existing unreadable files as conflicts.
use crate::{
    check,
    download::{self, Engine, Request},
    images,
    local::{self, MIB, digest, text},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::Write,
    path::Path,
};

fn publish(root: &Path, file: &Value, data: &[u8]) -> Result<()> {
    let (dir, name) = images::image_path(text(file, "path")?)?;
    ensure!(images::matches_format(name, data), "Invalid image type");
    if let Some(hash) = file.get("sha256") {
        ensure!(
            file["size"] == data.len() && *hash == digest(data),
            "Image differs from saved inventory"
        );
    } else {
        ensure!(name.ends_with(".tif"), "Missing image digest");
    }
    local::directory(root)?;
    let folder = root.join(dir);
    if !local::exists(&folder)? {
        fs::create_dir(&folder)?;
    }
    local::directory(&folder)?;
    File::create_new(folder.join(name))?.write_all(data)?;
    Ok(())
}

pub fn repair(target: &Path, cache: &str, replay: Option<u16>) -> Result<Value> {
    let before = check::inspect(target, true)?;
    let eligible = before["repairable"]
        .as_array()
        .context("Missing recovery list")?;
    if eligible.is_empty() {
        return Ok(before);
    }
    let root = if target.is_dir() {
        target
    } else {
        target.parent().context("Missing parent")?
    };
    let files = before["files"].as_array().context("Missing inventory")?;
    let source = text(&before, "source")?;
    let mut budget = 100 * MIB - before["bytes"].as_u64().context("Missing byte count")?;
    let mut slots =
        200usize.saturating_sub(files.iter().filter(|f| f["state"] != "missing").count());
    let mut failed = vec![];
    let mut restored = vec![];
    let runtime = download::runtime()?;
    let mut engine = Engine::new(cache, replay)?;
    for file in files.iter().filter(|f| eligible.contains(&f["path"])) {
        let path = text(file, "path")?;
        let url = text(file, "url")?;
        let tiff = file["kind"] == "tiff";
        let limit = budget.min(20 * MIB);
        if slots == 0 || limit == 0 || file["size"].as_u64().is_some_and(|s| s > limit) {
            failed.push(path);
            continue;
        }
        let request = Request {
            url: url.into(),
            max_bytes: limit as usize,
            timeout: 30000,
            tiff,
            cache_key: Some(digest(&serde_json::to_vec(&(source, url, tiff))?)),
            expected_hash: file["sha256"].as_str().map(str::to_owned),
        };
        if let Ok(image) = runtime.block_on(engine.fetch(request)) {
            budget -= image.bytes.len() as u64;
            if publish(root, file, &image.bytes).is_ok() {
                slots -= 1;
                restored.push(path);
                continue;
            }
        }
        failed.push(path);
    }
    let mut after = check::inspect(target, true)?;
    restored.retain(|p| {
        after["files"]
            .as_array()
            .is_some_and(|items| items.iter().any(|f| f["path"] == *p && f["state"] == "ok"))
    });
    after["restored"] = json!(restored);
    after["failed"] = json!(failed);
    Ok(after)
}
