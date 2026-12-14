/// Pure-Rust subtitle text decoder and double-encoded UTF-8 mojibake repair.
/// Used by `/subtitle` (for MPV external subtitles) and embedded subtitle extraction
/// so Bengali and other non-Latin subtitles decode cleanly across all desktop engines.

fn char_to_win1252_byte(c: char) -> Option<u8> {
    let cp = c as u32;
    if cp <= 0xFF {
        return Some(cp as u8);
    }
    match cp {
        0x20AC => Some(0x80), // €
        0x201A => Some(0x82), // ‚
        0x0192 => Some(0x83), // ƒ
        0x201E => Some(0x84), // „
        0x2026 => Some(0x85), // …
        0x2020 => Some(0x86), // †
        0x2021 => Some(0x87), // ‡
        0x02C6 => Some(0x88), // ˆ
        0x2030 => Some(0x89), // ‰
        0x0160 => Some(0x8A), // Š
        0x2039 => Some(0x8B), // ‹
        0x0152 => Some(0x8C), // Œ
        0x017D => Some(0x8E), // Ž
        0x2018 => Some(0x91), // ‘
        0x2019 => Some(0x92), // ’
        0x201C => Some(0x93), // “
        0x201D => Some(0x94), // ”
        0x2022 => Some(0x95), // •
        0x2013 => Some(0x96), // –
        0x2014 => Some(0x97), // —
        0x02DC => Some(0x98), // ˜
        0x2122 => Some(0x99), // ™
        0x0161 => Some(0x9A), // š
        0x203A => Some(0x9B), // ›
        0x0153 => Some(0x9C), // œ
        0x017E => Some(0x9E), // ž
        0x0178 => Some(0x9F), // Ÿ
        _ => None,
    }
}

fn win1252_byte_to_char(b: u8) -> char {
    match b {
        0x80 => '\u{20AC}',
        0x82 => '\u{201A}',
        0x83 => '\u{0192}',
        0x84 => '\u{201E}',
        0x85 => '\u{2026}',
        0x86 => '\u{2020}',
        0x87 => '\u{2021}',
        0x88 => '\u{02C6}',
        0x89 => '\u{2030}',
        0x8A => '\u{0160}',
        0x8B => '\u{2039}',
        0x8C => '\u{0152}',
        0x8E => '\u{017D}',
        0x91 => '\u{2018}',
        0x92 => '\u{2019}',
        0x93 => '\u{201C}',
        0x94 => '\u{201D}',
        0x95 => '\u{2022}',
        0x96 => '\u{2013}',
        0x97 => '\u{2014}',
        0x98 => '\u{02DC}',
        0x99 => '\u{2122}',
        0x9A => '\u{0161}',
        0x9B => '\u{203A}',
        0x9C => '\u{0153}',
        0x9E => '\u{017E}',
        0x9F => '\u{0178}',
        _ => b as char,
    }
}

pub fn repair_mojibake(text: &str) -> String {
    if text.is_ascii() {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len());
    let mut first_line = true;

    for line in text.split('\n') {
        if !first_line {
            out.push('\n');
        }
        first_line = false;

        if line.is_ascii() {
            out.push_str(line);
            continue;
        }

        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if char_to_win1252_byte(chars[i]).is_none() {
                out.push(chars[i]);
                i += 1;
                continue;
            }

            let start = i;
            let mut has_high = false;
            while i < chars.len() && char_to_win1252_byte(chars[i]).is_some() {
                if (chars[i] as u32) >= 0x80 {
                    has_high = true;
                }
                i += 1;
            }

            if !has_high {
                for &c in &chars[start..i] {
                    out.push(c);
                }
                continue;
            }

            let mut bytes = Vec::with_capacity(i - start);
            for &c in &chars[start..i] {
                if let Some(b) = char_to_win1252_byte(c) {
                    bytes.push(b);
                }
            }

            match std::str::from_utf8(&bytes) {
                Ok(decoded) if decoded.chars().count() < (i - start) && !decoded.contains('\u{FFFD}') => {
                    out.push_str(decoded);
                }
                _ => {
                    for &c in &chars[start..i] {
                        out.push(c);
                    }
                }
            }
        }
    }

    out
}

fn decode_utf16_le(bytes: &[u8]) -> String {
    let u16s: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&u16s)
        .trim_start_matches('\u{FEFF}')
        .to_string()
}

fn decode_utf16_be(bytes: &[u8]) -> String {
    let u16s: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&u16s)
        .trim_start_matches('\u{FEFF}')
        .to_string()
}

