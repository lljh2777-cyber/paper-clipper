//! Orchestrate one paper. The Node worker owns the DOM and the existing
//! selection, quality and Vault gates. It never chooses the next operation.
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use paper_archive::local;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, Write},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
    time::SystemTime,
};

const LIMITATIONS: [&str; 3] = [
    "Content checks do not prove full-text completeness.",
    "Title matching is limited to the returned Crossref journal article and preprint candidates.",
    "Existing Vault notes are not overwritten or revalidated.",
];

fn timestamp() -> String {
    DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true)
}

struct Worker {
    child: Child,
    output: BufReader<ChildStdout>,
    details: Value,
}

impl Worker {
    fn start() -> Result<Self> {
        let root = super::checkout()?;
        let node = env::var_os("PAPER_CLIPPER_NODE").unwrap_or_else(|| "node".into());
        let mut cmd = Command::new(node);
        cmd.arg(root.join("rust/bridge.mjs"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        if env::var_os("PAPER_CLIPPER_IMAGE_ENGINE").is_none() {
            cmd.env("PAPER_CLIPPER_IMAGE_ENGINE", "auto");
        }
        let mut child = cmd
            .spawn()
            .context("Cannot start the Node converter. Check PAPER_CLIPPER_NODE.")?;
        let output = BufReader::new(
            child
                .stdout
                .take()
                .context("Cannot read converter output")?,
        );
        Ok(Self {
            child,
            output,
            details: Value::Null,
        })
    }

    fn call(&mut self, message: Value) -> Result<Value> {
        let input = self.child.stdin.as_mut().context("Converter stopped")?;
        writeln!(input, "{message}")?;
        let mut line = Vec::new();
        (&mut self.output)
            .take(64 * local::MIB)
            .read_until(b'\n', &mut line)?;
        ensure!(
            line.last() == Some(&b'\n'),
            "Missing or oversized converter response. Check the retained report before retrying."
        );
        let mut response: Value =
            serde_json::from_slice(&line).context("Invalid converter response")?;
        if response.get("error").is_some() {
            self.details = response;
            bail!(
                "{}",
                self.details["error"].as_str().unwrap_or("Converter failed")
            );
        }
        ensure!(response["result"].is_object(), "Invalid converter response");
        Ok(response["result"].take())
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

pub fn doctor() -> Result<Value> {
    let mut result = Worker::start()?.call(json!({"op":"doctor"}))?;
    result["cliVersion"] = json!(env!("CARGO_PKG_VERSION"));
    result["platform"] = json!(env::consts::OS);
    Ok(result)
}

fn initial(query: &str) -> Value {
    json!({"schemaVersion":1,"query":query,"startedAt":timestamp(),"status":"failed",
        "saved":false,"output":null,"limitations":LIMITATIONS})
}

fn explicit(input: &Value) -> Value {
    let mut resolution = input.clone();
    resolution["status"] = json!("resolved");
    resolution["reason"] = json!("explicit-identifier");
    resolution["provider"] = Value::Null;
    resolution["selected"] = json!({"doi":input["doi"],"url":input["url"],"title":null});
    resolution["candidates"] = json!([]);
    resolution["metadataVerified"] = json!(false);
    resolution
}

fn resolved(report: &mut Value) {
    report["status"] = json!("resolved");
    report["exitCode"] = json!(0);
    report["nextStep"] = json!("Resolution only: no article was fetched or saved.");
}

// Fast path for explicit DOI lookups. More complex argument combinations
// still go through the shared parser before resolving or touching the disk.
fn doi_lookup(args: &[String]) -> Option<Result<Value>> {
    let query = match args {
        [a, b] if a == "--resolve-only" => b,
        [a, b] if b == "--resolve-only" => a,
        _ => return None,
    };
    let raw = query.trim();
    let id = if raw.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("doi:")) {
        raw[4..].trim_start()
    } else {
        raw
    };
    // Percent escapes are meaningful only in resolver URLs. A literal DOI
    // can itself contain '%' or the three characters '%2F'.
    let doi = if id.starts_with("10.") {
        local::literal_doi(id).ok()?
    } else {
        let url = reqwest::Url::parse(id).ok()?;
        if !matches!(url.scheme(), "http" | "https")
            || !matches!(url.host_str(), Some("doi.org" | "dx.doi.org"))
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        local::literal_doi(&local::decoded(url.path().strip_prefix('/')?).ok()?).ok()?
    };
    Some((|| {
        ensure!(
            query.encode_utf16().count() <= 1000 && !query.bytes().any(|c| c < 32),
            "Invalid query length or control character."
        );
        const ESCAPE: &AsciiSet = &NON_ALPHANUMERIC
            .remove(b'-')
            .remove(b'_')
            .remove(b'.')
            .remove(b'!')
            .remove(b'~')
            .remove(b'*')
            .remove(b'\'')
            .remove(b'(')
            .remove(b')')
            .remove(b'/');
        let url = format!("https://doi.org/{}", utf8_percent_encode(&doi, ESCAPE));
        let mut report = initial(raw);
        report["resolution"] = explicit(&json!({"kind":"doi","query":raw,"doi":doi,"url":url}));
        resolved(&mut report);
        report["finishedAt"] = json!(timestamp());
        Ok(report)
    })())
}

fn report_file(output: &Value, report: &mut Value) -> Result<File> {
    let parent = Path::new(output.as_str().context("Missing output directory")?).join("_papers");
    if let Some(existing) = parent.ancestors().find(|path| path.exists()) {
        local::directory(existing)?;
    }
    fs::create_dir_all(&parent)?;
    local::directory(&parent)?;
    let mut random = [0u8; 6];
    getrandom::fill(&mut random).map_err(|_| anyhow::anyhow!("Cannot allocate run identifier"))?;
    let dir = parent.join(format!("run-{}", &local::digest(&random)[..12]));
    fs::create_dir(&dir)?;
    let path = dir.join("report.json");
    let file = File::create_new(&path)?;
    report["reportPath"] = json!(path);
    Ok(file)
}

fn persist(file: &mut Option<File>, report: &Value) -> Result<()> {
    if let Some(f) = file {
        f.rewind()?;
        f.set_len(0)?;
        writeln!(f, "{report:#}")?;
    }
    Ok(())
}

fn process(
    worker: &mut Worker,
    mode: &str,
    options: &Value,
    report: &mut Value,
    file: &mut Option<File>,
) -> Result<()> {
    let browser = mode == "browser";
    let resolve_only = options["resolveOnly"] == true;
    if !browser && !resolve_only {
        *file = Some(report_file(&options["outputDir"], report)?);
        report["status"] = json!("resolving");
        persist(file, report)?;
    }
    let input = &options["input"];
    let resolution = match input["kind"].as_str() {
        Some("doi" | "url") => explicit(input),
        Some("title") => worker.call(json!({"op":"resolve"}))?,
        _ => bail!("Unsupported paper query"),
    };
    report["resolution"] = resolution;
    if report["resolution"]["status"] != "resolved" {
        report["status"] = report["resolution"]["status"].clone();
        report["exitCode"] = json!(if report["status"] == "needs-selection" {
            3
        } else {
            1
        });
        report["nextStep"] = json!(
            "Ask the user to confirm a candidate DOI or provide a more complete title. Do not select by rank or invent a DOI."
        );
        return Ok(());
    }
    if resolve_only {
        resolved(report);
        return Ok(());
    }
    if browser {
        let capture = worker.call(json!({"op":"receive","resolution":report["resolution"]}))?;
        *file = Some(report_file(&capture["outputDir"], report)?);
        report["status"] = json!("resolving");
        persist(file, report)?;
    }
    worker.call(json!({"op":"plan","resolution":report["resolution"]}))?;
    report["status"] = json!("capturing");
    persist(file, report)?;
    let outcome = worker.call(json!({"op":"convert"}))?;
    ensure!(
        outcome["exitCode"].as_u64().is_some_and(|c| c <= 3) && outcome["status"].is_string(),
        "Unknown conversion result"
    );
    if let Value::Object(values) = outcome {
        report.as_object_mut().unwrap().extend(values);
    }
    let assets = &report["conversion"]["assets"];
    if assets["paused"] == true {
        if let Some(ms) = assets["retryAt"].as_i64().filter(|x| *x > 0) {
            let date = DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::<Utc>::MAX_UTC);
            report["retryAfter"] = json!(date.to_rfc3339_opts(SecondsFormat::Millis, true));
            report["code"] = json!("image-rate-limited");
        } else {
            report["code"] = json!("image-access-required");
        }
    }
    report["nextStep"] = json!(
        report["conversion"]["nextStep"]["message"]
            .as_str()
            .unwrap_or("Inspect the conversion report.")
    );
    Ok(())
}

pub(super) fn run(mode: &str, args: &[String]) -> Result<Value> {
    if mode == "save"
        && let Some(result) = doi_lookup(args)
    {
        return result;
    }
    let mut worker = Worker::start()?;
    let options = worker.call(json!({"op":"prepare","mode":mode,"args":args}))?;
    if options.get("help").is_some() {
        return Ok(options);
    }
    let mut report = initial(local::text(&options["input"], "query")?);
    let mut file = None;
    if let Err(err) = process(&mut worker, mode, &options, &mut report, &mut file) {
        report["status"] = json!("failed");
        report["exitCode"] = json!(1);
        report["error"] = json!(err.to_string());
        for key in ["code", "retryAfter"] {
            if let Some(value) = worker.details.get(key) {
                report[key] = value.clone();
            }
        }
        report["nextStep"] = json!(
            "Inspect the error; no successful save is claimed. Resolve access, metadata or path problems before retrying."
        );
    }
    report["finishedAt"] = json!(timestamp());
    persist(&mut file, &report)?;
    Ok(report)
}
