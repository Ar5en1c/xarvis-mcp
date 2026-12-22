// SPDX-License-Identifier: Apache-2.0
// Pure snapshot formatter: element descriptors in, the v1 snapshot text and its id index out.
// The DOM walk (domObserver.ts) builds the descriptors; this file owns the exact text format.
import { CONTRACT, SNAPSHOT_MAX_CHARS, SNAPSHOT_MAX_TOKENS, type ElState, type IndexEntry, type Kind, type SnapshotIndex } from './contract.ts';

const A = CONTRACT.snapshot.attributes;
const CLIP = CONTRACT.snapshot.meta_clip;

export interface ElementDesc {
  kind: Kind;
  type?: string;
  label: string;
  val?: string;
  opts?: string[];
  state?: ElState;
  group?: string;
  hint?: string;
  rows?: number;
  cols?: number;
  req?: boolean;
  disabled?: boolean;
  risk?: 'destructive';
  /** Row or container text, kept in the index only (never rendered). */
  ctx?: string;
  /** Visible text when it differs from the label (index only). */
  shown?: string;
  /** Option texts where they differ from the shown labels in opts (index only). */
  optText?: string[];
  inViewport: boolean;
  /** Opaque handle the caller maps back to its element (index in its own list). */
  ref: number;
}

/**
 * ctx: a heading or alert line. text: a block of visible page text that is not part of a control (rendered like a
 * heading line, with the # prefix, but kept after the elements when the budget is short).
 */
export type SnapItem = { t: 'ctx'; prefix: '#' | '!'; text: string; inViewport: boolean; isText?: boolean } | { t: 'el'; el: ElementDesc };

/** Visible text blocks are clipped to this many characters (headings keep meta_clip.context_line). */
export const TEXT_MAX: number = CLIP.text_block;

export interface PageMeta { url: string; title: string; scrollY: number; scrollHeight: number }

export interface SnapshotResult {
  text: string;
  index: SnapshotIndex;
  /** id -> the element's ref, for the caller. */
  refs: Record<string, number>;
  elements: number;
  omitted: number;
  /** Lines for the best matches of a spoken command that did not fit the budget. */
  more?: string;
  chars: number;
  /** estimateTokens(text): an upper bound on the real token count. */
  tokens: number;
}

/**
 * Upper bound on Qwen3.5 tokens for snapshot text (contract snapshot.token_estimate): 1 per ASCII digit, 1 per ASCII
 * punctuation mark or newline, 3 per non ASCII character, 0.6 per ASCII capital letter, 0.25 per lower case ASCII letter or space.
 */
export function estimateTokens(text: string): number {
  let t = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 127) t += 3;
    else if (c >= 65 && c <= 90) t += 0.6;
    else if ((c >= 97 && c <= 122) || c === 32) t += 0.25;
    else t += 1;
  }
  return Math.ceil(t);
}

/** Collapse whitespace, cut to max chars with a trailing ..., escape for a double quoted value. */
/** Labels kept in the snapshot index (and so on approval cards) are clipped to this many characters. */
export const LABEL_MAX = 60;

export function clip(s: string, max: number): string {
  let t = s.replace(/\s+/g, ' ').trim();
  if (t.length > max) t = t.slice(0, Math.max(0, max - 3)).trimEnd() + '...';
  return t;
}
export const quote = (s: string): string => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/** One element line without its id prefix. */
export function elementBody(e: ElementDesc): string {
  const p: string[] = [];
  let head: string = e.kind;
  if (e.kind === 'input' && e.type && e.type !== 'text') head += `[type=${e.type}]`;
  p.push(head);
  p.push(`label=${quote(clip(e.label || '(no label)', A.label.max_chars))}`);
  if (e.val !== undefined && (e.kind === 'input' || e.kind === 'textarea' || e.kind === 'select' || e.kind === 'combobox')) {
    const v = e.kind === 'input' && e.type === 'password' ? (e.val ? '***' : '') : e.val;
    p.push(`val=${quote(clip(v, A.val.max_chars))}`);
  }
  if (e.opts && e.opts.length && (e.kind === 'select' || e.kind === 'combobox')) {
    const shown = e.opts.slice(0, A.opts.max_items).map((o) => quote(clip(o, A.opts.max_item_chars)));
    p.push(`opts=[${shown.join(',')}]`);
    if (e.opts.length > A.opts.max_items) p.push(`more=${e.opts.length - A.opts.max_items}`);
  }
  if (e.state) p.push(`state=${e.state}`);
  if (e.group) p.push(`group=${quote(clip(e.group, A.group.max_chars))}`);
  if (e.hint) p.push(`hint=${quote(clip(e.hint, A.hint.max_chars))}`);
  if (e.kind === 'table') { p.push(`rows=${e.rows ?? 0}`); p.push(`cols=${e.cols ?? 0}`); }
  if (e.req) p.push('req');
  if (e.disabled) p.push('disabled');
  if (e.risk === 'destructive') p.push('risk="destructive"');
  return p.join(' ');
}

