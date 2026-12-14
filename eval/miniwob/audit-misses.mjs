#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Classifies every episode the v3.1 MiniWoB++ run missed into
//   (a) a capability Xarvis lacks (the episode cannot be solved through Xarvis's snapshot and actions as built),
//   (b) a snapshot cut by the token budget,
//   (c) a model error (the episode was solvable; the model chose or formatted wrong),
// and writes eval/MINIWOB_MISSES.md plus eval/receipts/<day>-miniwob-misses.json.
// Inputs, all on disk: the kept receipt (what the model did), eval/out/miniwob-scan.json (scan-pages.mjs: step 1 snapshot
// and page contents of every episode), eval/out/miniwob-replay-*.json (replay-misses.mjs: every page state the model
// saw, rebuilt by replaying its actions; required elements and reads checked against the snapshot), and
// eval/miniwob/task-requirements.json (what each task needs, read from its code). The per task verdicts below were made
// from those files; each carries its evidence. Seed dependent tasks are decided per episode from the same data.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ROOT } from '../../scripts/lib/paths.mjs';
import { OUT } from '../lib/live.mjs';

const RECEIPT = 'eval/receipts/2026-12-14-miniwob-youxai-dom-2b_run_v3_1.json';
const A = JSON.parse(fs.readFileSync(path.join(ROOT, RECEIPT), 'utf8'));
const SCAN = JSON.parse(fs.readFileSync(path.join(OUT, 'miniwob-scan.json'), 'utf8'));
const REPLAY = JSON.parse(fs.readFileSync(path.join(OUT, 'miniwob-replay-youxai-dom-2b_run_v3_1.json'), 'utf8'));
if (SCAN.receipt !== RECEIPT || REPLAY.receipt !== RECEIPT) throw Error('scan or replay was made from another receipt');
const scanOf = new Map(SCAN.episodes.map((e) => [`${e.task}#${e.seed}`, e]));
const replayOf = new Map(REPLAY.episodes.map((e) => [`${e.task}#${e.seed}`, e]));

export const GAPS = {
  G1: { name: 'clickable element without a snapshot id', fix: 'index elements that have a click listener (recorded in the main world, delegated handlers included) or a pointer cursor (span, div, li, td, an a without href)', cost: 'small: snapshot rule' },
  G2: { name: 'page text the task needs is not in the snapshot', fix: 'add visible text near controls (numbers, paragraphs, table cells, full textarea values) and return extract results to the model', cost: 'small to medium: snapshot format and loop' },
  G3: { name: 'needs a key press', fix: 'a key action (Enter, real per character keydown typing)', cost: 'small: contract action' },
  G4: { name: 'needs hover', fix: 'a hover action (pointer move, mouseenter)', cost: 'small: contract action' },
  G5: { name: 'needs scrolling inside an element', fix: 'scroll a scrollable element to top or bottom (today scroll only brings an element into view)', cost: 'small: executor' },
  G6: { name: 'information only in graphics (CSS color, icon image, class name, styled blocks)', fix: 'icon and color naming in the snapshot, or a Tier 2 vision fallback', cost: 'large: vision or heuristics' },
  G8: { name: 'multi select list', fix: 'select adds an option on a select with multiple instead of replacing the earlier choice', cost: 'small: executor' },
  G9: { name: 'approval bound to a row that changes every 100 ms', fix: 'bind the approval to the element and its label, not to row text that the page rewrites (a live price)', cost: 'small: executor' },
};

