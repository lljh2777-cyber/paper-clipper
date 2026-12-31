//! Offline-only entry point for parity and performance tests. No production
//! option or environment variable can enable this loopback transport.
#![forbid(unsafe_code)]
use anyhow::{Result, bail, ensure};
use paper_archive::{
    download::{self, Engine, Request},
    local,
};
use serde_json::json;
use std::{env, fs};

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [port, cache, rest @ ..] = args.as_slice() else {
        bail!("Expected port and cache")
    };
    let port: u16 = port.parse()?;
    ensure!(port != 0, "Invalid port");
    if let [command, target] = rest
        && command == "--repair"
    {
        let path = env::current_dir()?.join(target);
        let report = paper_archive::repair::repair(&path, cache, Some(port))?;
        println!("{report}");
        if report["status"] == "attention" {
            std::process::exit(2);
        }
        return Ok(());
    }
    if rest.is_empty() {
        return download::serve(cache, Some(port));
    }
    let [plan] = rest else {
        bail!("Expected a local JSON plan")
    };
    let inputs: Vec<Vec<Request>> = serde_json::from_slice(&fs::read(plan)?)?;
    let runtime = download::runtime()?;
    let mut result = vec![];
    for paper in inputs {
        let mut engine = Engine::new(cache, Some(port))?;
        let mut files = vec![];
        for request in paper {
            let image = runtime
                .block_on(engine.fetch(request))
                .map_err(|e| anyhow::anyhow!(e.error))?;
            files.push(json!([
                image.content_type,
                image.bytes.len(),
                local::digest(&image.bytes)
            ]));
        }
        result.push(json!({"files":files,"stats":engine.stats}));
    }
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}
