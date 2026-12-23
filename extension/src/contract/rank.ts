// SPDX-License-Identifier: Apache-2.0
// Tier 1 lexical ranking for a goal aware snapshot: BM25 over each snapshot item's words plus one structural prior (a
// kind that fits the goal's verb). Pure and deterministic, no model. Ported from eval/compress/rank.mjs (the measured
// baseline: recall@25 40/48 on eval/compress), with the same constants, which were set before the first benchmark run.
import type { Kind } from './contract.ts';

const STOP = new Set('a an the to of in on for and or is are be it this that with my me i you your at by from as into then please'.split(' '));

/** Lower case words, stop words dropped, a light suffix strip (plural, -ing, -ed). */
export const words = (s: string | undefined): string[] => (s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9$ ]+/g, ' ').split(/\s+/)
  .filter((w) => w && !STOP.has(w)).map((w) => w.replace(/(ies)$/, 'y').replace(/(ing|ed|es|s)$/, '') || w);

/** A goal about price ("cheapest", "under $50") should find amounts, which share no word with it: both get this word. */
const PRICE = 'price';
const PRICE_GOAL = /\b(cheap\w*|price\w*|pricing|cost\w*|expensive|least|lowest|budget|afford\w*)\b|[$\u20ac\u00a3]\s?\d/i;
const AMOUNT = /[$\u20ac\u00a3]\s?\d|\d\s?(?:\u20ac|USD|EUR|GBP)\b/;

const VERB_KINDS: [RegExp, Kind[]][] = [
  [/\b(type|enter|fill|write|search|put|set (?:the )?(?:name|email|phone))\b/, ['input', 'textarea', 'combobox']],
  [/\b(check|tick|toggle|enable|disable|turn on|turn off|opt|subscribe|unsubscribe)\b/, ['checkbox', 'radio']],
  [/\b(choose|select|pick|sort)\b/, ['select', 'combobox', 'radio']],
  [/\b(open|go|navigate|view|read|visit|show)\b/, ['link', 'button']],
  [/\b(click|press|submit|add|remove|delete|save|confirm|cancel|apply|approve|upvote|reply|resolve|buy)\b/, ['button', 'link']],
];

/** One thing to rank: its text fields, the name counted twice. kind is absent for text lines. */
export interface RankDoc { name: string; ctx?: string; extra?: string; kind?: Kind; disabled?: boolean; inViewport: boolean }

/** A score per doc, same order as docs. Higher is more relevant to the goal; 0 means no word in common. */
export function scoreForGoal(goal: string, docs: RankDoc[], k1 = 1.2, b = 0.75): number[] {
  const priced = PRICE_GOAL.test(goal);
  const tfs = docs.map((d) => {
    const t = [...words(d.name), ...words(d.name), ...words(d.ctx), ...words(d.extra), ...words(d.kind)];
    if (priced && AMOUNT.test(d.name)) t.push(PRICE, PRICE);
    const tf = new Map<string, number>();
    for (const w of t) tf.set(w, (tf.get(w) ?? 0) + 1);
    return { tf, len: t.length };
  });
  const N = docs.length;
  const avg = tfs.reduce((s, d) => s + d.len, 0) / Math.max(1, N);
  const df = new Map<string, number>();
  for (const d of tfs) for (const w of d.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const q = [...new Set([...words(goal), ...(priced ? [PRICE] : [])])];
  const g = goal.toLowerCase();
  const fit = new Set(VERB_KINDS.filter(([re]) => re.test(g)).flatMap(([, k]) => k));
  return docs.map((d, i) => {
    let s = 0;
    const { tf, len } = tfs[i];
    for (const w of q) {
      const f = tf.get(w);
      if (!f) continue;
      const n = df.get(w)!;
      s += Math.log(1 + (N - n + 0.5) / (n + 0.5)) * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / avg));
    }
    // The priors only order items that share a word with the goal; an item with no word in common stays at 0.
    if (s > 0) {
      if (d.kind && fit.has(d.kind)) s += 0.5;
      if (d.disabled) s -= 1;
      if (!d.inViewport) s -= 0.1;
      // Still above every item with no word in common.
      s = Math.max(0.01, s);
    }
    return s;
  });
}
