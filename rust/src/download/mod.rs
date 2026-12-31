//! One worker per paper. Publisher selection, the paper-wide byte budget and
//! file creation remain with the existing caller. Only transport state lives here.
mod body;
mod cache;
mod net;

use crate::{images, local};
use anyhow::{Result, ensure};
use body::{Body, field};
use cache::Cache;
use reqwest::{Client, Url, header::*};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const FILE_LIMIT: usize = 20 * 1024 * 1024;
const BACKOFF: [u64; 2] = [300, 900];
const MAX_WAIT: u64 = 10_000;
const MAX_TIME: u64 = 9_007_199_254_740_991;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn retry_delay(raw: &str, clock: u64) -> Option<u64> {
    if !raw.is_empty() && raw.bytes().all(|v| v.is_ascii_digit()) {
        return Some(
            raw.parse::<u64>()
                .unwrap_or(u64::MAX)
                .saturating_mul(1000)
                .min(MAX_TIME - clock),
        );
    }
    let date = httpdate::parse_http_date(raw).ok()?;
    Some(
        (date
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64)
            .saturating_sub(clock),
    )
}

fn extension(mime: &str, tiff: bool) -> Option<&'static str> {
    if tiff {
        return (mime == "image/tiff").then_some("tif");
    }
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        _ => None,
    }
}

fn valid_image(mime: &str, tiff: bool, bytes: &[u8]) -> bool {
    extension(mime, tiff).is_some_and(|ext| images::matches_format(ext, bytes))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub(crate) url: String,
    pub(crate) max_bytes: usize,
    pub(crate) timeout: u64,
    pub(crate) tiff: bool,
    // The caller computes the shared, privacy-filtered key. No source URLs
    // or redirect locations are written to the cache.
    pub(crate) cache_key: Option<String>,
    pub(crate) expected_hash: Option<String>,
}

pub struct Image {
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub final_url: String,
    pub cached: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub error: String,
    status: Option<u16>,
    paused: bool,
    retry_at: Option<u64>,
    #[serde(skip)]
    retryable: bool,
}

impl Failure {
    fn stop(message: &str) -> Self {
        Self {
            error: message.into(),
            status: None,
            paused: false,
            retry_at: None,
            retryable: false,
        }
    }
    fn retry(message: &str) -> Self {
        Self {
            retryable: true,
            ..Self::stop(message)
        }
    }
    fn http(status: u16) -> Self {
        Self {
            status: Some(status),
            retryable: matches!(status, 408 | 429 | 500..=599),
            ..Self::stop(&format!("Image HTTP {status}."))
        }
    }
}

#[derive(Default, Serialize)]
pub struct Stats {
    requests: usize,
    retries: usize,
    hits: usize,
    paused: usize,
}

#[derive(Default)]
struct Lane {
    next: Option<Instant>,
    until: u64,
    paused: Option<Failure>,
}

impl Lane {
    async fn start(&mut self, stats: &mut Stats, attempt: usize) -> Result<(), Failure> {
        if let Some(error) = &self.paused {
            return Err(error.clone());
        }
        let wait = self.until.saturating_sub(now());
        if wait > MAX_WAIT {
            let error = Failure {
                paused: true,
                retry_at: Some(self.until),
                ..Failure::http(429)
            };
            stats.paused += 1;
            self.paused = Some(error.clone());
            return Err(error);
        }
        let gap = self
            .next
            .map(|t| t.saturating_duration_since(Instant::now()))
            .unwrap_or_default();
        let delay = gap.max(Duration::from_millis(wait));
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        self.next = Some(Instant::now() + Duration::from_millis(500));
        stats.requests += 1;
        if attempt > 0 {
            stats.retries += 1;
        }
        Ok(())
    }
}

fn access_challenge(status: u16, headers: &HeaderMap) -> bool {
    let mime = field(headers, CONTENT_TYPE)
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    status == 401
        || headers
            .get("cf-mitigated")
            .is_some_and(|v| v == "challenge")
        || matches!(status, 200 | 403)
            && matches!(mime.as_str(), "text/html" | "application/xhtml+xml")
}

