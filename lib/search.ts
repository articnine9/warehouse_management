/**
 * Shared search normalization, space/separator-insensitive matching,
 * relevance scoring, and MongoDB regex builders.
 *
 * Examples handled seamlessly in both directions:
 * - "32 mm" <-> "32mm" <-> "32-mm" <-> "32_mm" <-> "32  mm"
 * - "10 sq m" <-> "10 sqm" <-> "10sqm"
 * - "PL-251" <-> "PL251" <-> "PL 251"
 * - "Zone A(MOI)" <-> "zone a moi" <-> "zoneamoi"
 * - "32mm union" <-> "32 mm Pvc Union" (out-of-order & partial multi-word)
 * - "32mm ZAC2" <-> name: "32 mm Pvc Union", rack: "ZAC2" (cross-field)
 * - "1.5mm" != "15mm" and "1/2" != "12" (preserves decimal & fraction separators)
 * - Special regex characters like "(9m)", "[XL]", "A+B", "SKU.*", "[", "\\"
 */

export type SearchFieldValue = string | number | null | undefined | false;

export interface PreparedSearchQuery {
  raw: string;
  normalized: string;
  compact: string;
  tokens: string[];
  isEmpty: boolean;
  isPunctuationOnly: boolean;
}

const MAX_QUERY_LENGTH = 120;
const MAX_TOKENS = 10;
const MAX_TOKEN_LENGTH = 64;

/**
 * Common warehouse, electrical, plumbing, networking & hardware measurement units.
 * When immediately preceded by a numeric token (e.g. "32 mm", "12 v", "17 ah"),
 * they are merged ("32mm", "12v", "17ah") to match unit-joined names while avoiding
 * false positives like matching "25mm ... PL-232" for "32 mm".
 */
const MEASUREMENT_UNITS = new Set([
  // Length / dimension
  "mm", "cm", "m", "km", "mtr", "mtrs", "meter", "meters", "metre", "metres",
  "in", "inch", "inches", "ft", "feet", "foot", "yd", "awg",
  // Area / volume
  "sqm", "sqmm", "sqcm", "sqft", "sqin", "mm2", "cm2", "m2", "cum", "cuft",
  "l", "ltr", "ltrs", "liter", "liters", "litre", "litres", "ml", "gal",
  // Weight / pressure / speed / angle
  "mg", "g", "gm", "gms", "kg", "kgs", "ton", "tons", "lb", "lbs",
  "bar", "psi", "pa", "kpa", "mpa", "rpm", "deg",
  // Electrical / lighting / audio
  "v", "mv", "kv", "vac", "vdc", "ac", "dc",
  "a", "ma", "ka", "amp", "amps", "ah", "mah",
  "w", "mw", "kw", "va", "kva", "wh", "kwh",
  "hz", "khz", "mhz", "ghz", "ohm", "ohms",
  "ph", "phase", "lm", "k", "db", "dbi", "dbm",
  // Hardware / connectors / networking / storage
  "c", "core", "cores", "p", "pole", "poles", "pin", "pins",
  "way", "ways", "ch", "mp", "u", "ru", "port", "ports",
  "mb", "gb", "tb", "mbps", "gbps",
  // Count / packaging
  "pc", "pcs", "pkt", "pkts", "nos", "set", "sets", "pair", "pairs", "box", "roll",
]);

/** Two-word compound units like "sq mm" -> "sqmm", "sq m" -> "sqm". */
const COMPOUND_UNITS: Record<string, Set<string>> = {
  sq: new Set(["m", "mm", "cm", "ft", "in", "mtr", "meter", "meters"]),
  cu: new Set(["m", "cm", "ft", "in"]),
};

const NUMERIC_TOKEN_RE = /^\d+(?:[./]\d+)*$/;

