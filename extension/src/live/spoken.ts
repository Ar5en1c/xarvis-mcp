// SPDX-License-Identifier: Apache-2.0
// Checks that tie the model's actions to what was actually said. Pure code, no model: when a one step command is finished,
// and whether a value about to be typed came from the person.
import type { Action, IndexEntry } from '../contract/contract.ts';
import { words } from '../contract/rank.ts';
import { spokenUrl, tidy } from './intent.ts';

const ONE = /^(?:click|press|tap|hit|open|go to|visit|show|set|change|turn|switch|check|uncheck|tick|untick|enable|disable|select|choose|pick|apply|add|remove|type|enter|put|sort|filter|mark|play|pause|expand|collapse|close|accept|search|find|look)\b/i;
const NUM: Record<string, string> = Object.fromEntries('zero one two three four five six seven eight nine ten eleven twelve'.split(' ').map((w, i) => [w, String(i)]));
const MONTHS = 'january february march april may june july august september october november december'.split(' ');

/** Lower case words with spoken punctuation joined ("sam at example dot com"), number words as digits, ranges as 6-9. */
export function spokenWords(s: string): string {
  return ' ' + s.toLowerCase().replace(/[,;!?"“”]|\.(?=\s|$)/g, ' ').replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g, (w) => NUM[w])
    .replace(/\s+at\s+(?=\S+\s+dot\s+|\S+\.(?:com|org|net|io|ai|app|dev|co|edu)\b)/g, '@').replace(/\s+dot\s+/g, '.').replace(/\$\s*(?=\d)/g, '').replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/(\d+)(?:st|nd|rd|th)\b/g, '$1').replace(/(\d+)\s+(?:to|through|or)\s+(\d+)/g, '$1-$2').replace(/\s+/g, ' ').trim() + ' ';
}

/** One command that one action finishes: "apply the filters", "set the price to 500". Not a list of values, not a search for something. */
export function isOneStep(clause: string): boolean {
  const c = spokenWords(tidy(clause)).trim();
  return ONE.test(c) && oneThing(c);
}
/** Not a list of values: at most one "to", "is" or "as", no "and". */
export function oneThing(c: string): boolean {
  if (c.split(' ').length > 14) return false;
  return (c.match(/ (?:to|is|as) /g)?.length ?? 0) <= (/ to (?:the |my |your )?(?:cart|bag|list|page|bottom|top|favorites|wishlist)\b/.test(c) ? 2 : 1) && !/ and /.test(c.replace(/^\S+ /, ' '));
}

/** Whether a clause points back at the one before it ("open it", "click that one"). Not "tickets that are resolved". */
export const pointsBack = (clause: string): boolean => /\b(?:it|them|those|this one|that one|the first one|there)\b|^(?:\S+ )?that\b|\bthat$/i.test(tidy(clause)) && !/\b(?:that|this) (?:page|site|tab)\b/i.test(clause);

const share = (a: string[], b: Set<string>): number => (a.length ? a.filter((w) => b.has(w)).length / a.length : 0);

const FILLER = /^(?:set|chang|change|select|choos|choose|pick|put|enter|typ|type|fill|show|only|just|filter|sort|mak|make|field|box|menu|option|dollar|\$|all|of|up|can|will|new)$/;

/** True when this action, which ran, is what the one step command asked for. */
export function achieves(clause: string, a: Action, label: string): boolean {
  const said = spokenWords(clause), c = new Set(words(said)), l = [...new Set(words(spokenWords(label)))];
  if (a.action === 'click') { const own = [...c].filter((w) => !/^(?:click|press|tap|hit|open|go|show|page|button|link|tab|me|up|item|on)$/.test(w)); return l.length > 0 && (share(l, c) >= 0.6 || share(own, new Set(l)) >= 0.6); }
  // Typing a query does not run the search.
  if (a.action === 'fill' && /^(?:search|find|look)\b/i.test(tidy(clause))) return false;
  if (a.action === 'fill' || a.action === 'select') {
    // "set the city to Lisbon the date December 24": what this value and field leave unexplained is another thing to do.
    const used = new Set([...l, ...words(spokenWords(a.value))]), left = [...c].filter((w) => !used.has(w) && !FILLER.test(w));
    return !!a.value && wasSaid(a.value, clause) && left.length < 3 && !left.some((w) => /^\d+$/.test(w));
  }
  if (a.action === 'check') return share(l, c) >= 0.5;
  return false;
}

/** Whether every number in a command is in what was just done. One that isn't is another thing that was asked for. */
export function answersNumbers(clause: string, label: string, value: string): boolean {
  const has = spokenWords(`${label} ${value}`);
  return (spokenWords(clause).match(/\d[\d.,-]*/g) ?? []).every((n) => has.includes(n));
}

/** Whether a typed value came from the person: its words, its number or its date are in what was said. */
export function wasSaid(value: string, heard: string): boolean {
  const said = spokenWords(heard), v = spokenWords(value).trim();
  if (!v) return true;
  if (said.includes(` ${v} `)) return true;
  const d = v.match(/^(\d{4})-(\d{2})-(\d{2})$/) ?? (() => { const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? ['', m[3], m[1], m[2]] : null; })();
  if (d) {
    const m = MONTHS[Number(d[2]) - 1], day = String(Number(d[3]));
    return !!m && (said.includes(` ${m} ${day} `) || said.includes(` ${day} ${m} `) || said.includes(` ${day} of ${m} `)) && (said.includes(` ${d[1]} `) || !/\b(?:19|20)\d\d\b/.test(said));
  }
  if (spokenUrl(v) && said.includes(v.replace(/^https?:\/\//, '').replace(/\/$/, ''))) return true;
  const digits = v.replace(/\D/g, '');
  if (digits.length >= 4 && /^[\d\s().+-]+$/.test(v)) return said.replace(/\D/g, '').includes(digits);
  const w = v.replace(/[^\p{L}\p{N}@.$%+-]+/gu, ' ').trim().split(' ').filter(Boolean);
  return w.length > 0 && w.every((x) => said.includes(` ${x} `));
}

/**
 * Whether an answer about to be given on a form (typed, chosen or ticked) came from the person. A choice may use other
 * words than they did ("cheapest" for "Price: low to high"), so it needs one word of theirs in the choice or its field,
 * and every number in it. "Yes" on a question nobody mentioned has neither.
 */
export function answerWasSaid(a: Action, label: string, entry: IndexEntry | undefined, heard: string): boolean {
  if (a.action === 'fill') return wasSaid(a.value, heard) || asksToWrite(heard);
  const ticks = a.action === 'check' || (a.action === 'click' && (entry?.kind === 'checkbox' || entry?.kind === 'radio'));
  const said = new Set(words(spokenWords(heard)));
  // "Add Aero 13 to cart" needs a word of its own to have been said. Buttons that only move the page along do not.
  if (a.action === 'click' && /^(?:add|buy|order|book|reserve|send|post|publish|share|save|remove|delete|follow|unfollow|subscribe|like|upvote|join|invite|accept|submit|apply now|sign)\b/i.test(label)) return words(spokenWords(label)).some((w) => said.has(w) && !GENERIC.has(w));
  if (a.action !== 'select' && !ticks) return true;
  const choice = ticks ? label : a.value;
  if (/\d/.test(choice) && !wasSaid(choice, heard) && !(choice.match(/\d+/g) ?? []).every((n) => said.has(n))) return false;
  const shared = (t: string): number => new Set(words(spokenWords(t)).filter((w) => said.has(w) && !GENERIC.has(w))).size;
  // The question around a "Yes" is long, so one word in common ("work") is not enough to have meant it.
  return shared(choice) > 0 || shared(label) > 0 || (ticks && shared(entry?.ctx ?? '') >= 2);
}
/** What was done lately, for a correction that points back at it. */
export interface Did { action: string; label: string; value: string }
/**
 * "make that 600" as plain commands: the last value of the same kind that was set, set again, and what applied it
 * pressed again. Null when nothing before it fits, and then the model reads the sentence itself.
 */
export function correction(clause: string, did: Did[]): string[] | null {
  const v = tidy(clause).match(/^(?:no |oh |actually |sorry )*(?:make|change) (?:that|it)(?: to| into| be)? (.+)$/i)?.[1]?.trim();
  if (!v) return null;
  const num = (s: string): boolean => /^\D{0,2}\d[\d,.]*\D{0,9}$/.test(s.trim());
  const at = did.map((d, i) => ((d.action === 'fill' || d.action === 'select') && d.value && num(d.value) === num(v) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  if (at < 0) return null;
  const applied = did.slice(at + 1).filter((d) => d.action === 'click' && /^(?:apply|filter|search|update|refresh|go|show results)\b/i.test(d.label)).map((d) => `click ${d.label}`);
  return [`set the ${did[at].label.replace(/\s*[(*:].*$/, '')} to ${v}`, ...new Set(applied)];
}

/** Words too common in commands and questions to show that this one was meant. */
const GENERIC = new Set(['set', 'fill', 'my', 'name', 'form', 'page', 'whole', 'me', 'show', 'only', 'yes', 'no', 'select', 'choose', 'add', 'all', 'have', 'do', 'will', 'can']);

/** The person asked for words to be written for them, so the value will be new text. */
export const asksToWrite = (heard: string): boolean => /\b(?:write|draft|compose|reply|respond|summari[sz]e|rewrite|describe|explain|come up with|make up|generate)\b/i.test(heard);
