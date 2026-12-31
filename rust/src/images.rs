use crate::local::decoded;
use anyhow::{Result, ensure};
use regex::Regex;
use std::sync::LazyLock;

pub fn image_path(raw: &str) -> Result<(String, &str)> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:(?:Extended-)?(?:Fig|Table)-S?[0-9]+[a-z]?(?:-[0-9]+)?|image-[0-9]+)\.(?:png|jpg|gif|webp|avif|tif)$"
    ).unwrap()
    });
    static FOLDER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^[^\\/:*?"<>|\x00-\x1f]{1,60}\.assets-[a-zA-Z0-9_-]{6}$"#).unwrap()
    });
    ensure!(raw.encode_utf16().count() <= 400, "Image path too long");
    let (dir, name) = raw
        .split_once('/')
        .ok_or_else(|| anyhow::anyhow!("Invalid image path"))?;
    let dir = decoded(dir)?;
    ensure!(
        (dir == "images" || FOLDER.is_match(&dir)) && NAME.is_match(name),
        "Invalid image path"
    );
    Ok((dir, name))
}

fn tiff(data: &[u8]) -> bool {
    if data.len() < 14 {
        return false;
    }
    let (short, long) = match &data[..4] {
        b"II*\0" => (
            u16::from_le_bytes as fn([u8; 2]) -> u16,
            u32::from_le_bytes as fn([u8; 4]) -> u32,
        ),
        b"MM\0*" => (
            u16::from_be_bytes as fn([u8; 2]) -> u16,
            u32::from_be_bytes as fn([u8; 4]) -> u32,
        ),
        _ => return false,
    };
    let offset = long(data[4..8].try_into().unwrap()) as usize;
    if offset < 8 || offset > data.len() - 6 {
        return false;
    }
    let count = short([data[offset], data[offset + 1]]) as usize;
    count > 0 && count <= (data.len() - offset - 6) / 12
}

pub fn matches_format(name: &str, data: &[u8]) -> bool {
    match name.rsplit('.').next() {
        Some("png") => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        Some("jpg") => data.len() >= 4 && data.starts_with(&[255, 216, 255]),
        Some("gif") => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
        Some("webp") => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
        Some("avif") => {
            data.get(4..8) == Some(b"ftyp")
                && data[8..data.len().min(32)]
                    .windows(4)
                    .any(|brand| matches!(brand, b"avif" | b"avis"))
        }
        Some("tif") => tiff(data),
        _ => false,
    }
}

// Keep the same measured formats as the TS report. Other formats are still hashed.
pub fn dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 24 {
        return None;
    }
    if data.starts_with(b"\x89PNG") && &data[12..16] == b"IHDR" {
        return Some((
            u32::from_be_bytes(data[16..20].try_into().ok()?),
            u32::from_be_bytes(data[20..24].try_into().ok()?),
        ));
    }
    if data.starts_with(&[255, 216]) {
        let short = |i: usize| u16::from_be_bytes([data[i], data[i + 1]]) as u32;
        let mut i = 2;
        while i + 9 < data.len() && data[i] == 255 {
            let marker = data[i + 1];
            let size = short(i + 2) as usize;
            if (0xc0..=0xc3).contains(&marker) {
                return Some((short(i + 7), short(i + 5)));
            }
            if size < 2 || marker == 0xda {
                break;
            }
            i += 2 + size;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_reject_extra_components_and_encoded_separators() {
        assert!(image_path("images/Extended-Fig-S2a-1.jpg").is_ok());
        assert!(image_path("a%20b.assets-abc123/Table-12.png").is_ok());
        for path in [
            "../Fig-1.png",
            "images/../Fig-1.png",
            "%2e%2e%2f.images.assets-123456/Fig-1.jpg",
            "images/a.svg",
            "images/a:stream",
        ] {
            assert!(image_path(path).is_err());
        }
    }
    #[test]
    fn rejects_invalid_files_and_truncated_directories() {
        assert!(!matches_format("Fig-1.png", b"<html>"));
        let mut data = [0u8; 26];
        data[..10].copy_from_slice(b"II*\0\x08\0\0\0\x01\0");
        assert!(tiff(&data));
        assert!(!tiff(&data[..25]));
        data[..10].copy_from_slice(b"MM\0*\0\0\0\x08\0\x01");
        assert!(tiff(&data));
        data[4..8].fill(255);
        assert!(!tiff(&data));
    }
}