// Literal Unicode characters (not \uXXXX escapes) so patterns work in both
// JavaScript RegExp(..., "i") and MongoDB PCRE2 { $regex, $options: "i" }.
const UNICODE_SEPS = "\u00A0\u200B\u200C\u200D\uFEFF\u2013\u2014\u2018\u2019\u201C\u201D\u00B7\u2022";
const BASE_SEP_CHARS = `\\s${UNICODE_SEPS}\\-_,` + `'"` + "`()\\[\\]{}:;+&@#!?~*|=%^$<>\\\\";
const SEP_BETWEEN_DIGITS = `[${BASE_SEP_CHARS}]*`;
const SEP_GENERAL = `[${BASE_SEP_CHARS}./]*`;
const SEP_AROUND_NUM_PUNCT = `[\\s${UNICODE_SEPS}]*`;

const IGNORABLE_CHAR_RE = new RegExp(`[^a-z0-9./\\u00C0-\\u024F\\u0370-\\u1FFF\\u2C00-\\uD7FF]`, "gi");

/** Escape literal regex metacharacters. */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Lowercase, strip diacritics/zero-width chars, normalize Unicode compatibility
 * forms (NFKD), and collapse runs of whitespace to single spaces.
 */
export function normalizeSearchText(value: SearchFieldValue): string {
  if (value === null || value === undefined || value === false) return "";
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00D7/g, "x")
    .replace(/[\s\u00A0]+/g, " ")
    .toLowerCase()
    .trim();
}

/**
 * Remove spaces and punctuation separators while preserving `.` and `/`
 * strictly between digits (e.g. "1.5 mm" -> "1.5mm", "1 / 2''" -> "1/2",
 * while "CAT.6" -> "cat6", "PL-251" -> "pl251", "32 mm" -> "32mm").
 */
export function compactSearchText(value: SearchFieldValue): string {
  const norm = normalizeSearchText(value);
  if (!norm) return "";

  // Tighten whitespace around decimal/fraction separators between digits:
  // "1 . 5" -> "1.5", "1 / 2" -> "1/2"
  const tightened = norm.replace(/(\d)\s*([./])\s*(?=\d)/g, "$1$2");

  // Strip all non-alphanumeric chars except `.` and `/`
  const stripped = tightened.replace(IGNORABLE_CHAR_RE, "");
  if (!stripped) return "";

  // Keep `.` and `/` only when immediately surrounded by digits
  let out = "";
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "." || ch === "/") {
      const prev = i > 0 ? stripped[i - 1] : "";
      const next = i + 1 < stripped.length ? stripped[i + 1] : "";
      if (prev >= "0" && prev <= "9" && next >= "0" && next <= "9") {
        out += ch;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Split a search query into normalized compact tokens and merge adjacent
 * compound units ("sq m" -> "sqm") and number+unit pairs ("32 mm" -> "32mm").
 */
export function getSearchTokens(query: string): string[] {
  const norm = normalizeSearchText(query).slice(0, MAX_QUERY_LENGTH);
  if (!norm) return [];

  // Keep decimals/fractions with accidental spaces together before splitting:
  // "1 / 2 inch" -> "1/2 inch", "1 . 5 mm" -> "1.5 mm"
  const tightened = norm.replace(/(\d)\s*([./])\s*(?=\d)/g, "$1$2");

  const rawParts = tightened
    .split(" ")
    .map((part) => compactSearchText(part))
    .filter(Boolean);

  if (rawParts.length === 0) return [];

  // Pass 1: merge two-word compound units ("sq" + "mm" -> "sqmm")
  const compoundMerged: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const curr = rawParts[i];
    const next = rawParts[i + 1];
    if (next && COMPOUND_UNITS[curr]?.has(next)) {
      compoundMerged.push(curr + next);
      i++;
    } else {
      compoundMerged.push(curr);
    }
  }

  // Pass 2: merge numeric token + known measurement unit ("32" + "mm" -> "32mm")
  const merged: string[] = [];
  for (let i = 0; i < compoundMerged.length; i++) {
    const curr = compoundMerged[i];
    const next = compoundMerged[i + 1];
    if (next && NUMERIC_TOKEN_RE.test(curr) && MEASUREMENT_UNITS.has(next)) {
      merged.push((curr + next).slice(0, MAX_TOKEN_LENGTH));
      i++;
    } else {
      merged.push(curr.slice(0, MAX_TOKEN_LENGTH));
    }
  }

  // Deduplicate while preserving order, bounded by MAX_TOKENS
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of merged) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
    if (unique.length >= MAX_TOKENS) break;
  }
  return unique;
}