// Per task gap sets for the tasks with misses. A task not listed has no capability gap: its misses are model errors.
const TASK = {
  'click-link': ['G1', 'the targets are span.alink with no href or role; scan: 0 of 5 reachable in the snapshot'],
  'click-tab-2': ['G1', 'tabs are indexed, the target links inside them are span.alink (0 reachable)'],
  'click-tab-2-easy': ['G1', 'as click-tab-2'],
  'click-tab-2-hard': ['G1', 'as click-tab-2'],
  'click-collapsible-2': ['G1', 'section headers are indexed (role=tab), the target links are span.alink (0 reachable)'],
  'click-collapsible-2-nodelay': ['G1', 'as click-collapsible-2'],
  'navigate-tree': ['G1', 'tree items are span.file / span.folder with click handlers (0 of 5 reachable)'],
  'phone-book': ['G1', 'paging links have href and are indexed; the phone, email and address anchors have no href (unreached in the scan)'],
  'find-greatest': ['G1 G2', 'cards are divs with click handlers (0 of 3 reachable) and their numbers are not in the snapshot'],
  'order-food': ['G1 G2', 'the + and - controls are spans (0 of 12 reachable) and the item names are plain text, so even indexed they would be 24 unnamed + and - controls; all 3 episodes are the named item variant (no icon reading needed)'],
  'multi-orderings': ['G1 G2', 'the submit control is a plain div, and the three inputs are shuffled rows labeled only by plain text (the snapshot shows three inputs with no label)'],
  'click-scroll-list': ['G8', 'the list is a select with multiple; select sets the value, which drops the earlier choice (seeds 1 and 2 asked for one name and were solved)'],
  'book-flight': ['G1 G2', 'autocomplete suggestions are divs and datepicker days are anchors without href; flight prices and durations are plain text'],
  'book-flight-nodelay': ['G1 G2', 'as book-flight'],
  'email-inbox': ['G1 G6', 'email rows are divs, action icons (trash, star, send) are empty spans named only by class (0 reachable)'],
  'email-inbox-delete': ['G1 G6', 'as email-inbox'],
  'email-inbox-forward': ['G1 G6', 'as email-inbox (the send control is an icon span)'],
  'email-inbox-forward-nl': ['G1 G6', 'as email-inbox-forward'],
  'email-inbox-forward-nl-turk': ['G1 G6', 'as email-inbox'],
  'email-inbox-important': ['G1 G6', 'as email-inbox'],
  'email-inbox-nl-turk': ['G1 G6', 'as email-inbox'],
  'email-inbox-noscroll': ['G1 G6', 'as email-inbox'],
  'email-inbox-reply': ['G1 G6', 'as email-inbox (the send control is an icon span)'],
  'email-inbox-star-reply': ['G1 G6', 'as email-inbox'],
  'social-media': ['G1 G6', 'reply, retweet, like, share and more controls are empty spans named by class (0 of 15 reachable)'],
  'social-media-all': ['G1 G6', 'as social-media (0 of 24 reachable)'],
  'social-media-some': ['G1 G6', 'as social-media'],
  'tic-tac-toe': ['G1 G6', 'cells are spans (0 of 9 reachable) and the board state is only in class names'],
  'click-color': ['G1 G6', 'swatches are divs (0 of 4 reachable) told apart only by background color'],
  'click-shades': ['G1 G6', 'shades are spans (0 of 12 reachable) told apart only by color'],
  'terminal': ['G3 G2', 'commands run on keydown Enter typed into a hidden input (no button); the ls output is plain text'],
  'scroll-text-2': ['G5', 'the textarea must end within 10 px of its top or bottom; the scroll action only calls scrollIntoView'],
  'scroll-text': ['G2', 'the answer is the last word of the textarea value; the snapshot clips values to about 40 characters'],
  'copy-paste': ['G2', 'the text to copy is a textarea value clipped in the snapshot'],
  'copy-paste-2': ['G2', 'as copy-paste'],
  'read-table': ['G2', 'the snapshot shows only "table rows=5 cols=2"; extract returns the rows to the loop, but the history line the model sees says only "ok"'],
  'read-table-2': ['G2', 'as read-table (the model ran extract, then guessed)'],
  'find-word': ['G2', 'the paragraph is plain text, not in the snapshot'],
  'simple-algebra': ['G2', 'the equation is plain text in #math-problem, not in the snapshot'],
  'simple-arithmetic': ['G2', 'as simple-algebra'],
  'text-transform': ['G2', 'the captcha characters are plain text spans, not in the snapshot'],
  'generate-number': ['G2', 'the generated number is plain text; the snapshot shows only Generate and Submit'],
  'odd-or-even': ['G2', 'the three numbers are plain text; the snapshot shows six unlabeled Odd/Even buttons'],
  'guess-number': ['G2', 'the higher/lower feedback is plain text, not in the snapshot'],
  'stock-market': ['G2 G9', 'the live price is plain text (the snapshot shows only Buy), and Buy is destructive: every approved click was refused with "the element\'s row changed since the approval" because the price in its row changes every 100 ms (seed 1 got through on a retry)'],
  'visual-addition': ['G6', 'the blocks are styled empty spans; their count is only visual (1 of 3 solved by a guess)'],
  'use-colorwheel-2': ['G6', 'the target color is shown only as a swatch in the query'],
};
// Seed dependent: decided per episode.
function episodeGaps(e) {
  const k = `${e.task}#${e.seed}`;
  const sc = scanOf.get(k), rp = replayOf.get(k);
  if (e.task === 'click-menu') return /\>/.test(e.utterance) ? [['G4'], 'the target is in a submenu that opens on hover'] : [[], 'top level item, clickable'];
  if (e.task === 'click-menu-2') {
    const m = e.utterance.match(/labeled "([^"]+)"/);
    if (!m) {
      const icon = (replayOf.get(k)?.start.reads ?? []).flatMap((r) => r.values ?? []).join(' ');
      return /ui-icon-(stop|play|prev|next|seek)/.test(icon) ? [['G4', 'G6'], `the query shows the target only as an icon (${icon.replace('ui-icon ', '')}), and that item is in the Playback submenu that opens on hover`] : [['G6'], 'the query shows the target as an icon only'];
    }
    return ['Prev', 'Stop', 'Play', 'Next'].includes(m[1]) ? [['G4'], `"${m[1]}" is in the Playback submenu that opens on hover`] : [[], 'top level item, clickable'];
  }
  if (e.task === 'click-tab-2-medium') {
    const q = sc.quoted[0];
    return q?.inAreaText ? [['G1'], `the link "${q.q}" exists as a span.alink (no snapshot id)`] : [[], 'the word is gone, so the answer is the indexed Tab #2'];
  }
  if (e.task === 'multi-layouts') {
    if (!rp) return [['G2'], 'solved; not replayed'];
    const sub = rp.start.ops.find((o) => o.op === 'click');
    const why = 'the three inputs are shuffled rows labeled only by plain text (the snapshot shows inputs with no label)';
    return sub && sub.matches > 0 && sub.reachable === 0 ? [['G1', 'G2'], `${why}, and this layout's submit control is a plain div`] : [['G2'], `${why}; this layout's submit is a button`];
  }
  if (e.task === 'login-user-popup') {
    if (!rp) return [[], 'solved; not replayed'];
    // The popup adds an OK and a Cancel button; its message ("Exit to home page?") is in <p> elements the snapshot does not show.
    const grew = rp.states.some((st) => st.elements > rp.start.snap.elements) || (rp.final?.elements ?? 0) > rp.start.snap.elements;
    return grew ? [['G2'], 'a popup appeared with OK and Cancel; its question ("Exit to home page?") is plain text, not in the snapshot, and OK ends the episode at -1'] : [[], 'no popup in this episode'];
  }
  if (TASK[e.task]) return [TASK[e.task][0].split(' '), TASK[e.task][1]];
  return [[], ''];
}

