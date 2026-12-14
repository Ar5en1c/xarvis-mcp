// SPDX-License-Identifier: Apache-2.0
// Tier 1 lexical baseline: rank Tier 0 candidates for a goal with BM25 over each candidate's name, context, role and
// value, plus a few structural priors (covered, disabled, off screen, and a role that fits the goal's verb). Deterministic,
// no model, no synonyms or tuning on the benchmark goals: the constants below were set before the first run.
const STOP = new Set('a an the to of in on for and or is are be it this that with my me i you your at by from as into then please'.split(' '));
export const tokens = (s) => (s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9$ ]+/g, ' ').split(/\s+/)
  .filter((w) => w && !STOP.has(w)).map((w) => w.replace(/(ies)$/, 'y').replace(/(ing|ed|es|s)$/, '') || w);

const VERB_ROLES = [
  [/\b(type|enter|fill|write|search|put|set (?:the )?(?:name|email|phone))\b/, ['textbox', 'searchbox', 'combobox', 'spinbutton']],
  [/\b(check|tick|toggle|enable|disable|turn on|turn off|opt|subscribe|unsubscribe)\b/, ['checkbox', 'switch', 'radio', 'menuitemcheckbox']],
  [/\b(choose|select|pick|sort)\b/, ['combobox', 'option', 'radio', 'listbox']],
  [/\b(open|go|navigate|view|read|visit|show)\b/, ['link', 'tab', 'button', 'treeitem']],
  [/\b(click|press|submit|add|remove|delete|save|confirm|cancel|apply|approve|upvote|reply|resolve|buy)\b/, ['button', 'link', 'clickable', 'menuitem']],
];

export function rankLexical(goal, cands, { k1 = 1.2, b = 0.75 } = {}) {
  const act = cands.filter((c) => c.kind === 'act');
  const docs = act.map((c) => {
    // Field weights: the name counts twice, context and value once, the role once.
    const t = [...tokens(c.name), ...tokens(c.name), ...tokens(c.ctx), ...tokens(c.val), ...tokens((c.opts ?? []).join(' ')), ...tokens(c.role)];
    const tf = new Map(); for (const w of t) tf.set(w, (tf.get(w) ?? 0) + 1);
    return { c, tf, len: t.length };
  });
  const N = docs.length, avg = docs.reduce((s, d) => s + d.len, 0) / Math.max(1, N);
  const df = new Map(); for (const d of docs) for (const w of d.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const q = [...new Set(tokens(goal))];
  const g = goal.toLowerCase();
  const fitRoles = new Set(VERB_ROLES.filter(([re]) => re.test(g)).flatMap(([, r]) => r));
  const scored = docs.map((d) => {
    let s = 0;
    for (const w of q) {
      const f = d.tf.get(w); if (!f) continue;
      const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg));
    }
    if (fitRoles.has(d.c.role)) s += 0.5;
    if (d.c.occ) s -= 2;
    if (d.c.st?.includes('disabled')) s -= 1;
    if (!d.c.vp) s -= 0.1;
    return { i: d.c.i, s };
  });
  // Ties keep document order.
  return scored.sort((x, y) => y.s - x.s || x.i - y.i).map((x) => x.i);
}

/** Reciprocal rank fusion of several rankings (lists of candidate ids, best first). */
export function rrf(lists, k = 60) {
  const sc = new Map();
  for (const l of lists) l.forEach((id, r) => sc.set(id, (sc.get(id) ?? 0) + 1 / (k + r + 1)));
  return [...sc.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id);
}
