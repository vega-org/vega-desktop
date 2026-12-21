export interface SubtitleEncodingOption {
  value: string;
  label: string;
  mpvCodepage: string;
}

export const SUBTITLE_ENCODING_OPTIONS: SubtitleEncodingOption[] = [
  { value: "auto", label: "Auto-detect (UTF-8)", mpvCodepage: "auto" },
  { value: "utf-8", label: "UTF-8", mpvCodepage: "utf8" },
  { value: "windows-1252", label: "Western European (Windows-1252)", mpvCodepage: "cp1252" },
  { value: "iso-8859-1", label: "Latin-1 (ISO-8859-1)", mpvCodepage: "iso-8859-1" },
  { value: "utf-16le", label: "UTF-16 LE", mpvCodepage: "utf-16le" },
  { value: "utf-16be", label: "UTF-16 BE", mpvCodepage: "utf-16be" },
  { value: "windows-1256", label: "Arabic (Windows-1256)", mpvCodepage: "cp1256" },
  { value: "windows-1251", label: "Cyrillic (Windows-1251)", mpvCodepage: "cp1251" },
  { value: "windows-1250", label: "Central European (Windows-1250)", mpvCodepage: "cp1250" },
  { value: "windows-1254", label: "Turkish (Windows-1254)", mpvCodepage: "cp1254" },
  { value: "windows-1253", label: "Greek (Windows-1253)", mpvCodepage: "cp1253" },
  { value: "windows-1255", label: "Hebrew (Windows-1255)", mpvCodepage: "cp1255" },
  { value: "windows-874", label: "Thai (Windows-874)", mpvCodepage: "cp874" },
  { value: "windows-1258", label: "Vietnamese (Windows-1258)", mpvCodepage: "cp1258" },
  { value: "shift_jis", label: "Japanese (Shift JIS)", mpvCodepage: "shift_jis" },
  { value: "gbk", label: "Chinese Simplified (GBK)", mpvCodepage: "gbk" },
  { value: "big5", label: "Chinese Traditional (Big5)", mpvCodepage: "big5" },
  { value: "euc-kr", label: "Korean (EUC-KR)", mpvCodepage: "euc-kr" },
];

export function getMpvSubtitleCodepage(encoding: string): string {
  const normalized = (encoding || "auto").trim().toLowerCase();
  const found = SUBTITLE_ENCODING_OPTIONS.find((opt) => opt.value === normalized);
  return found?.mpvCodepage || "auto";
}

// Reverse mapping for the 27 Windows-1252 characters in byte range 0x80..0x9F
// whose Unicode codepoints differ from their byte values.
// Undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) map directly to U+0081..U+009D
// in WHATWG windows-1252, so codePoint <= 0xFF handles them automatically.
const WIN1252_REVERSE = new Map<number, number>([
  [0x20ac, 0x80], // €
  [0x201a, 0x82], // ‚
  [0x0192, 0x83], // ƒ
  [0x201e, 0x84], // „
  [0x2026, 0x85], // …
  [0x2020, 0x86], // †
  [0x2021, 0x87], // ‡
  [0x02c6, 0x88], // ˆ
  [0x2030, 0x89], // ‰
  [0x0160, 0x8a], // Š
  [0x2039, 0x8b], // ‹
  [0x0152, 0x8c], // Œ
  [0x017d, 0x8e], // Ž
  [0x2018, 0x91], // ‘
  [0x2019, 0x92], // ’
  [0x201c, 0x93], // “
  [0x201d, 0x94], // ”
  [0x2022, 0x95], // •
  [0x2013, 0x96], // –
  [0x2014, 0x97], // —
  [0x02dc, 0x98], // ˜
  [0x2122, 0x99], // ™
  [0x0161, 0x9a], // š
  [0x203a, 0x9b], // ›
  [0x0153, 0x9c], // œ
  [0x017e, 0x9e], // ž
  [0x0178, 0x9f], // Ÿ
]);