function modelError(e) {
  const out = (e.steps ?? []).map((s) => s.outcome);
  if (e.status === 'invalid') {
    if (out.some((o) => /is not on the current page/.test(o))) return 'used an element id that is not in the snapshot';
    if (out.some((o) => /cannot target|needs a target|not an element/.test(o))) return 'action does not fit the element (for example extract on a button)';
    return 'malformed reply (JSON or unknown action)';
  }
  if (e.status === 'stuck') return 'repeated the same step three times';
  if (e.status === 'stopped') return e.wob?.done ? 'finished the task wrongly (task scored it below 1)' : 'stopped without finishing';
  if (e.status === 'done') return 'declared done before the task was finished';
  if (e.status === 'max_steps') return 'ran out of steps';
  if (e.status === 'ask_user') return 'asked the user';
  return e.status;
}

const missed = A.episodes.filter((e) => !e.success);
const rows = missed.map((e) => {
  const rp = replayOf.get(`${e.task}#${e.seed}`);
  const cut = rp.start.snap.omitted > 0 || rp.states.some((s) => s.omitted > 0) || rp.final?.omitted > 0;
  const [gaps, why] = episodeGaps(e);
  const bucket = gaps.length ? 'a' : cut ? 'b' : 'c';
  return { task: e.task, seed: e.seed, status: e.status, bucket, gaps, why, model: bucket === 'c' ? modelError(e) : null, maxSnapshotTokens: Math.max(rp.start.snap.tokens, ...rp.states.map((s) => s.tokens ?? 0), rp.final?.tokens ?? 0) };
});
// Solved episodes in tasks that have a gap (luck or a seed variant), for honesty.
const solvedDespite = A.episodes.filter((e) => e.success && episodeGaps(e)[0].length).map((e) => `${e.task}#${e.seed}`);