/** Pre-compile a search query once before filtering/scoring a list. */
export function prepareSearchQuery(query: string): PreparedSearchQuery {
  const raw = String(query ?? "");
  const normalized = normalizeSearchText(raw).slice(0, MAX_QUERY_LENGTH);
  if (!normalized) {
    return {
      raw,
      normalized: "",
      compact: "",
      tokens: [],
      isEmpty: true,
      isPunctuationOnly: false,
    };
  }
  const compact = compactSearchText(normalized).slice(0, MAX_TOKEN_LENGTH);
  const tokens = getSearchTokens(normalized);
  return {
    raw,
    normalized,
    compact,
    tokens,
    isEmpty: false,
    isPunctuationOnly: tokens.length === 0,
  };
}

function resolveQuery(query: string | PreparedSearchQuery): PreparedSearchQuery {
  return typeof query === "string" ? prepareSearchQuery(query) : query;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function hasBoundaryMatch(compactField: string, needle: string): boolean {
  if (!needle) return false;
  let idx = compactField.indexOf(needle);
  while (idx !== -1) {
    if (idx === 0) return true;
    const prev = compactField[idx - 1];
    const first = needle[0];
    // Digit starting after a non-digit (e.g. "25x32mm", "pl251") or letter after digit ("32mmpvc")
    if (isDigit(first) !== isDigit(prev)) return true;
    idx = compactField.indexOf(needle, idx + 1);
  }
  return false;
}

function hasWordBoundaryMatch(normalizedField: string, needle: string): boolean {
  if (!needle) return false;
  let idx = normalizedField.indexOf(needle);
  while (idx !== -1) {
    if (idx === 0) return true;
    const prev = normalizedField[idx - 1];
    if (!/[a-z0-9]/i.test(prev)) return true;
    idx = normalizedField.indexOf(needle, idx + 1);
  }
  return false;
}

/**
 * Returns true if the given query matches across the provided fields.
 * - Ignores case, diacritics, extra spaces, hyphens, underscores & punctuation.
 * - Matches "32mm" against "32 mm" and vice versa.
 * - Supports multi-word out-of-order and cross-field matching.
 * - Handles punctuation-only queries literally.
 */
export function matchesSearch(
  query: string | PreparedSearchQuery,
  fields: SearchFieldValue[]
): boolean {
  const prepared = resolveQuery(query);
  if (prepared.isEmpty) return true;

  if (prepared.isPunctuationOnly) {
    return fields.some((f) => normalizeSearchText(f).includes(prepared.normalized));
  }

  const compactFields: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const c = compactSearchText(fields[i]);
    if (c) {
      // Fast path: whole compact query inside a single field
      // (also catches accidental space inside a word like "flex ible" or "3 2 mm")
      if (prepared.compact && c.includes(prepared.compact)) return true;
      compactFields.push(c);
    }
  }

  if (compactFields.length === 0) return false;
  if (prepared.tokens.length === 1) {
    return compactFields.some((c) => c.includes(prepared.tokens[0]));
  }

  // Space-joined so tokens can match across fields without creating false
  // adjacent merges across field boundaries.
  const combined = compactFields.join(" ");
  for (let i = 0; i < prepared.tokens.length; i++) {
    if (!combined.includes(prepared.tokens[i])) return false;
  }
  return true;
}

/**
 * Scores how well a record matches the query (`0` = no match, higher = better).
 * Primary fields (e.g. name, SKU) weigh significantly more than secondary fields
 * (e.g. category, seller, rack, warehouse, description).
 */