pub struct Engine {
    client: Client,
    cache: Option<Cache>,
    lanes: HashMap<String, Lane>,
    pub stats: Stats,
    replay: Option<u16>,
}

impl Engine {
    pub fn new(cache: &str, replay: Option<u16>) -> Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .dns_resolver(Arc::new(net::PublicDns))
            .pool_max_idle_per_host(0)
            .build()?;
        let cache = if cache == "off" || cache.is_empty() {
            None
        } else {
            Cache::load(cache).ok()
        };
        Ok(Self {
            client,
            cache,
            lanes: HashMap::new(),
            stats: Stats::default(),
            replay,
        })
    }

    pub async fn fetch(&mut self, request: Request) -> Result<Image, Failure> {
        let invalid = || Failure::stop("Invalid or private image URL.");
        let mut url = Url::parse(&request.url)
            .ok()
            .and_then(net::validate)
            .ok_or_else(invalid)?;
        if !(1..=FILE_LIMIT).contains(&request.max_bytes)
            || !(1..=30_000).contains(&request.timeout)
        {
            return Err(Failure::stop("Invalid image limits."));
        }
        let key = request.cache_key.as_deref().filter(|key| {
            local::valid_hash(key)
                && url.scheme() == "https"
                && url.port().is_none()
                && (url.query().is_none() || url.host_str() == Some("journals.plos.org"))
        });
        if let (Some(cache), Some(key)) = (&self.cache, key)
            && let Some(image) = cache.read(&request, key)
        {
            self.stats.hits += 1;
            return Ok(image);
        }

        let mut lifetime = u64::MAX;
        for _ in 0..=5 {
            let origin = url.origin().ascii_serialization();
            let lane = self.lanes.entry(origin.clone()).or_insert_with(|| Lane {
                until: self
                    .cache
                    .as_ref()
                    .and_then(|c| c.cooldown(&origin))
                    .unwrap_or(0),
                ..Lane::default()
            });
            let mut body = Body::default();
            let mut attempt = 0;
            // Only the offline example supplies a port. Its requests can only
            // reach a loopback fixture, including on every redirect.
            let target = match self.replay {
                Some(port) => format!(
                    "http://127.0.0.1:{port}/{}",
                    local::digest(url.as_str().as_bytes())
                ),
                None => url.to_string(),
            };
            loop {
                lane.start(&mut self.stats, attempt).await?;
                let req = self
                    .client
                    .get(&target)
                    .timeout(Duration::from_millis(request.timeout))
                    .header(ACCEPT_ENCODING, "identity")
                    .header(
                        ACCEPT,
                        if request.tiff {
                            "image/tiff"
                        } else {
                            "image/png,image/jpeg,image/gif,image/webp,image/avif"
                        },
                    );
                let mut limited = None;
                let mut challenge = false;
                let result = match body.request(req).send().await {
                    Err(_) => Err(Failure::retry("Image request failed or timed out.")),
                    Ok(response) => {
                        let status = response.status().as_u16();
                        let headers = response.headers();
                        lifetime = lifetime.min(cache::lifetime(headers));
                        if matches!(status, 301 | 302 | 303 | 307 | 308)
                            && headers.contains_key(LOCATION)
                        {
                            let location = field(headers, LOCATION);
                            if location.is_empty() {
                                return Err(invalid());
                            }
                            url = url
                                .join(location)
                                .ok()
                                .and_then(net::validate)
                                .ok_or_else(invalid)?;
                            break;
                        }
                        challenge = access_challenge(status, headers);
                        if status == 429 || status == 503 && headers.contains_key(RETRY_AFTER) {
                            limited = Some(
                                retry_delay(field(headers, RETRY_AFTER), now())
                                    .unwrap_or(2000 << attempt),
                            );
                        }
                        if challenge {
                            Err(Failure::http(status))
                        } else {
                            body.read(response, request.max_bytes, request.tiff).await
                        }
                    }
                };
                let mut error = match result {
                    Ok((mime, bytes)) => {
                        if !valid_image(&mime, request.tiff, &bytes) {
                            return Err(Failure::stop(
                                "Image bytes do not match the declared image type.",
                            ));
                        }
                        if lifetime > 0
                            && request.expected_hash.is_none()
                            && let (Some(cache), Some(key)) = (&mut self.cache, key)
                        {
                            let _ = cache.put(key, now() + lifetime, &mime, &bytes);
                        }
                        return Ok(Image {
                            bytes,
                            content_type: mime,
                            final_url: url.to_string(),
                            cached: false,
                        });
                    }
                    Err(err) => err,
                };
                let retry = error.retryable && request.timeout >= 500 && attempt < BACKOFF.len();
                let backoff = BACKOFF[attempt.min(BACKOFF.len() - 1)];
                if let Some(delay) = limited {
                    lane.until = (now() + delay.max(backoff)).min(MAX_TIME);
                    error.retry_at = Some(lane.until);
                    if let Some(cache) = &mut self.cache {
                        let _ = cache.put(&local::digest(origin.as_bytes()), lane.until, "", &[]);
                    }
                }
                if challenge || limited.is_some_and(|delay| !retry || delay > MAX_WAIT) {
                    self.stats.paused += 1;
                    error.paused = true;
                    lane.paused = Some(error.clone());
                    return Err(error);
                }
                if !retry {
                    return Err(error);
                }
                let next = Instant::now() + Duration::from_millis(backoff);
                lane.next = Some(lane.next.unwrap().max(next));
                attempt += 1;
            }
        }
        Err(Failure::stop("Image exceeded the redirect limit."))
    }
}

