#![forbid(unsafe_code)]

mod save;

use anyhow::{Result, bail, ensure};
use paper_archive::{check, repair};
use serde_json::{Value, json};
use std::{env, path::PathBuf, process::ExitCode};

const HELP: &str = "paper-clipper — Paper Clipper CLI
  paper-clipper save <title | DOI | URL> [--resolve-only | --html export.html] [--download-assets]
  paper-clipper browser <title | DOI | URL> [--no-assets] [--wait-ms n]
  paper-clipper check <paper.md | directory> [--json]
  paper-clipper repair <paper.md | directory> [--json]
  paper-clipper doctor    (offline runtime and converter checks)

Use save --help or browser --help for capture and archive options.
Results are JSON. Exit codes: 0 success, 1 failed, 2 attention, 3 selection or existing output.
Check is offline. Repair only fetches eligible missing images. Save and browser
use the project's Node converter. Browser prints the receiver event on stderr.";

fn checkout() -> Result<PathBuf> {
    let exe = env::current_exe()?;
    // Resolve from the installed build, never from an article's directory.
    let Some(root) = exe.ancestors().nth(4) else {
        bail!("Cannot locate Paper Clipper checkout")
    };
    ensure!(
        root.join("rust/bridge.mjs").is_file() && root.join("scripts/clip.mjs").is_file(),
        "Use the executable under rust/target/release in a Paper Clipper checkout."
    );
    Ok(root.to_owned())
}

fn cache() -> String {
    env::var("PAPER_CLIPPER_IMAGE_CACHE")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            checkout().ok().map(|root| {
                root.join("output/image-cache-v1")
                    .to_string_lossy()
                    .into_owned()
            })
        })
        .unwrap_or_else(|| "off".into())
}

fn inspect(args: &[String], repair: bool) -> Result<Value> {
    let mut target = None;
    let mut flags = true;
    for arg in args {
        if flags && arg == "--" {
            flags = false;
            continue;
        }
        if flags && arg == "--json" {
            continue;
        }
        ensure!(
            !(flags && arg.starts_with('-')) && target.is_none() && !arg.trim().is_empty(),
            "Provide one Markdown file or unpacked directory."
        );
        target = Some(env::current_dir()?.join(arg));
    }
    let Some(path) = target else {
        bail!("Missing paper path.")
    };
    if repair {
        repair::repair(&path, &cache(), None)
    } else {
        check::inspect(&path, true)
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("--help");
    let result = match cmd {
        "-h" | "--help" | "help" => {
            println!("{HELP}");
            return ExitCode::SUCCESS;
        }
        "save" | "browser" => save::run(cmd, &args[1..]),
        "doctor" if args.len() == 1 => save::doctor(),
        "check" | "repair" if matches!(&args[1..], [s] if s=="--help" || s=="-h") => {
            println!("{HELP}");
            return ExitCode::SUCCESS;
        }
        "check" | "repair" => inspect(&args[1..], cmd == "repair"),
        _ => Err(anyhow::anyhow!(
            "Unknown command. Run paper-clipper --help."
        )),
    };
    match result {
        Ok(value) => {
            if let Some(help) = value["help"].as_str() {
                print!("{help}");
                return ExitCode::SUCCESS;
            }
            println!("{value}");
            let status = if value["status"] == "attention" { 2 } else { 0 };
            ExitCode::from(value["exitCode"].as_u64().unwrap_or(status) as u8)
        }
        Err(err) => {
            let value = if matches!(cmd, "save" | "browser") {
                json!({"schemaVersion":1,"status":"failed","exitCode":1,"saved":false,"output":null,"error":err.to_string()})
            } else {
                json!({"status":"error","error":err.to_string()})
            };
            println!("{value}");
            ExitCode::FAILURE
        }
    }
}