function charToWin1252Byte(codeUnit: number): number {
  if (codeUnit <= 0xff) return codeUnit;
  return WIN1252_REVERSE.get(codeUnit) ?? -1;
}

/**
 * Repairs UTF-8 text that was double-encoded through Windows-1252 or ISO-8859-1
 * (e.g., Bengali "বাংলা" served as "à¦¬à¦¾à¦‚à¦²à¦¾", or "এটা" as "à¦\u008fà¦Ÿà¦¾").
 *
 * Operates per-line on contiguous Windows-1252-representable segments and only
 * replaces a segment when the recovered bytes form strictly valid multi-byte
 * UTF-8 that actually collapses mojibake sequences. Genuine UTF-8 text (including
 * French/German/Spanish accents and native non-Latin scripts) is left untouched.
 */
function isPlausibleMojibakeRepair(bytes: Uint8Array, decoded: string): boolean {
  for (let i = 0; i < decoded.length; i++) {
    const cp = decoded.charCodeAt(i);
    if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || (cp >= 0x7f && cp <= 0x9f) || cp === 0xfffd) {
      return false;
    }
  }
  let decodedNonAscii = 0;
  for (const ch of decoded) if (ch.charCodeAt(0) >= 0x80) decodedNonAscii += 1;
  let seq3Plus = 0;
  let nonLatin2Byte = 0;
  let hasAsciiLetter = false;
  let hasTypo2Byte = false;
  let hasSuspiciousScript = false;
  let idx = 0;
  while (idx < bytes.length) {
    const b0 = bytes[idx];
    if (b0 < 0x80) {
      if ((b0 >= 0x41 && b0 <= 0x5a) || (b0 >= 0x61 && b0 <= 0x7a)) hasAsciiLetter = true;
      idx += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[idx + 1];
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      // Typography bytes (quotes, dashes, ellipsis, guillemets) after a
      // Latin letter usually mean genuine UTF-8 text, e.g. "CAFÉ”". The same
      // bytes are also continuation bytes of everyday Cyrillic, Greek and
      // Arabic letters ("Д", "λ", "م"), so only veto Latin-range results or
      // a lone non-ASCII character.
      if (
        (cp < 0x0370 || decodedNonAscii <= 1) &&
        (b1 === 0x84 || b1 === 0x85 || b1 === 0x8b ||
          b1 === 0x91 || b1 === 0x92 || b1 === 0x93 || b1 === 0x94 ||
          b1 === 0x96 || b1 === 0x97 || b1 === 0x9b || b1 === 0xab || b1 === 0xbb)
      ) {
        hasTypo2Byte = true;
      }
      if ((cp >= 0x0250 && cp <= 0x036f) || (cp >= 0x0700 && cp <= 0x07ff)) {
        hasSuspiciousScript = true;
      }
      if (cp >= 0x0370) nonLatin2Byte += 1;
      idx += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      seq3Plus += 1;
      idx += 3;
    } else {
      seq3Plus += 1;
      idx += 4;
    }
  }
  if (seq3Plus === 0) {
    if (hasSuspiciousScript || (hasTypo2Byte && (hasAsciiLetter || nonLatin2Byte > 0))) {
      return false;
    }
    if (hasAsciiLetter && nonLatin2Byte === 1) {
      return false;
    }
  }
  return true;
}

