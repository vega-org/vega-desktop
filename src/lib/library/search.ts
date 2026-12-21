/**
 * Title matching for the Library search field.
 *
 * Matching is case and accent insensitive, and every word of the query must
 * appear in the title in any order, so "office us" finds "The Office (US)".
 */

const COMBINING_MARKS = /[\u0300-\u036f]/g;

const LETTER_FOLDS: Record<string, string> = {
  ł: "l",
  ø: "o",
  ß: "ss",
};

export const normalizeLibrarySearchText = (value: string): string =>
  value
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/[łøß]/g, (ch) => LETTER_FOLDS[ch] ?? ch)
    .replace(/’/g, "'")
    .trim();

export const splitLibrarySearchQuery = (query: string): string[] =>
  normalizeLibrarySearchText(query).split(/\s+/).filter(Boolean);

export const matchesLibraryQuery = (title: string, tokens: string[]): boolean => {
  if (tokens.length === 0) return true;
  const normalizedTitle = normalizeLibrarySearchText(title);
  return tokens.every((token) => normalizedTitle.includes(token));
};
