export function normalizeStreamQuality(quality: string): string {
  const label = quality.trim().toLowerCase();
  if (label === "4k" || label === "uhd" || label === "4k uhd") {
    return "2160p";
  }
  return /^\d+$/.test(label) ? `${label}p` : label;
}

export function isExcludedQuality(
  quality: string | undefined,
  excluded: readonly string[],
): boolean {
  if (!quality?.trim()) return false;
  const normalized = normalizeStreamQuality(quality);
  return excluded.some((value) => normalizeStreamQuality(value) === normalized);
}

export function hasExcludedQualityInText(
  text: string,
  excluded: readonly string[],
): boolean {
  if (!text.trim() || excluded.length === 0) return false;
  const normalizedExcluded = new Set(excluded.map(normalizeStreamQuality));
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) || [];
  for (const token of tokens) {
    if (normalizedExcluded.has(normalizeStreamQuality(token))) {
      return true;
    }
  }
  const lower = text.toLowerCase();
  return excluded.some((value) => {
    const q = value.trim().toLowerCase();
    return Boolean(q) && lower.includes(q);
  });
}