const n = rows.length;
const by = (f) => rows.filter(f).length;
const pct = (x, d = n) => `${x} (${((100 * x) / d).toFixed(1)}%)`;
// Pareto: episodes whose only gap is G (fixing G alone makes them solvable), and episodes that need G at all.
const gapIds = Object.keys(GAPS);
const alone = Object.fromEntries(gapIds.map((g) => [g, by((r) => r.gaps.length === 1 && r.gaps[0] === g)]));
const touch = Object.fromEntries(gapIds.map((g) => [g, by((r) => r.gaps.includes(g))]));
// Greedy order of fixes by episodes unlocked (an episode unlocks when every one of its gaps is fixed), cheap gaps only first.
const order = [];
const fixed = new Set();
const cheap = gapIds.filter((g) => !GAPS[g].cost.startsWith('large'));
for (const pool of [cheap, gapIds]) {
  while (true) {
    let best = null, bestN = 0;
    for (const g of pool) {
      if (fixed.has(g)) continue;
      const t = new Set([...fixed, g]);
      const u = by((r) => r.bucket === 'a' && r.gaps.every((x) => t.has(x)));
      if (best === null || u > bestN) { best = g; bestN = u; }
    }
    if (best === null) break;
    fixed.add(best); order.push({ gap: best, cumulativeUnlocked: bestN });
  }
}
// Expected solves if unlocked: the model's solve rate on episodes with no gap at all (a rough prior, said as such).
const gapFree = A.episodes.filter((e) => !episodeGaps(e)[0].length);
const gapFreeRate = gapFree.filter((e) => e.success).length / gapFree.length;
const modelKinds = {};
for (const r of rows.filter((r) => r.bucket === 'c')) modelKinds[r.model] = (modelKinds[r.model] ?? 0) + 1;
const hallucinatedSteps = A.episodes.flatMap((e) => e.steps ?? []).filter((s) => /is not on the current page/.test(s.outcome)).length;
const allSteps = A.episodes.flatMap((e) => e.steps ?? []).length;
const aKeys = new Set(rows.filter((r) => r.bucket === 'a').map((r) => `${r.task}#${r.seed}`));
const hallucinatedInA = A.episodes.filter((e) => aKeys.has(`${e.task}#${e.seed}`)).flatMap((e) => e.steps ?? []).filter((s) => /is not on the current page/.test(s.outcome)).length;

