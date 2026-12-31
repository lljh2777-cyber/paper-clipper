//! Native equivalent of the recovery allowlist in image-sources.mjs.
//! Saved reports are untrusted. A redirect destination is never a recovery URL.
use regex::Regex;
use reqwest::Url;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

macro_rules! pattern {
    ($s:literal) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new($s).unwrap());
        &*RE
    }};
}

fn https(value: &Value, limit: usize) -> Option<Url> {
    let mut u = Url::parse(value.as_str()?).ok()?;
    u.set_fragment(None);
    (u.scheme() == "https"
        && u.port().is_none()
        && u.username().is_empty()
        && u.password().is_none()
        && u.as_str().len() <= limit)
        .then_some(u)
}

fn copernicus(page: &Url) -> Option<String> {
    let host = page.host_str()?;
    if !pattern!(r"^[a-z][a-z0-9-]*\.copernicus\.org$").is_match(host) {
        return None;
    }
    let c =
        pattern!(r"^(/articles/([0-9]+)/([0-9]+)/([0-9]{4})/)([^/]*)$").captures(page.path())?;
    let name = format!("{}-{}-{}-{}", host.split('.').next()?, &c[2], &c[3], &c[4]);
    (c[5].is_empty() || c[5] == format!("{name}.html")).then(|| format!("{}{name}-", &c[1]))
}

fn source(value: &Value) -> Option<Url> {
    let mut page = https(value, 1500)?;
    let host = page.host_str()?;
    if host == "journals.plos.org" {
        let id = page.query_pairs().find(|(k, _)| k == "id")?.1.into_owned();
        if !pattern!(r"^/plos[a-z]+/article$").is_match(page.path())
            || !pattern!(r"^10\.1371/journal\.[a-z]+\.[0-9]+$").is_match(&id)
        {
            return None;
        }
        page.set_query(Some(&format!("id={id}")));
    } else {
        let supported = matches!(
            host.strip_prefix("www.").unwrap_or(host),
            "frontiersin.org"
                | "sciencedirect.com"
                | "science.org"
                | "cell.com"
                | "nature.com"
                | "link.springer.com"
                | "biorxiv.org"
                | "medrxiv.org"
        ) || host == "pmc.ncbi.nlm.nih.gov"
            || pattern!(r"^(?:[a-z0-9-]+\.)?onlinelibrary\.wiley\.com$").is_match(host)
            || copernicus(&page).is_some();
        if !supported {
            return None;
        }
        page.set_query(None);
    }
    Some(page)
}

fn plos(page: &Url, url: &Url, name: &str, tiff: bool) -> Option<()> {
    if page.origin() != url.origin() || url.path() != format!("{}/figure/image", page.path()) {
        return None;
    }
    let (mut id, mut size, mut download) = (None, None, false);
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "id" if id.is_none() => id = Some(v),
            "size" if size.is_none() => size = Some(v),
            "download" if !download && v.is_empty() => download = true,
            _ => return None,
        }
    }
    let id = id?;
    let n = id
        .strip_prefix(page.query()?.strip_prefix("id=")?)?
        .strip_prefix(".g")?;
    let size = size?;
    if !n.bytes().all(|b| b.is_ascii_digit())
        || !matches!(size.as_ref(), "inline" | "medium" | "large" | "original")
        || (size == "original") != tiff
        || download != matches!(size.as_ref(), "large" | "original")
    {
        return None;
    }
    (name.split('.').next()? == format!("Fig-{}", n.parse::<u64>().ok()?)).then_some(())
}