export function scoreSearchMatch(
  query: string | PreparedSearchQuery,
  primaryFields: SearchFieldValue[],
  secondaryFields: SearchFieldValue[] = []
): number {
  const prepared = resolveQuery(query);
  if (prepared.isEmpty) return 1;

  if (prepared.isPunctuationOnly) {
    if (primaryFields.some((f) => normalizeSearchText(f).includes(prepared.normalized))) {
      return 100;
    }
    if (secondaryFields.some((f) => normalizeSearchText(f).includes(prepared.normalized))) {
      return 20;
    }
    return 0;
  }

  const primaryNorm: string[] = [];
  const primaryCompact: string[] = [];
  for (let i = 0; i < primaryFields.length; i++) {
    const n = normalizeSearchText(primaryFields[i]);
    if (!n) continue;
    primaryNorm.push(n);
    const c = compactSearchText(n);
    if (c) primaryCompact.push(c);
  }

  const secondaryCompact: string[] = [];
  for (let i = 0; i < secondaryFields.length; i++) {
    const c = compactSearchText(secondaryFields[i]);
    if (c) secondaryCompact.push(c);
  }

  const allCompact = [...primaryCompact, ...secondaryCompact];
  if (allCompact.length === 0) return 0;

  const fullCompactInPrimary =
    Boolean(prepared.compact) && primaryCompact.some((c) => c.includes(prepared.compact));
  const fullCompactInSecondary =
    !fullCompactInPrimary &&
    Boolean(prepared.compact) &&
    secondaryCompact.some((c) => c.includes(prepared.compact));

  const combinedAll = allCompact.join(" ");
  const allTokensMatch = prepared.tokens.every((t) => combinedAll.includes(t));

  if (!fullCompactInPrimary && !fullCompactInSecondary && !allTokensMatch) {
    return 0;
  }

  let score = 10;

  if (prepared.compact) {
    for (let i = 0; i < primaryCompact.length; i++) {
      const c = primaryCompact[i];
      const n = primaryNorm[i];
      if (c === prepared.compact) {
        score = Math.max(score, 1000);
      } else if (c.startsWith(prepared.compact)) {
        score = Math.max(score, 600);
      } else if (hasWordBoundaryMatch(n, prepared.normalized)) {
        score = Math.max(score, 420);
      } else if (hasBoundaryMatch(c, prepared.compact)) {
        score = Math.max(score, 320);
      } else if (c.includes(prepared.compact)) {
        score = Math.max(score, 180);
      }
    }

    for (let i = 0; i < secondaryCompact.length; i++) {
      const c = secondaryCompact[i];
      if (c === prepared.compact) {
        score = Math.max(score, 160);
      } else if (c.startsWith(prepared.compact)) {
        score = Math.max(score, 110);
      } else if (hasBoundaryMatch(c, prepared.compact)) {
        score = Math.max(score, 70);
      } else if (c.includes(prepared.compact)) {
        score = Math.max(score, 45);
      }
    }
  }

  const combinedPrimary = primaryCompact.join(" ");
  let tokensInPrimary = 0;
  for (let i = 0; i < prepared.tokens.length; i++) {
    const t = prepared.tokens[i];
    if (combinedPrimary.includes(t)) {
      tokensInPrimary++;
      if (primaryCompact.some((c) => c.startsWith(t))) {
        score += 35;
      } else if (primaryCompact.some((c) => hasBoundaryMatch(c, t))) {
        score += 20;
      } else {
        score += 8;
      }
    }
  }
  if (tokensInPrimary === prepared.tokens.length && prepared.tokens.length > 0) {
    score += 90;
  }

  return score;
}

/**
 * Filters a list by search query and stably sorts matches by relevance
 * (highest score first; ties retain their original array order).
 * Returns the original array reference untouched when `query` is empty.
 */
