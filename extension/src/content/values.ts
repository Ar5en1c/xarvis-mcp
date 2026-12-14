// SPDX-License-Identifier: Apache-2.0
// Pure value normalizers for fill (no DOM), so unit tests can import them.

/** Best effort normalization to the HH:MM (24 hour) a time input needs: "9:37 PM" -> "21:37", "12:05 am" -> "00:05". */
export function toTime24(v: string): string {
  const s = v.trim();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?$/i);
  if (!m) return /^\d{1,2}:\d{2}$/.test(s) ? s.padStart(5, '0') : s;
  let h = Number(m[1]) % 12;
  if (m[4].toLowerCase() === 'p') h += 12;
  return `${String(h).padStart(2, '0')}:${m[2]}${m[3] ? `:${m[3]}` : ''}`;
}
