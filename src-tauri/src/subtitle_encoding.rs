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

fn is_plausible_mojibake_repair(bytes: &[u8], decoded: &str, orig_chars: usize) -> bool {
    if decoded.chars().count() >= orig_chars || decoded.contains('\u{FFFD}') {
        return false;
    }
    for ch in decoded.chars() {
        let cp = ch as u32;
        if (cp < 0x20 && cp != 0x09 && cp != 0x0A && cp != 0x0D) || (0x7F..=0x9F).contains(&cp) {
            return false;
        }
    }

    let mut seq_3plus = 0usize;
    let mut non_latin_2byte = 0usize;
    let mut has_ascii_letter = false;
    let mut has_typo_2byte = false;
    let mut has_suspicious_script = false;
    let mut idx = 0usize;

    while idx < bytes.len() {
        let b0 = bytes[idx];
        if b0 < 0x80 {
            if b0.is_ascii_alphabetic() {
                has_ascii_letter = true;
            }
            idx += 1;
        } else if (0xC2..=0xDF).contains(&b0) {
            let b1 = bytes[idx + 1];
            let cp = (((b0 & 0x1F) as u32) << 6) | ((b1 & 0x3F) as u32);
            if matches!(
                b1,
                0x84 | 0x85 | 0x8B | 0x91 | 0x92 | 0x93 | 0x94 | 0x96 | 0x97 | 0x9B | 0xAB | 0xBB
            ) {
                has_typo_2byte = true;
            }
            if (0x0250..=0x036F).contains(&cp) || (0x0700..=0x07FF).contains(&cp) {
                has_suspicious_script = true;
            }
            if cp >= 0x0370 {
                non_latin_2byte += 1;
            }
            idx += 2;
        } else if (0xE0..=0xEF).contains(&b0) {
            seq_3plus += 1;
            idx += 3;
        } else {
            seq_3plus += 1;
            idx += 4;
        }
    }

    if seq_3plus == 0 {
        if has_suspicious_script {
            return false;
        }
        // Common Cyrillic/Greek/Arabic letters (л ы Д Γ م ل ...) encode with a
        // second byte that looks like a Win-1252 typographic char (” … « »).
        // Only veto those when the decoded run is not a coherent word in a
        // single non-Latin script; valid text like "OÙ…" decodes to one stray
        // letter instead.
        if has_typo_2byte
            && (has_ascii_letter || non_latin_2byte > 0)
            && !is_single_non_latin_script(decoded)
        {
            return false;
        }
        if has_ascii_letter && non_latin_2byte == 1 {
            return false;
        }
    }
    true
}

/// Script block for a decoded 2-byte (U+0370..U+07FF) letter, if non-Latin.
fn non_latin_block(cp: u32) -> Option<u8> {
    match cp {
        0x0370..=0x03FF | 0x1F00..=0x1FFF => Some(1), // Greek
        0x0400..=0x052F => Some(2),                   // Cyrillic
        0x0530..=0x058F => Some(3),                   // Armenian
        0x0590..=0x05FF => Some(4),                   // Hebrew
        0x0600..=0x06FF => Some(5),                   // Arabic
        _ => None,
    }
}

/// True when every non-ASCII char in `decoded` belongs to one non-Latin script
/// block and there are at least two of them (a real word, not a stray letter).
fn is_single_non_latin_script(decoded: &str) -> bool {
    let mut block = None;
    let mut count = 0usize;
    for ch in decoded.chars().filter(|ch| !ch.is_ascii()) {
        let Some(b) = non_latin_block(ch as u32) else {
            return false;
        };
        if block.is_some_and(|existing| existing != b) {
            return false;
        }
        block = Some(b);
        count += 1;
    }
    count >= 2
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
                Ok(decoded) if is_plausible_mojibake_repair(&bytes, decoded, i - start) => {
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
            return text.trim_start_matches('\u{FEFF}').to_string();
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

        for valid in ["ß…", "ß”", "OÙ…", "CAFÉ”", "SÍ…"] {
            assert_eq!(repair_mojibake(valid), valid, "corrupted valid UTF-8: {valid}");
        }

        let explicit_utf8 = decode_subtitle_bytes("à¦•à§€".as_bytes(), Some("utf-8"));
        assert_eq!(explicit_utf8, "à¦•à§€");
        assert_eq!(decode_subtitle_bytes("à¦•à§€".as_bytes(), Some("auto")), "কী");
        assert_eq!(repair_mojibake("dÃ©jÃ\u{00a0}"), "déjà");
        assert_eq!(repair_mojibake("ÐŸÑ€Ð¸Ð²ÐµÑ‚"), "Привет");
    }

    fn as_win1252_mojibake(text: &str) -> String {
        text.as_bytes().iter().map(|&b| win1252_byte_to_char(b)).collect()
    }

    fn as_latin1_mojibake(text: &str) -> String {
        text.as_bytes().iter().map(|&b| b as char).collect()
    }

    #[test]
    fn repairs_cyrillic_greek_arabic_with_typographic_second_bytes() {
        for original in ["Для тебя", "был", "Γεια σου κόσμε", "مرحبا بالعالم", "Да, конечно"] {
            let win = as_win1252_mojibake(original);
            assert_ne!(win, original);
            assert_eq!(repair_mojibake(&win), original, "win1252 mojibake of {original}");
            let latin = as_latin1_mojibake(original);
            assert_eq!(repair_mojibake(&latin), original, "latin1 mojibake of {original}");
            assert_eq!(
                decode_subtitle_bytes(win.as_bytes(), Some("auto")),
                original,
                "auto decode of {original}"
            );
        }
    }

    #[test]
    fn leaves_valid_latin_with_typographic_punctuation_alone() {
        for valid in ["Straße…", "CAFÉ”", "OÙ…", "SÍ…", "ß”", "ß…", "Straße… CAFÉ” OÙ… SÍ…"] {
            assert_eq!(repair_mojibake(valid), valid, "corrupted valid UTF-8: {valid}");
            assert_eq!(decode_subtitle_bytes(valid.as_bytes(), Some("auto")), valid);
        }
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