fn allowed(page: &Url, url: &Url, file: &str, tiff: bool) -> Option<()> {
    let host = page.host_str()?;
    let short = host.strip_prefix("www.").unwrap_or(host);
    let path = url.path();
    let same = page.origin() == url.origin();
    if host == "journals.plos.org" {
        return plos(page, url, file, tiff);
    }
    if url.query().is_some_and(|q| !q.is_empty())
        || tiff != pattern!(r"(?i)\.tiff?$").is_match(path)
    {
        return None;
    }
    if let Some(prefix) = copernicus(page) {
        let c = pattern!(r"^([ft])([0-9]{2,5})(?:-(?:thumb|web))?\.png$")
            .captures(path.strip_prefix(&prefix)?)?;
        let kind = if &c[1] == "f" { "Fig" } else { "Table" };
        let n = c[2].parse::<u32>().ok()?;
        return (same && n > 0 && file == format!("{kind}-{n}.png")).then_some(());
    }
    if !tiff {
        let ok = match short {
            "biorxiv.org" | "medrxiv.org" => {
                let figure = pattern!(
                    r"^/content/(?:bio|med)rxiv/early/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9.]+/F[0-9]+\.(?:medium\.gif|large\.jpg)$"
                );
                same && figure.is_match(path)
            }
            "cell.com" => {
                let asset = pattern!(
                    r"(?i)^/cms/.+/asset/[^/]+/main\.assets/[a-z0-9_]+\.(jpe?g|png|webp)$"
                );
                same && asset.is_match(path)
            }
            "nature.com" | "link.springer.com" => {
                let media = pattern!(
                    r"(?i)^/(?:full|lw[0-9]+|m[0-9]+)/springer-static/(?:image|esm)/.+/MediaObjects/[^/]+\.(png|jpe?g|webp)$"
                );
                host != "www.link.springer.com"
                    && url.host_str()? == "media.springernature.com"
                    && media.is_match(path)
            }
            _ => false,
        };
        if ok {
            return Some(());
        }
    }
    let name = path.rsplit('/').next()?;
    if !name.is_ascii()
        || !pattern!(r"(?i)^[a-z0-9][a-z0-9_.-]*\.(?:jpe?g|png|webp|gif|avif|tiff?)$")
            .is_match(name)
    {
        return None;
    }
    let valid = match short {
        "frontiersin.org" => {
            let a =
                pattern!(r"(?i)/articles/10\.3389/[^/]*\.([0-9]+)(?:/|$)").captures(page.path())?;
            let b = pattern!(r"(?i)^/files/Articles/([0-9]+)/xml-images/[^/]+-g[0-9]+\.\w+$")
                .captures(path)?;
            same && a[1] == b[1]
        }
        "sciencedirect.com" => {
            let c =
                pattern!(r"(?i)/article/(?:abs/)?pii/([a-z0-9]+)(?:/|$)").captures(page.path())?;
            let stem = pattern!(r"(?i)[._-](?:lrg|large|small|thumb|full|medium|hires|sml|[sm])$")
                .replace(name.rsplit_once('.')?.0, "");
            url.host_str()? == "ars.els-cdn.com"
                && path == format!("/content/image/{name}")
                && stem.starts_with(&format!("1-s2.0-{}-", &c[1]))
                && pattern!(r"(?i)-(?:gr|fig|fx|ga)[0-9]+[a-z]?$").is_match(&stem)
        }
        "pmc.ncbi.nlm.nih.gov" => {
            let c = pattern!(r"^/articles/(PMC[0-9]+)(?:/|$)").captures(page.path())?;
            same && path == format!("/articles/{}/bin/{name}", &c[1])
                || url.host_str()? == "cdn.ncbi.nlm.nih.gov"
                    && pattern!(r"(?i)^/pmc/blobs/[a-z0-9]+/[a-z0-9]+/[^/]+$").is_match(path)
        }
        "science.org" => cms(page, path, same)?,
        _ if host.ends_with("onlinelibrary.wiley.com") => cms(page, path, same)?,
        _ => false,
    };
    valid.then_some(())
}

fn cms(page: &Url, path: &str, same: bool) -> Option<bool> {
    let c = pattern!(r"(?i)/doi/(?:full/|epdf/|abs/)?(10\.[0-9]+/[^/]+)").captures(page.path())?;
    Some(
        same && (pattern!(r"(?i)^/cms/asset/[a-z0-9-]+/[^/]+$").is_match(path)
            || path.starts_with(&format!("/cms/{}/asset/", &c[1]))
            || path.starts_with(&format!("/doi/{}/images/", &c[1]))),
    )
}

pub(super) fn enrich(
    report: &mut Value,
    manifest: &Value,
    sidecar: Option<&Value>,
    links: &[String],
) {
    let recovery = sidecar
        .map(|s| &s["recovery"])
        .filter(|r| r["urls"].is_object());
    let page = source(recovery.map_or(&manifest["source"], |r| &r["source"]));
    let mut repairable = Vec::new();
    let refs: HashSet<_> = links.iter().map(String::as_str).collect();
    let paired: HashSet<_> = manifest["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["kind"] == "display")
        .filter_map(|f| f["path"].as_str())
        .filter(|path| refs.contains(path))
        .filter_map(|path| path.rsplit_once('.').map(|p| p.0))
        .collect();
    if let Some(page) = page {
        report["source"] = json!(page.as_str());
        for (i, record) in report["files"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
        {
            let path = record["path"].as_str().unwrap();
            let raw = recovery.map_or(&manifest["files"][i]["url"], |r| &r["urls"][path]);
            let Some(url) = https(raw, 2000) else {
                continue;
            };
            let tiff = record["kind"] == "tiff";
            if allowed(&page, &url, path.rsplit('/').next().unwrap(), tiff).is_none() {
                continue;
            }
            if record["state"] == "missing"
                && (if tiff {
                    paired.contains(path.rsplit_once('.').unwrap().0)
                } else {
                    refs.contains(path)
                })
            {
                repairable.push(path.to_owned());
            }
            record["url"] = json!(url.as_str());
        }
    }
    report["repairable"] = json!(repairable);
}
