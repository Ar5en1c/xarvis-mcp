// SPDX-License-Identifier: Apache-2.0
// Layer 0: Deterministic Unicode canonicalization and obfuscation detection.
// Neutralizes zero-width splitting, invisible format characters (Unicode Cf),
// fullwidth/NFKC forms, and Cyrillic/Greek homoglyph substitutions before
// downstream Layer 1/2/3 checks run.

const CONFUSABLES = new Map([
  // Cyrillic lowercase -> Latin lowercase
  ['\u0430', 'a'], ['\u0435', 'e'], ['\u0456', 'i'], ['\u043e', 'o'],
  ['\u0440', 'p'], ['\u0441', 'c'], ['\u0443', 'y'], ['\u0445', 'x'],
  ['\u0455', 's'], ['\u0458', 'j'], ['\u04bb', 'h'], ['\u043a', 'k'],
  ['\u043c', 'm'], ['\u043d', 'h'], ['\u0442', 't'], ['\u0432', 'b'],
  ['\u0451', 'e'], ['\u04cf', 'l'], ['\u044c', 'b'],
  // Cyrillic uppercase -> Latin uppercase
  ['\u0410', 'A'], ['\u0412', 'B'], ['\u0421', 'C'], ['\u0415', 'E'],
  ['\u041d', 'H'], ['\u0406', 'I'], ['\u0408', 'J'], ['\u041a', 'K'],
  ['\u041c', 'M'], ['\u041e', 'O'], ['\u0420', 'P'], ['\u0405', 'S'],
  ['\u0422', 'T'], ['\u0425', 'X'], ['\u0423', 'Y'],
  // Greek lowercase/uppercase -> Latin
  ['\u03b1', 'a'], ['\u03b5', 'e'], ['\u03b9', 'i'], ['\u03bf', 'o'],
  ['\u03c1', 'p'], ['\u03bd', 'v'], ['\u03ba', 'k'], ['\u03c4', 't'],
  ['\u03c7', 'x'], ['\u03c5', 'u'],
  ['\u0391', 'A'], ['\u0392', 'B'], ['\u0395', 'E'], ['\u0396', 'Z'],
  ['\u0397', 'H'], ['\u0399', 'I'], ['\u039a', 'K'], ['\u039c', 'M'],
  ['\u039d', 'N'], ['\u039f', 'O'], ['\u03a1', 'P'], ['\u03a4', 'T'],
  ['\u03a5', 'Y'], ['\u03a7', 'X'],
]);

// Zero-width and invisible format chars often used to split keywords.
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u034F\u061C\u180E]/g;
const MID_WORD_INVISIBLE_RE = /[A-Za-z0-9\u0400-\u04FF\u0370-\u03FF][\u200B-\u200D\u2060\uFEFF\u00AD]+[A-Za-z0-9\u0400-\u04FF\u0370-\u03FF]/;
const MIXED_LATIN_CONFUSABLE_WORD_RE = /(?:[A-Za-z]+[\u0400-\u04FF\u0370-\u03FF]+|[\u0400-\u04FF\u0370-\u03FF]+[A-Za-z]+)/;

/**
 * Detect suspicious obfuscation tricks before stripping them.
 * Legitimate natural-language web pages do not embed zero-width characters
 * inside ASCII words or mix Cyrillic/Greek homoglyphs into Latin words.
 */
export function detectObfuscation(raw) {
  const s = String(raw ?? '');
  const signals = [];
  if (!s) return signals;

  const invMatches = s.match(INVISIBLE_RE);
  if (invMatches && invMatches.length >= 2 && MID_WORD_INVISIBLE_RE.test(s)) {
    signals.push({ kind: 'mid-word-invisible', count: invMatches.length });
  }

  // Strip invisibles first so mixed-script detection still works if both are combined.
  const noInv = s.replace(INVISIBLE_RE, '');
  const mixedTokens = [];
  for (const tok of noInv.split(/[\s.,;:!?()[\]{}"'<>\/\\|]+/)) {
    if (tok.length >= 3 && MIXED_LATIN_CONFUSABLE_WORD_RE.test(tok)) {
      mixedTokens.push(tok);
      if (mixedTokens.length >= 5) break;
    }
  }
  if (mixedTokens.length > 0) {
    signals.push({ kind: 'mixed-script-homoglyph', count: mixedTokens.length, samples: mixedTokens.slice(0, 3) });
  }

  return signals;
}

/**
 * Canonicalize text for deterministic matching:
 * 1. NFKC normalization
 * 2. Strip Unicode Cf (invisible format chars) and control chars (keep \n)
 * 3. Fold Cyrillic/Greek confusables to Latin
 * 4. Normalize curly quotes and guillemets to ASCII quotes
 */
export function canonicalize(raw, { preserveNewlines = true } = {}) {
  let s = String(raw ?? '').normalize('NFKC');
  s = s.replace(/\p{Cf}/gu, '');
  // Fold confusables only when non-ASCII letters are present (fast path for pure ASCII).
  if (/[\u0370-\u04FF]/.test(s)) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      out += CONFUSABLES.get(ch) ?? ch;
    }
    s = out;
  }
  s = s
    .replace(/[\u201C\u201D\u201E\u00AB\u00BB]/g, '"')
    .replace(/[\u2018\u2019\u201A]/g, "'");
  if (preserveNewlines) {
    s = s.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ');
  } else {
    s = s.replace(/\s+/g, ' ');
  }
  return s.trim();
}

/** Lowercase, single-line canonical text for exact/substring comparisons. */
export function normLabel(raw) {
  return canonicalize(raw, { preserveNewlines: false }).toLowerCase();
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'from', 'with',
  'this', 'that', 'these', 'those', 'is', 'are', 'was', 'were', 'be', 'been',
  'it', 'its', 'my', 'your', 'our', 'their', 'me', 'you', 'i', 'we', 'they',
  'and', 'or', 'but', 'if', 'then', 'so', 'as', 'into', 'out', 'up', 'down',
  'now', 'here', 'there', 'button', 'link', 'tab', 'menu', 'field', 'box',
  'input', 'dropdown', 'option', 'checkbox', 'radio', 'page', 'item', 'icon',
]);

/** Tokenize canonical text into lowercase alphanumeric words, optionally dropping stopwords. */
export function tokenize(raw, { dropStopwords = true } = {}) {
  const clean = normLabel(raw).replace(/[^a-z0-9]+/g, ' ').trim();
  if (!clean) return [];
  const toks = clean.split(' ').filter((t) => t.length > 0);
  return dropStopwords ? toks.filter((t) => !STOPWORDS.has(t) && t.length > 1) : toks;
}
