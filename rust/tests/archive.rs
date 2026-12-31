use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};
use zip::ZipArchive;

fn sha(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn workspace(label: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../output/rust-tests");
    fs::create_dir_all(&base).unwrap();
    let path = base.join(format!("{label}-{stamp}"));
    fs::create_dir(&path).unwrap();
    path
}

fn run(action: &str, paths: &[&Path], exit: i32) -> Value {
    let result = Command::new(env!("CARGO_BIN_EXE_paper-archive"))
        .arg(action)
        .args(paths)
        .output()
        .unwrap();
    assert_eq!(
        result.status.code(),
        Some(exit),
        "{} {}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

const IMAGE: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x11\0\0\0\x0c";
const NOTE: &str = "---\ndoi: 10.1234/example\n---\n![Test](<images/Fig-1.png>)\n";

fn make(root: &Path, mode: &str) -> PathBuf {
    let dir = root.join(mode);
    fs::create_dir(&dir).unwrap();
    fs::create_dir(dir.join("images")).unwrap();
    let md = if mode == "changed" { "Edited" } else { NOTE };
    let img = match mode {
        "broken" => &b"damaged"[..],
        "wrong-type" => &b"<html>"[..],
        _ => IMAGE,
    };
    let recorded = if mode == "wrong-type" { img } else { IMAGE };
    let meta = json!({"schemaVersion":1,"sourceFile":"paper.md","doi":"https://doi.org/10.1234/EXAMPLE",
        "sourceVersion":{"algorithm":"sha256","value":sha(NOTE.as_bytes())},
        "archiveStatus":if mode=="writing" {"writing"} else {"complete"}});
    fs::write(dir.join("paper.md"), md).unwrap();
    fs::write(dir.join("translation.json"), meta.to_string()).unwrap();
    if mode != "missing" {
        fs::write(dir.join("images/Fig-1.png"), img).unwrap();
    }
    let f = json!({"path":if mode=="unsafe" {"../Fig-1.png"} else {"images/Fig-1.png"},
        "kind":"display","size":recorded.len(),"sha256":sha(recorded)});
    let mut files = vec![f];
    if mode == "repeated" {
        files.push(files[0].clone());
    }
    let checks = json!({"artifact":{"file":"paper.md","algorithm":"sha256","value":sha(NOTE.as_bytes())},
        "integrity":{"schemaVersion":1,"quality":"hd","markdownSha256":sha(NOTE.as_bytes()),"files":files}});
    fs::write(dir.join("checks.json"), checks.to_string()).unwrap();
    dir
}

#[test]
fn exact_copy_and_zip_keep_existing_work() {
    let root = workspace("roundtrip");
    let paper = make(&root, "正文");
    let lib = root.join("library");
    let zip = root.join("paper.zip");
    let scan = run("check", &[&paper.join("paper.md")], 0);
    assert_eq!(scan["files"][0]["width"], 17);
    assert_eq!(scan["files"][0]["height"], 12);
    assert_eq!(scan["metrics"]["localLinks"]["matched"], 1);
    assert_eq!(run("archive", &[&paper, &lib], 0)["status"], "saved");
    let dest = lib.join("正文");
    fs::write(dest.join("paper.zh-CN.md"), "Keep").unwrap();
    let other = make(&root, "different title");
    let duplicate = run("archive", &[&other, &lib], 0);
    assert_eq!(duplicate["matches"], json!(["正文"]));
    assert_eq!(
        run("find", &[&lib, Path::new("doi:10.1234/Example")], 0),
        duplicate
    );
    assert!(!lib.join("different title").exists());
    assert_eq!(
        fs::read_to_string(dest.join("paper.zh-CN.md")).unwrap(),
        "Keep"
    );
    run("zip", &[&dest, &zip], 0);
    let before = fs::read(&zip).unwrap();
    run("zip", &[&dest, &zip], 1);
    assert_eq!(fs::read(&zip).unwrap(), before);
    let mut archive = ZipArchive::new(File::open(zip).unwrap()).unwrap();
    for file in [
        "paper.md",
        "paper.zh-CN.md",
        "images/Fig-1.png",
        "checks.json",
        "translation.json",
    ] {
        let mut data = Vec::new();
        archive
            .by_name(&format!("正文/{file}"))
            .unwrap()
            .read_to_end(&mut data)
            .unwrap();
        assert_eq!(data, fs::read(dest.join(file)).unwrap());
    }
}

#[test]
fn failed_preflight_does_not_publish() {
    let root = workspace("invalid");
    for mode in [
        "missing",
        "broken",
        "wrong-type",
        "changed",
        "repeated",
        "unsafe",
        "writing",
    ] {
        let paper = make(&root, mode);
        let zip = root.join("blocked.zip");
        let library = root.join("blocked");
        let code = match mode {
            "unsafe" | "repeated" => 1,
            "writing" => 0,
            _ => 2,
        };
        let report = run("check", &[&paper], code);
        match mode {
            "missing" => assert_eq!(report["missing"], json!(["images/Fig-1.png"])),
            "broken" | "wrong-type" => assert_eq!(report["conflicts"], json!(["images/Fig-1.png"])),
            "changed" => assert_eq!(report["changed"], true),
            _ => {}
        }
        run("zip", &[&paper, &zip], 1);
        run("archive", &[&paper, &library], 1);
        assert!(!library.exists() && !zip.exists());
    }
}

#[test]
fn rejects_unlisted_files_nested_destinations_and_unreadable_index() {
    let root = workspace("boundaries");
    let paper = make(&root, "source");
    let nested = paper.join("nested");
    run("archive", &[&paper, &nested], 1);
    run("zip", &[&paper, &paper.join("nested.zip")], 1);
    assert!(!nested.exists() && !paper.join("nested.zip").exists());
    let lib = root.join("library");
    fs::create_dir_all(lib.join("unreadable")).unwrap();
    fs::write(lib.join("unreadable/translation.json"), b"{").unwrap();
    run("archive", &[&paper, &lib], 1);
    assert!(!lib.join("source").exists());
    fs::write(paper.join("private.txt"), "not in inventory").unwrap();
    run("zip", &[&paper, &root.join("bundle.zip")], 1);
    assert!(!root.join("bundle.zip").exists());
}

#[test]
fn checks_declared_supplements_before_publishing() {
    let root = workspace("supplements");
    let file = "supplements/attachment-1-table.csv";
    let data = b"column\n42\n";
    for mode in ["complete", "mismatch", "no-receipt"] {
        let paper = make(&root, mode);
        let mut meta: Value =
            serde_json::from_slice(&fs::read(paper.join("translation.json")).unwrap()).unwrap();
        meta["acquisition"] = json!({"attachments":1,"attachmentsReport":"supplement-report.json"});
        fs::write(paper.join("translation.json"), meta.to_string()).unwrap();
        if mode != "no-receipt" {
            fs::create_dir(paper.join("supplements")).unwrap();
            fs::write(paper.join(file), data).unwrap();
            let hash = if mode == "mismatch" {
                sha(b"different")
            } else {
                sha(data)
            };
            let receipt =
                json!({"schemaVersion":1,"items":[{"file":file,"bytes":data.len(),"sha256":hash}]});
            fs::write(paper.join("supplement-report.json"), receipt.to_string()).unwrap();
        }
        let out = root.join(format!("{mode}.zip"));
        if mode == "complete" {
            run("zip", &[&paper, &out], 0);
            let mut archive = ZipArchive::new(File::open(out).unwrap()).unwrap();
            let mut bytes = Vec::new();
            archive
                .by_name(&format!("{mode}/{file}"))
                .unwrap()
                .read_to_end(&mut bytes)
                .unwrap();
            assert_eq!(bytes, data);
        } else {
            run("zip", &[&paper, &out], 1);
            assert!(!out.exists());
        }
    }
}

#[test]
fn no_doi_never_overwrites_an_existing_folder() {
    let root = workspace("collision");
    let paper = make(&root, "paper");
    let path = paper.join("translation.json");
    let mut meta: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    meta["doi"] = Value::Null;
    fs::write(&path, meta.to_string()).unwrap();
    let lib = root.join("lib");
    run("archive", &[&paper, &lib], 0);
    run("archive", &[&paper, &lib], 1);
    assert_eq!(
        fs::read_to_string(lib.join("paper/paper.md")).unwrap(),
        NOTE
    );
}