fn detect_utf16_without_bom(bytes: &[u8]) -> Option<bool> {
    let sample_len = bytes.len().min(512);
    if sample_len < 4 {
        return None;
    }
    let pairs = sample_len / 2;
    let mut even_nulls = 0usize;
    let mut odd_nulls = 0usize;
    for pair in bytes[..pairs * 2].chunks_exact(2) {
        if pair[0] == 0 {
            even_nulls += 1;
        }
        if pair[1] == 0 {
            odd_nulls += 1;
        }
    }
    if odd_nulls * 4 > pairs && even_nulls * 20 < pairs {
        return Some(true); // UTF-16 LE
    }
    if even_nulls * 4 > pairs && odd_nulls * 20 < pairs {
        return Some(false); // UTF-16 BE
    }
    None
}

fn decode_win1252(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| win1252_byte_to_char(b)).collect()
}

fn decode_latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

/// Returns true if `decode_subtitle_bytes` handles this encoding directly.
/// Explicit charsets outside this set should be passed through raw so players
/// such as MPV can decode them using their configured `sub-codepage`.
pub fn is_supported_subtitle_encoding(encoding: Option<&str>) -> bool {
    let enc = encoding.unwrap_or("auto").trim().to_ascii_lowercase();
    matches!(
        enc.as_str(),
        ""
            | "auto"
            | "utf-8"
            | "utf8"
            | "utf-16le"
            | "utf16le"
            | "utf-16be"
            | "utf16be"
            | "windows-1252"
            | "cp1252"
            | "iso-8859-1"
            | "latin1"
    )
}

/// Decodes raw subtitle bytes into clean UTF-8 text.
/// Supports `auto`, `utf-8`, `utf-16le`, `utf-16be`, `windows-1252`, `iso-8859-1`,
/// and automatically repairs double-encoded UTF-8 mojibake (e.g. Bengali/Indic/Arabic/CJK).
pub fn decode_subtitle_bytes(bytes: &[u8], encoding: Option<&str>) -> String {
    if bytes.is_empty() {
        return String::new();
    }

    let enc = encoding
        .unwrap_or("auto")
        .trim()
        .to_ascii_lowercase();

    match enc.as_str() {
        "utf-16le" | "utf16le" => {
            let slice = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
            return decode_utf16_le(slice);
        }
        "utf-16be" | "utf16be" => {
            let slice = bytes.strip_prefix(&[0xFE, 0xFF]).unwrap_or(bytes);
            return decode_utf16_be(slice);
        }
        "windows-1252" | "cp1252" => return decode_win1252(bytes),
        "iso-8859-1" | "latin1" => return decode_latin1(bytes),
        "utf-8" | "utf8" => {
            let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            let text = String::from_utf8_lossy(slice);
            return repair_mojibake(text.trim_start_matches('\u{FEFF}'));
        }
        _ => {}
    }

    // Auto-detect: BOMs first
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        let text = String::from_utf8_lossy(rest);
        return repair_mojibake(&text);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16_le(rest);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16_be(rest);
    }

    // BOM-less UTF-16 heuristic
    if let Some(is_le) = detect_utf16_without_bom(bytes) {
        return if is_le {
            decode_utf16_le(bytes)
        } else {
            decode_utf16_be(bytes)
        };
    }

    // Strict UTF-8 + mojibake repair
    if let Ok(text) = std::str::from_utf8(bytes) {
        return repair_mojibake(text.trim_start_matches('\u{FEFF}'));
    }

    // Fallback to Windows-1252 for non-UTF-8 legacy single-byte files
    decode_win1252(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_bengali_windows1252_double_encoded_utf8() {
        // "কী করব, বলো।" double-encoded through Windows-1252 (exact pattern from Issue #22)
        let mojibake = "à¦•à§€ à¦•à¦°à¦¬, à¦¬à¦²à§‹à¥¤";
        assert_eq!(repair_mojibake(mojibake), "কী করব, বলো।");

        // "এটা" contains undefined Win-1252 byte 0x8F (mapped as U+008F) and 0x9F (Ÿ)
        let mojibake_c1 = "à¦\u{008F}à¦Ÿà¦¾";
        assert_eq!(repair_mojibake(mojibake_c1), "এটা");
    }

    #[test]
    fn preserves_valid_utf8_and_french_accents() {
        let bengali = "আমি বাংলা দেখতে পাচ্ছি।";
        assert_eq!(repair_mojibake(bengali), bengali);

        let french = "À la maison, c'est déjà l'été !";
        assert_eq!(repair_mojibake(french), french);
    }

    #[test]
    fn identifies_supported_and_passthrough_encodings() {
        assert!(is_supported_subtitle_encoding(None));
        assert!(is_supported_subtitle_encoding(Some("auto")));
        assert!(is_supported_subtitle_encoding(Some("UTF-8")));
        assert!(is_supported_subtitle_encoding(Some("windows-1252")));
        assert!(is_supported_subtitle_encoding(Some("iso-8859-1")));
        assert!(!is_supported_subtitle_encoding(Some("windows-1256")));
        assert!(!is_supported_subtitle_encoding(Some("shift_jis")));
        assert!(!is_supported_subtitle_encoding(Some("gbk")));
    }
}
