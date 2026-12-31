use reqwest::{
    Url,
    dns::{Addrs, Name, Resolve, Resolving},
};
use std::{io, net::IpAddr};

// Match the CLI's public-address policy, including numeric IPv4 forms
// normalized by the URL parser. Never resolve a checked name a second time.
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => !matches!(
            v4.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        IpAddr::V6(v6) => {
            let [a, b, ..] = v6.segments();
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

pub(super) fn validate(mut url: Url) -> Option<Url> {
    let host = url.host_str()?.trim_matches(['[', ']']);
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || host.parse::<IpAddr>().is_ok_and(|ip| !public(ip))
    {
        return None;
    }
    url.set_fragment(None);
    Some(url)
}

pub(super) struct PublicDns;
impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if addresses.is_empty() || addresses.iter().any(|a| !public(a.ip())) {
                return Err(
                    io::Error::new(io::ErrorKind::PermissionDenied, "Disallowed address").into(),
                );
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validate_every_hop() {
        for value in [
            "file:///tmp/a",
            "https://u:p@example.org/",
            "http://0x7f000001/",
            "https://169.254.1.1",
            "http://100.64.0.1",
            "http://192.0.2.1",
            "http://[::ffff:8.8.8.8]",
            "http://[2001:db8::2]",
            "http://[3fff:100::1]",
            "http://[fc00::1]",
            "http://[::1]",
        ] {
            assert!(validate(Url::parse(value).unwrap()).is_none(), "{value}");
        }
        for value in [
            "https://example.org/a",
            "http://8.8.8.8",
            "https://[2606:4700::1111]",
        ] {
            assert!(validate(Url::parse(value).unwrap()).is_some());
        }
    }
}