export function repairMojibake(text: string): string {
  if (!text) return text;

  const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
  const lines = text.split("\n");
  let changed = false;

  const repairedLines = lines.map((line) => {
    // Fast path: pure ASCII line
    let hasHigh = false;
    for (let i = 0; i < line.length; i++) {
      if (line.charCodeAt(i) >= 0x80) {
        hasHigh = true;
        break;
      }
    }
    if (!hasHigh) return line;

    // Split line into contiguous Windows-1252-convertible runs and non-convertible chars
    let result = "";
    let i = 0;
    let lineChanged = false;

    while (i < line.length) {
      if (charToWin1252Byte(line.charCodeAt(i)) === -1) {
        result += line[i];
        i++;
        continue;
      }

      const start = i;
      let runHasHigh = false;
      while (i < line.length && charToWin1252Byte(line.charCodeAt(i)) !== -1) {
        if (line.charCodeAt(i) >= 0x80) runHasHigh = true;
        i++;
      }

      const segment = line.slice(start, i);
      if (!runHasHigh) {
        result += segment;
        continue;
      }

      const bytes = new Uint8Array(segment.length);
      for (let j = 0; j < segment.length; j++) {
        bytes[j] = charToWin1252Byte(segment.charCodeAt(j));
      }

      try {
        const decoded = strictUtf8.decode(bytes);
        if (decoded.length < segment.length && isPlausibleMojibakeRepair(bytes, decoded)) {
          result += decoded;
          lineChanged = true;
          continue;
        }
      } catch {
        // Not valid double-encoded UTF-8; keep original segment intact.
      }

      result += segment;
    }

    if (lineChanged) changed = true;
    return lineChanged ? result : line;
  });

  return changed ? repairedLines.join("\n") : text;
}

function detectUtf16WithoutBom(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  const sampleLen = Math.min(bytes.length, 512);
  if (sampleLen < 4) return null;
  let evenNulls = 0;
  let oddNulls = 0;
  const pairs = Math.floor(sampleLen / 2);
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0) evenNulls++;
    if (bytes[i + 1] === 0) oddNulls++;
  }
  if (oddNulls / pairs > 0.25 && evenNulls / pairs < 0.05) return "utf-16le";
  if (evenNulls / pairs > 0.25 && oddNulls / pairs < 0.05) return "utf-16be";
  return null;
}

function extractCharsetFromContentType(contentType?: string | null): string | null {
  if (!contentType) return null;
  const match = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType);
  return match?.[1]?.trim().toLowerCase() || null;
}

function stripBom(text: string): string {
  return text.startsWith("\ufeff") ? text.slice(1) : text;
}

/**
 * Decodes raw subtitle bytes into clean UTF-8 text, honoring explicit user
 * encoding selection or auto-detecting BOM, UTF-16, UTF-8, legacy charsets,
 * and repairing Windows-1252/Latin-1 double-encoded UTF-8 mojibake.
 */
export function decodeSubtitleBytes(
  input: ArrayBuffer | Uint8Array,
  encoding: string = "auto",
  contentType?: string | null,
): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength === 0) return "";

  const normalizedEncoding = (encoding || "auto").trim().toLowerCase();

  if (normalizedEncoding !== "auto") {
    try {
      return stripBom(new TextDecoder(normalizedEncoding).decode(bytes));
    } catch {
      // Fall through to auto-detection if the browser doesn't recognize the label.
    }
  }

  // 1. Check explicit BOMs
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder("utf-8").decode(bytes.subarray(3));
    return repairMojibake(text);
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return stripBom(new TextDecoder("utf-16le").decode(bytes.subarray(2)));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return stripBom(new TextDecoder("utf-16be").decode(bytes.subarray(2)));
  }

  // 2. Detect BOM-less UTF-16
  const utf16 = detectUtf16WithoutBom(bytes);
  if (utf16) {
    return stripBom(new TextDecoder(utf16).decode(bytes));
  }

  // 3. Try strict UTF-8 and repair double-encoded mojibake if present
  try {
    const text = stripBom(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return repairMojibake(text);
  } catch {
    // Bytes are not valid UTF-8; fall back to HTTP charset hint or windows-1252.
  }

  const headerCharset = extractCharsetFromContentType(contentType);
  if (headerCharset && headerCharset !== "utf-8" && headerCharset !== "utf8") {
    try {
      return stripBom(new TextDecoder(headerCharset).decode(bytes));
    } catch {
      // Ignore unrecognized charset header
    }
  }

  try {
    return stripBom(new TextDecoder("windows-1252").decode(bytes));
  } catch {
    return stripBom(new TextDecoder("utf-8").decode(bytes));
  }
}
