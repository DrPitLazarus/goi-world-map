/**
 * Normalize text for forgiving territory search: lowercase, strip diacritics,
 * remove apostrophes/punctuation, collapse whitespace.
 */
export function normalizeSearchText(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

/**
 * Returns true if every character of needle appears in haystack in order.
 */
function isSubsequence(needle, haystack) {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

/**
 * Search and rank territories by name (or numeric ID).
 * Empty query returns all territories sorted alphabetically by name.
 */
export function searchTerritories(territories, rawQuery) {
  if (!Array.isArray(territories) || territories.length === 0) return [];

  const trimmed = String(rawQuery ?? "").trim();
  if (trimmed === "") {
    return [...territories].sort((a, b) =>
      String(a.name).localeCompare(String(b.name))
    );
  }

  const normalizedQuery = normalizeSearchText(trimmed);
  const compactQuery = normalizedQuery.replace(/\s+/g, "");
  const idMatch = trimmed.match(/^#?(\d+)$/);
  const numericId = idMatch ? Number(idMatch[1]) : null;

  const scored = [];

  for (const territory of territories) {
    const name = String(territory.name ?? "");
    const normalizedName = normalizeSearchText(name);
    const compactName = normalizedName.replace(/\s+/g, "");
    const words = normalizedName.split(" ").filter(Boolean);

    let rank = null;

    if (numericId !== null && territory.id === numericId) {
      rank = 0;
    } else if (normalizedQuery && normalizedName === normalizedQuery) {
      rank = 0;
    } else if (normalizedQuery && normalizedName.startsWith(normalizedQuery)) {
      rank = 1;
    } else if (
      normalizedQuery &&
      words.some((word) => word.startsWith(normalizedQuery))
    ) {
      rank = 2;
    } else if (normalizedQuery && normalizedName.includes(normalizedQuery)) {
      rank = 3;
    } else if (compactQuery && compactName.includes(compactQuery)) {
      rank = 4;
    } else if (
      compactQuery.length >= 2 &&
      isSubsequence(compactQuery, compactName)
    ) {
      rank = 5;
    }

    if (rank !== null) {
      scored.push({ territory, rank });
    }
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return String(a.territory.name).localeCompare(String(b.territory.name));
  });

  return scored.map((entry) => entry.territory);
}

/**
 * Find the best character range [start, end) in the original territory name
 * to highlight for a given query, or null if no contiguous match exists.
 */
export function findMatchHighlightRange(name, rawQuery) {
  const source = String(name ?? "");
  const query = String(rawQuery ?? "").trim();
  if (!query) return null;

  // Direct case-insensitive substring match first.
  const lowerSource = source.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const directIdx = lowerSource.indexOf(lowerQuery);
  if (directIdx >= 0) {
    return [directIdx, directIdx + query.length];
  }

  // Fallback: match ignoring apostrophes (e.g. "lords" -> "Lord's").
  const strippedChars = [];
  const originalIndices = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === "’" || ch === "`") continue;
    strippedChars.push(ch.toLowerCase());
    originalIndices.push(i);
  }
  const strippedName = strippedChars.join("");
  const strippedQuery = query.replace(/['’`]/g, "").toLowerCase();
  if (!strippedQuery) return null;

  const idx = strippedName.indexOf(strippedQuery);
  if (idx >= 0) {
    const start = originalIndices[idx];
    const end = originalIndices[idx + strippedQuery.length - 1] + 1;
    return [start, end];
  }

  return null;
}
