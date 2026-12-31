use super::{Failure, extension};
use reqwest::{RequestBuilder, Response, header::*};

#[derive(Default)]
pub(super) struct Body {
    bytes: Vec<u8>,
    total: Option<usize>,
    tag: Option<String>,
    mime: String,
}

fn strong(tag: &str) -> bool {
    (3..=258).contains(&tag.len())
        && tag.starts_with('"')
        && tag.ends_with('"')
        && tag.as_bytes()[1..tag.len() - 1]
            .iter()
            .all(|c| c.is_ascii_graphic() && *c != b'"')
}

pub(super) fn field(headers: &HeaderMap, name: HeaderName) -> &str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
}

impl Body {
    fn resumable(&self) -> bool {
        self.tag.is_some()
            && !self.bytes.is_empty()
            && self.total.is_some_and(|n| self.bytes.len() < n)
    }

    pub(super) fn request(&self, req: RequestBuilder) -> RequestBuilder {
        if self.resumable() {
            req.header(RANGE, format!("bytes={}-", self.bytes.len()))
                .header(IF_RANGE, self.tag.as_ref().unwrap())
        } else {
            req
        }
    }

    fn reset(&mut self) -> Failure {
        *self = Self::default();
        Failure::retry("Inconsistent image range.")
    }

    pub(super) async fn read(
        &mut self,
        mut response: Response,
        limit: usize,
        tiff: bool,
    ) -> Result<(String, Vec<u8>), Failure> {
        let status = response.status().as_u16();
        if status == 416 && self.resumable() {
            return Err(self.reset());
        }
        if status != 200 && (status != 206 || !self.resumable()) {
            return Err(Failure::http(status));
        }
        let headers = response.headers();
        let mime = field(headers, CONTENT_TYPE)
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let len = field(headers, CONTENT_LENGTH).parse::<usize>().ok();
        let tag = field(headers, ETAG);
        let encoded = headers.contains_key(CONTENT_ENCODING)
            && !field(headers, CONTENT_ENCODING).eq_ignore_ascii_case("identity");
        if status == 206 {
            let start = self.bytes.len();
            let total = self.total.unwrap();
            let expected = format!("bytes {start}-{}/{total}", total - 1);
            if encoded
                || self.tag.as_deref() != Some(tag)
                || self.mime != mime
                || !field(headers, CONTENT_RANGE).eq_ignore_ascii_case(&expected)
                || len.is_some_and(|len| len != total - start)
            {
                return Err(self.reset());
            }
        } else {
            // A full replacement (including a changed ETag) discards the prefix.
            if encoded || extension(&mime, tiff).is_none() {
                return Err(Failure::stop("Unsupported image Content-Type or encoding."));
            }
            if len.is_some_and(|size| size > limit) {
                return Err(Failure::stop("Image exceeds the byte limit."));
            }
            let resume = len.is_some()
                && field(headers, ACCEPT_RANGES).eq_ignore_ascii_case("bytes")
                && strong(tag);
            *self = Self {
                bytes: Vec::with_capacity(len.unwrap_or(0)),
                total: len,
                mime,
                tag: resume.then(|| tag.to_owned()),
            };
        }
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| Failure::retry("Incomplete image response."))?
        {
            let end = self.bytes.len() + chunk.len();
            if end > limit {
                return Err(Failure::stop("Image exceeds the byte limit."));
            }
            if self.total.is_some_and(|n| end > n) {
                return Err(self.reset());
            }
            self.bytes.extend_from_slice(&chunk);
        }
        if self.total.is_some_and(|n| self.bytes.len() != n) {
            return Err(Failure::retry("Incomplete image response."));
        }
        Ok((
            std::mem::take(&mut self.mime),
            std::mem::take(&mut self.bytes),
        ))
    }
}