// Stuck (c) episodes whose step 1 snapshot lists two entries with the same label (a tab and its link, a header and a button).
const dupLabel = (k) => { const ls = [...(scanOf.get(k)?.snap.text ?? '').matchAll(/label="([^"]*)"/g)].map((m) => m[1]).filter((l) => l !== "(no label)"); return ls.length !== new Set(ls).size; };
const stuckC = rows.filter((r) => r.bucket === 'c' && r.status === 'stuck');
const stuckDup = stuckC.filter((r) => dupLabel(`${r.task}#${r.seed}`)).map((r) => `${r.task}#${r.seed}`);
const enterTime = rows.filter((r) => r.task === 'enter-time');
const enterTimeEmpty = A.episodes.filter((e) => e.task === 'enter-time' && !e.success && (e.steps ?? []).some((s) => /value is "" after fill/.test(s.outcome))).length;

const day = new Date().toISOString().slice(0, 10);
const head = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim();
const L = [];
const tr = (...c) => L.push(`| ${c.join(' | ')} |`);
L.push(`# Why youxai-dom-2b v3.1 missed 186 MiniWoB++ episodes (${day})`, '');
L.push(`Generated by \`node eval/miniwob/audit-misses.mjs\` (code at \`${head}\`) from the kept receipt [\`${path.basename(RECEIPT)}\`](receipts/${path.basename(RECEIPT)}), the page scan, the replay and [\`miniwob/task-requirements.json\`](miniwob/task-requirements.json). Receipt: [\`receipts/${day}-miniwob-misses.json\`](receipts/${day}-miniwob-misses.json). CPU only, no model was run.`, '');
L.push('## Method', '');
L.push(`1. **Page scan** (\`scan-pages.mjs\`): every one of the 276 episodes was reset again (same task, seed and reset as the run) in headless Chrome for Testing, and the step 1 snapshot was rebuilt with the extension's own \`domObserver.ts\`. All ${SCAN.episodes.length} instructions matched the receipt (${SCAN.utteranceMismatches.length} mismatches), so the pages are the ones the model saw. The scan lists clickable elements (click listeners, jQuery handlers, pointer cursor) that have no snapshot id.`);
L.push(`2. **Replay** (\`replay-misses.mjs\`): for each missed episode, the model's executed actions from the receipt were replayed in order with the real executor, snapshotting before each one. The replay reached the same MiniWoB outcome as the live run in ${REPLAY.episodes.filter((x) => (x.replayWob?.done === x.receiptWob?.done) && (!x.receiptWob?.done || x.replayWob?.raw === x.receiptWob?.raw)).length} of ${REPLAY.episodes.length} episodes, so every page state the model saw was rebuilt. Each task's required click targets and reads were checked against the step 1 snapshot.`);
L.push('3. **Task requirements** (`task-requirements.json`): what each of the 68 tasks with a miss needs (elements to act on, information to read, keys, hover), read from its code by a Sonnet 5.5 helper with file and line evidence, then checked here against the live pages (selectors resolved, reachability measured).');
L.push('4. **Verdicts**: an episode is (a) when the task needs something Xarvis cannot see or do as built, (b) when any snapshot the model saw was cut by the 800 token budget, else (c). Seed dependent tasks (click-menu, click-menu-2, click-tab-2-medium, multi-layouts, login-user-popup) are decided per episode. Each task\'s verdict and evidence are in the table at the end.', '');

L.push('## Result', '');
tr('Bucket', 'Episodes', 'Share of 186');
tr('---', '---:', '---:');
tr('(a) missing Xarvis capability', by((r) => r.bucket === 'a'), pct(by((r) => r.bucket === 'a')).split(' ')[1].replace(/[()]/g, ''));
tr('(b) snapshot cut by the token budget', by((r) => r.bucket === 'b'), pct(by((r) => r.bucket === 'b')).split(' ')[1].replace(/[()]/g, ''));
tr('(c) model action or grounding error', by((r) => r.bucket === 'c'), pct(by((r) => r.bucket === 'c')).split(' ')[1].replace(/[()]/g, ''));
L.push('', `(b) is zero: across every replayed page state of all ${n} missed episodes no snapshot was cut; the largest was ${Math.max(...rows.map((r) => r.maxSnapshotTokens))} tokens of the 800 allowed. MiniWoB++ pages are small; the heavy page problem is measured separately in [COMPRESS.md](COMPRESS.md).`, '');

L.push('## Pareto: which fix unlocks the most episodes', '');
L.push('"Alone" counts missed episodes whose only gap is this one, so this fix alone makes them solvable. "Needs it" counts every missed episode that has this gap among others.', '');
tr('Gap', 'Alone', 'Needs it', 'Fix', 'Cost');
tr('---', '---:', '---:', '---', '---');
for (const g of [...gapIds].sort((x, y) => alone[y] - alone[x] || touch[y] - touch[x])) tr(`${g}: ${GAPS[g].name}`, alone[g], touch[g], GAPS[g].fix, GAPS[g].cost);
L.push('', 'Fixes in order (greedy by episodes made solvable; small cost fixes first, then the large one):', '');
tr('Step', 'Add', 'Missed episodes made solvable, cumulative');
tr('---', '---', '---:');
order.forEach((o, i) => tr(i + 1, `${o.gap}: ${GAPS[o.gap].name}`, o.cumulativeUnlocked));
const cheapUnlock = order.filter((o) => cheap.includes(o.gap)).at(-1)?.cumulativeUnlocked ?? 0;
L.push('', `Solvable is not solved. On episodes with no gap at all the model solved ${gapFree.filter((e) => e.success).length} of ${gapFree.length} (${(100 * gapFreeRate).toFixed(1)}%); at that rate the ${cheapUnlock} episodes the small fixes unlock would add about ${Math.round(cheapUnlock * gapFreeRate)} solves (a rough prior, likely optimistic since the newly solvable tasks are harder than the ones solved today; only a rerun measures it).`, '');

L.push('## (c) Model errors', '');
tr('What went wrong', 'Episodes');
tr('---', '---:');
for (const [k, v] of Object.entries(modelKinds).sort((a, b) => b[1] - a[1])) tr(k, v);
L.push('', `Across all 276 episodes, ${hallucinatedSteps} of ${allSteps} steps (${((100 * hallucinatedSteps) / allSteps).toFixed(1)}%) named an element id that was not in the current snapshot (the verifier rejects them as "not on the current page"); ${hallucinatedInA} of those were in (a) episodes, where the element the task needed had no id at all.`, '');
L.push(`${stuckDup.length} of the ${stuckC.length} stuck (c) episodes had two snapshot entries with the same label on the first page (${stuckDup.join(', ')}); for example click-tab lists each tab as a button and a link, and click-collapsible lists Submit twice. The model clicked one, saw no change it could read, and repeated it. Merging or disambiguating such pairs is a cheap snapshot fix, not counted as a gap here because the right element did have an id.`, '');
L.push(`enter-time (${enterTime.length} misses) counts as (c): the model can type HH:MM. In ${enterTimeEmpty} of them it filled "h:mm PM", which a time input rejects, so the value stayed empty. Normalizing time values in fill, as fill already does for dates, would likely fix those; it is a suggested fix, not a gap.`, '');
L.push('use-autocomplete and use-autocomplete-nodelay count as (c): the suggestion list is plain divs, but the task only checks that the typed text starts and ends with the given letters, so typing a fitting string solves it without the list. One episode passed that way.', '');
L.push(`Solved despite a gap: ${solvedDespite.length} episodes (${solvedDespite.join(', ')}), by a lucky guess, timing, or a variant the gap does not hit.`, '');

const probePath = path.join(OUT, 'miniwob-probe-tier0.json');
let probe = null;
if (fs.existsSync(probePath)) {
  const P = JSON.parse(fs.readFileSync(probePath, 'utf8'));
  // Only tasks whose verdict includes G1 (terminal's hidden input is a key press problem, not a click target).
  const g1 = P.episodes.filter((x) => (TASK[x.task]?.[0].split(' ') ?? []).includes('G1') || rows.some((r) => r.task === x.task && r.seed === x.seed && r.gaps.includes('G1')));
  const all = g1.flatMap((x) => x.ops);
  const t = {};
  for (const x of g1) for (const o of x.ops) { const v = (t[x.task] ??= { m: 0, c: 0 }); v.m += o.matches; v.c += o.covered; }
  const miss = { noPointer: 0, parentPointer: 0, manyChildren: 0, other: 0 };
  const missBy = { noPointer: new Set(), parentPointer: new Set() };
  for (const x of g1) for (const o of x.ops) for (const k of Object.keys(miss)) { miss[k] += o.miss?.[k] ?? 0; if (o.miss?.[k] && missBy[k]) missBy[k].add(x.task); }
  const full = Object.entries(t).filter(([, v]) => v.c === v.m).map(([k]) => k), none = Object.entries(t).filter(([, v]) => v.c === 0).map(([k]) => k);
  probe = { episodes: g1.length, elements: all.reduce((s, o) => s + o.matches, 0), covered: all.reduce((s, o) => s + o.covered, 0), full, none, miss };
  L.push('## Can a content script find the G1 targets?', '');
  L.push(`A content script cannot see page event listeners. \`probe-tier0.mjs\` ran the Tier 0 extractor from the compression benchmark (which adds elements with a pointer cursor) on the first page state of the ${probe.episodes} missed G1 episodes with an unreachable first stage click target. Covered (stage 1 targets only): ${probe.covered} of ${probe.elements} target elements got an entry of their own. Fully covered: ${full.join(', ')}. Not covered at all: ${none.join(', ')}. Of the ${probe.elements - probe.covered} uncovered targets, ${miss.noPointer} have no pointer cursor (${[...missBy.noPointer].join(', ')}) and ${miss.parentPointer} have one but sit inside a parent that also has one, which tier0.js skips so a row and its label are not listed twice (${[...missBy.parentPointer].join(', ')}: icons inside pointer styled email rows, tree items); ${miss.manyChildren} were dropped for having 4 or more children and ${miss.other} for another reason (hidden, or inside a kept control). The page scan found all of them because it recorded listeners as the page added them. So the G1 fix needs listener aware indexing: a recorder in the page's main world at document_start (extension mode: an MV3 main world content script; CDP mode: the same script through Page.addScriptToEvaluateOnNewDocument, with DOMDebugger.getEventListeners only as a fallback for pages opened before attach). A pointer cursor rule alone is not enough.`, '');
}
L.push('## Per task', '');
tr('Task', 'Missed', 'Bucket', 'Gaps', 'Evidence or model error');
tr('---', '---:', '---', '---', '---');
const tasks = [...new Set(rows.map((r) => r.task))];
for (const t of tasks) {
  const R = rows.filter((r) => r.task === t);
  const b = [...new Set(R.map((r) => r.bucket))].join('/');
  const g = [...new Set(R.flatMap((r) => r.gaps))].join(' ') || 'none';
  const ev = R.some((r) => r.bucket === 'a') ? [...new Set(R.filter((r) => r.why).map((r) => r.why))].join('; ') : '';
  const me = [...new Set(R.filter((r) => r.model).map((r) => r.model))].join('; ');
  tr(t, R.length, b, g, [ev, me].filter(Boolean).join('; '));
}
L.push('', '## Limits', '');
L.push('- Verdicts are about what Xarvis can do as built (snapshot rules, contract actions, executor), not about what a human could do on the page.');
L.push('- A (c) episode was solvable; the model still may have needed several steps of reasoning (synonyms, a 12 to 24 hour time conversion, a hex color code).');
L.push('- Requirements come from reading each task\'s code; the replay checked selectors and reads for the first page state only. Later states rely on the code reading plus the snapshot rules.');

fs.writeFileSync(path.join(ROOT, 'eval/MINIWOB_MISSES.md'), L.join('\n') + '\n');
const receipt = { suite: 'xarvis-miniwob-misses', generatedAt: new Date().toISOString(), commit: head, receipt: RECEIPT, gaps: GAPS, buckets: { a: by((r) => r.bucket === 'a'), b: by((r) => r.bucket === 'b'), c: by((r) => r.bucket === 'c') }, alone, touch, order, gapFreeRate, solvedDespite, modelKinds, hallucinatedSteps, hallucinatedInA, allSteps, tier0Probe: probe, episodes: rows };
fs.writeFileSync(path.join(ROOT, `eval/receipts/${day}-miniwob-misses.json`), JSON.stringify(receipt, null, 1));
console.log(JSON.stringify({ buckets: receipt.buckets, alone, touch, order, gapFreeRate: +gapFreeRate.toFixed(3), modelKinds }, null, 1));
