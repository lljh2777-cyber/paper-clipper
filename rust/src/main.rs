#![forbid(unsafe_code)]

mod bundle;
mod check;
use paper_archive::{download, images, local};

use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::{env, path::PathBuf, process::ExitCode};

const HELP: &str = "paper-archive — Paper Clipper archives
  paper-archive check   <paper.md | directory> [--json]
  paper-archive check   <directory> <directory> ...
  paper-archive find    <library> <DOI>
  paper-archive archive <Chrome directory> <library>
  paper-archive zip     <Chrome directory> <new.zip>
  paper-archive images  <cache directory | off>  (internal image worker)

Results are JSON. Exit codes: 0 success or duplicate, 2 attention, 1 error.";

fn path(raw: &str) -> Result<PathBuf> {
    if raw.is_empty() {
        bail!("Empty path");
    }
    Ok(env::current_dir()?.join(raw))
}

fn run(args: &[String]) -> Result<Value> {
    match args {
        [cmd, input] if cmd == "check" => check::check(&path(input)?),
        [cmd, input, opt] if cmd == "check" && opt == "--json" => check::check(&path(input)?),
        [cmd, inputs @ ..] if cmd == "check" && inputs.len() > 1 => {
            let reports = inputs
                .iter()
                .map(|input| check::check(&path(input)?))
                .collect::<Result<Vec<_>>>()?;
            Ok(Value::Array(reports))
        }
        [cmd, lib, id] if cmd == "find" => {
            let doi = local::doi(id)?;
            let hits = bundle::matches(&path(lib)?, &doi)?;
            Ok(
                json!({"doi":doi, "matches":hits, "status":if hits.is_empty() {"not-found"}else{"duplicate"}}),
            )
        }
        [cmd, input, target] if cmd == "archive" => {
            bundle::Bundle::open(&path(input)?)?.archive(&path(target)?)
        }
        [cmd, input, target] if cmd == "zip" => {
            bundle::Bundle::open(&path(input)?)?.zip(&path(target)?)
        }
        _ => bail!("{HELP}"),
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "--help" | "-h") {
        println!("{HELP}");
        return ExitCode::SUCCESS;
    }
    if let [command, cache] = args.as_slice()
        && command == "images"
    {
        return if download::serve(cache, None).is_ok() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    match run(&args) {
        Ok(value) => {
            println!("{value}");
            let attention = |report: &Value| report["status"] == "attention";
            if value.as_array().map_or_else(
                || attention(&value),
                |reports| reports.iter().any(attention),
            ) {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            }
        }
        Err(e) => {
            println!("{}", json!({"status":"error","error":format!("{e:#}")}));
            ExitCode::FAILURE
        }
    }
}