const header = (m: PageMeta): string[] => [
  CONTRACT.snapshot.header,
  `url: ${clip(m.url, CLIP.url)}`,
  `title: ${clip(m.title, CLIP.title)}`,
  `scroll: ${Math.max(0, Math.round(m.scrollY))}/${Math.max(0, Math.round(m.scrollHeight))}`,
  CONTRACT.snapshot.separator,
];

const ctxLine = (it: Extract<SnapItem, { t: 'ctx' }>): string => `${it.prefix} ${clip(it.text, it.isText ? TEXT_MAX : CLIP.context_line)}`;

/** What code keeps about a listed element, for the verifier and the approval card. */
export function indexEntry(el: ElementDesc): IndexEntry {
  const entry: IndexEntry = { kind: el.kind, label: clip(el.label || '', LABEL_MAX) };
  if (el.opts) entry.opts = el.opts.slice();
  if (el.risk) entry.risk = el.risk;
  if (el.disabled) entry.disabled = true;
  if (el.ctx) entry.ctx = el.ctx;
  if (el.shown) entry.shown = el.shown;
  if (el.optText) entry.optText = el.optText.slice();
  return entry;
}

/**
 * Render items (document order) into a snapshot that fits the budget. Priority when cutting: alerts, then items in the
 * viewport (elements and headings before text blocks), then the rest (again text blocks last). With scores (a goal
 * aware snapshot, one score per item), alerts still come first, then higher scores; items that tie keep that order.
 * Output keeps document order and ids are 1..N over the elements kept.
 */
export function formatSnapshot(meta: PageMeta, items: SnapItem[], maxChars = SNAPSHOT_MAX_CHARS, maxTokens = SNAPSHOT_MAX_TOKENS, scores?: number[]): SnapshotResult {
  const head = header(meta).join('\n');
  const FOOTER = '\n... 9999 more elements (scroll to see)';
  const lineOf = (it: SnapItem): string => '\n' + (it.t === 'ctx' ? ctxLine(it) : `[e9999] ${elementBody(it.el)}`);
  const cost = items.map((it) => { const l = lineOf(it); return { c: l.length, t: estimateTokens(l) }; });
  const order = items.map((_, i) => i);
  const rank = (i: number): number => {
    const it = items[i];
    if (it.t === 'ctx' && it.prefix === '!') return 0;
    const inView = it.t === 'ctx' ? it.inViewport : it.el.inViewport;
    const text = it.t === 'ctx' && it.isText ? 1 : 0;
    return inView ? 1 + text : 3 + text;
  };
  const alert = (i: number): number => (rank(i) === 0 ? 0 : 1);
  const sc = (i: number): number => scores?.[i] ?? 0;
  order.sort((a, b) => alert(a) - alert(b) || sc(b) - sc(a) || rank(a) - rank(b) || a - b);
  const keep = new Set<number>();
  // Line estimates add up to at least the estimate of the joined text: every character is counted once and each line rounds up.
  let usedC = head.length, usedT = estimateTokens(head);
  const total = items.length;
  const footC = FOOTER.length, footT = estimateTokens(FOOTER);
  for (const i of order) {
    const last = keep.size + 1 === total;
    if (usedC + cost[i].c + (last ? 0 : footC) > maxChars || usedT + cost[i].t + (last ? 0 : footT) > maxTokens) continue;
    keep.add(i); usedC += cost[i].c; usedT += cost[i].t;
  }
  const lines = [head];
  const index: SnapshotIndex = {};
  const refs: Record<string, number> = {};
  let n = 0, omitted = 0;
  items.forEach((it, i) => {
    if (!keep.has(i)) { if (it.t === 'el') omitted++; return; }
    if (it.t === 'ctx') { lines.push(ctxLine(it)); return; }
    const id = `e${++n}`;
    lines.push(`[${id}] ${elementBody(it.el)}`);
    index[id] = indexEntry(it.el);
    refs[id] = it.el.ref;
  });
  if (omitted > 0) lines.push(`... ${omitted} more elements (scroll to see)`);
  const text = lines.join('\n');
  return { text, index, refs, elements: n, omitted, chars: text.length, tokens: estimateTokens(text) };
}