pub fn runtime() -> Result<tokio::runtime::Runtime> {
    Ok(tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?)
}

// One JSON line in, one JSON header line followed by exactly size raw bytes
// out. Never put signed URLs in process arguments or diagnostics.
pub fn serve(cache: &str, replay: Option<u16>) -> Result<()> {
    let runtime = runtime()?;
    let mut engine = Engine::new(cache, replay)?;
    let mut stdin = io::stdin().lock();
    let mut out = io::stdout().lock();
    let mut line = String::new();
    loop {
        line.clear();
        if (&mut stdin).take(65536).read_line(&mut line)? == 0 {
            break;
        }
        ensure!(line.ends_with('\n'), "Invalid worker frame");
        let request: Request = serde_json::from_str(&line)?;
        let (mut meta, bytes) = match runtime.block_on(engine.fetch(request)) {
            Ok(image) => (
                json!({"contentType":image.content_type,"finalUrl":image.final_url,
                "cached":image.cached,"size":image.bytes.len()}),
                image.bytes,
            ),
            Err(error) => (serde_json::to_value(error)?, Vec::new()),
        };
        meta["stats"] = serde_json::to_value(&engine.stats)?;
        writeln!(out, "{meta}")?;
        out.write_all(&bytes)?;
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_after_seconds_date_and_overflow() {
        assert_eq!(retry_delay("15", 123), Some(15000));
        assert_eq!(
            retry_delay("Thu, 01 Jan 1970 00:00:07 GMT", 1000),
            Some(6000)
        );
        assert_eq!(retry_delay("-1", 0), None);
        assert_eq!(
            retry_delay("9999999999999999999999", 900),
            Some(MAX_TIME - 900)
        );
    }

    #[test]
    fn cache_directives() {
        let mut headers = HeaderMap::new();
        headers.insert(AGE, HeaderValue::from_static("8"));
        headers.append(CACHE_CONTROL, HeaderValue::from_static("max-age=10"));
        assert_eq!(cache::lifetime(&headers), 2000);
        headers.append(CACHE_CONTROL, HeaderValue::from_static("private"));
        assert_eq!(cache::lifetime(&headers), 0);
    }
}