export function filterAndRankBySearch<T>(
  items: T[],
  query: string,
  getPrimaryFields: (item: T) => SearchFieldValue[],
  getSecondaryFields?: (item: T) => SearchFieldValue[]
): T[] {
  const prepared = prepareSearchQuery(query);
  if (prepared.isEmpty) return items;

  const scored: Array<{ item: T; score: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const score = scoreSearchMatch(
      prepared,
      getPrimaryFields(item),
      getSecondaryFields ? getSecondaryFields(item) : []
    );
    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.item);
}

/**
 * Builds a regex pattern that matches `rawToken` regardless of intermediate
 * whitespace, hyphens, underscores, or punctuation separators.
 * - Preserves `.` and `/` strictly between digits so "15mm" does not match "1.5mm"
 *   and "12" does not match "1/2".
 * - Disjoint literal vs separator classes prevent catastrophic backtracking.
 * - Pure-punctuation tokens fall back to a literal escaped match.
 */
export function buildFlexibleRegexPattern(rawToken: string): string {
  const compact = compactSearchText(rawToken).slice(0, MAX_TOKEN_LENGTH);
  if (!compact) {
    const trimmed = String(rawToken ?? "").trim().slice(0, MAX_TOKEN_LENGTH);
    return trimmed ? escapeRegex(trimmed) : "";
  }

  const chars = Array.from(compact);
  let pattern = escapeRegex(chars[0]);
  for (let i = 1; i < chars.length; i++) {
    const prev = chars[i - 1];
    const curr = chars[i];
    let sep: string;
    if (prev === "." || prev === "/" || curr === "." || curr === "/") {
      sep = SEP_AROUND_NUM_PUNCT;
    } else if (isDigit(prev) && isDigit(curr)) {
      sep = SEP_BETWEEN_DIGITS;
    } else {
      sep = SEP_GENERAL;
    }
    pattern += sep + escapeRegex(curr);
  }
  return pattern;
}

/** Builds a case-insensitive JS RegExp for space/separator-insensitive matching. */
export function buildFlexibleRegex(rawToken: string): RegExp {
  return new RegExp(buildFlexibleRegexPattern(rawToken), "i");
}

/**
 * Returns the list of query regexes (one per normalized merged token).
 * Falls back to a single escaped literal regex for punctuation-only queries.
 */
export function buildSearchTokenRegexes(query: string): RegExp[] {
  const prepared = prepareSearchQuery(query);
  if (prepared.isEmpty) return [];
  if (prepared.isPunctuationOnly) {
    return [new RegExp(escapeRegex(prepared.normalized), "i")];
  }
  return prepared.tokens.map((token) => buildFlexibleRegex(token));
}

/**
 * Returns MongoDB `{ $regex, $options: "i" }` descriptors (one per token).
 * Compatible with both MongoDB queries and lightweight test matchers.
 */
export function buildMongoTokenRegexes(
  query: string
): Array<{ $regex: string; $options: "i" }> {
  const prepared = prepareSearchQuery(query);
  if (prepared.isEmpty) return [];
  if (prepared.isPunctuationOnly) {
    return [{ $regex: escapeRegex(prepared.normalized), $options: "i" }];
  }
  return prepared.tokens.map((token) => ({
    $regex: buildFlexibleRegexPattern(token),
    $options: "i",
  }));
}

/**
 * Builds a MongoDB filter matching all query tokens across any of `fields`
 * (supports multi-word out-of-order & cross-field matches).
 * Returns `null` when the query is blank.
 */
export function buildMongoFieldSearchFilter(
  query: string,
  fields: string[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Record<string, any> | null {
  const regexes = buildMongoTokenRegexes(query);
  if (regexes.length === 0 || fields.length === 0) return null;

  if (regexes.length === 1) {
    const rx = regexes[0];
    return { $or: fields.map((field) => ({ [field]: rx })) };
  }

  return {
    $and: regexes.map((rx) => ({
      $or: fields.map((field) => ({ [field]: rx })),
    })),
  };
}
