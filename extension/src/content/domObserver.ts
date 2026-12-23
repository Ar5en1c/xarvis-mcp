// SPDX-License-Identifier: Apache-2.0
// Content script, part 1: walk the live DOM (open shadow roots included) into contract v1 element
// descriptors, format them with the shared formatter, and keep the id -> element map of the latest snapshot.
import type { Kind, ElState } from '../contract/contract.ts';
import { classifyRisk, normText } from '../contract/risk.ts';
import { clip, formatSnapshot, type ElementDesc, type SnapItem, type SnapshotResult } from '../contract/snapshot.ts';
import { scoreForGoal, type RankDoc } from '../contract/rank.ts';
import { SNAPSHOT_MAX_TOKENS } from '../contract/contract.ts';

const INTERACTIVE = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
  '[role=button i]', '[role=link i]', '[role=checkbox i]', '[role=radio i]', '[role=switch i]', '[role=combobox i]',
  '[role=menuitem i]', '[role=menuitemcheckbox i]', '[role=menuitemradio i]', '[role=tab i]', '[role=option i]', '[role=textbox i]',
  '[contenteditable="" i]', '[contenteditable=true i]', '[contenteditable=plaintext-only i]', '[aria-haspopup=listbox i]',
  'table', '[role=grid i]', '[role=table i]',
].join(',');
const CONTEXT = 'h1,h2,h3,legend,[role=heading i],[role=alert i],[role=status i],dialog[open] > h2';
const ANY = `${INTERACTIVE},${CONTEXT}`;
const ARIA_WRAP = '[role=tab i],[role=menuitem i],[role=option i],[role=treeitem i]';
/** Controls whose nested controls are part of them. */
const WRAPS = 'a[href],button,[role=button i],[role=link i],[role=tab i],[role=menuitem i],[role=option i],[role=treeitem i]';
const BUTTON_INPUTS = new Set(['submit', 'button', 'reset', 'image']);

/** The latest snapshot: id -> element. Ids from an older snapshot are gone. */
let current: { byId: Map<string, Element>; result: SnapshotResult; gen: string; clickables: WeakSet<Element>; kinds: WeakMap<Element, Kind> } | null = null;
/** A fresh token per snapshot: an action carries the token of the snapshot its ids came from. */
export const snapshotGen = (): string | null => current?.gen ?? null;
export const elementFor = (id: string): Element | undefined => current?.byId.get(id);
export const lastSnapshot = (): SnapshotResult | null => current?.result ?? null;
/**
 * The live kind of el: its own kind, or button for an element indexed only because it has a click listener (a span, div
 * or list item with no role).
 */
export const snapKindOf = (el: Element): Kind | null => kindOf(el) ?? (current?.clickables.has(el) ? 'button' : null);
/** The kind the latest snapshot listed el as (what the model and an approval card saw). */
export const listedKindOf = (el: Element): Kind | undefined => current?.kinds.get(el);

/**
 * Rows the latest snapshot lists: a clickable with controls inside (a table row that opens a record and also holds a
 * checkbox and a menu button). Named by the first text in them, and their text still gets its own line.
 */
let rows = new WeakSet<Element>();
export const isRow = (el: Element): boolean => rows.has(el);

const txt = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();
/**
 * A random v4 UUID. crypto.randomUUID exists only in secure contexts, so on a plain http page it is undefined;
 * getRandomValues works everywhere.
 */
export function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** The role attribute as the browser reads it: any letter case. */
const roleOf = (el: Element): string => (el.getAttribute('role') ?? '').toLowerCase();

/** Elements matching sel under root, in document order, descending into open shadow roots. */
function collect(root: Document | ShadowRoot | Element, sel: string, out: Element[] = []): Element[] {
  const all = root.querySelectorAll('*');
  for (const el of all) {
    if (el.matches(sel)) out.push(el);
    if (el.shadowRoot) collect(el.shadowRoot, sel, out);
  }
  return out;
}

/** Every element matching sel on the page, open shadow roots included (the same reach as the snapshot). */
export const deepAll = (sel: string): Element[] => collect(document, sel);

function rootOf(el: Element): Document | ShadowRoot {
  const r = el.getRootNode();
  return r instanceof ShadowRoot ? r : document;
}

function byIdRef(el: Element, ids: string | null): string {
  if (!ids) return '';
  const root = rootOf(el);
  return txt(ids.split(/\s+/).map((id) => (root.getElementById?.(id) ?? document.getElementById(id))?.textContent ?? '').join(' '));
}

const SKIP_TEXT = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'SCRIPT', 'STYLE', 'TEMPLATE']);

/** CSS generated text (content: "...") of an element's ::before or ::after. */
function pseudoText(el: Element, which: '::before' | '::after'): string {
  const c = getComputedStyle(el, which).content;
  if (!c || c === 'none' || c === 'normal') return '';
  const m = c.match(/"((?:[^"\\]|\\.)*)"/g);
  return m ? m.map((q) => q.slice(1, -1)).join('') : '';
}

/**
 * The text pieces of el as the page shows them: light DOM text, an open shadow root instead of the light children it
 * hides, slotted nodes where a slot is, and (when asked) CSS generated text. Nested form controls and listboxes are left
 * out, as their text is not this element's.
 */
function textParts(el: Element, withPseudo: boolean, out: string[] = []): string[] {
  if (withPseudo) out.push(pseudoText(el, '::before'));
  const kids: Node[] = el.shadowRoot ? Array.from(el.shadowRoot.childNodes)
    : el instanceof HTMLSlotElement ? (el.assignedNodes({ flatten: true }).length ? el.assignedNodes({ flatten: true }) : Array.from(el.childNodes))
    : Array.from(el.childNodes);
  for (const k of kids) {
    if (k.nodeType === Node.TEXT_NODE) out.push(k.nodeValue ?? '');
    else if (k instanceof Element && !SKIP_TEXT.has(k.tagName.toUpperCase()) && roleOf(k) !== 'listbox') textParts(k, withPseudo, out);
  }
  if (withPseudo) out.push(pseudoText(el, '::after'));
  return out;
}

/** Visible text of el (open shadow roots included) without the text of nested form controls. */
function ownText(el: Element): string {
  return txt(textParts(el, false).join(''));
}

/**
 * Text of the row an element sits in, clipped: tells apart several elements with the same label. The row is the nearest
 * ancestor that shows more than the element itself, so table rows, list items and plain div rows (virtualized lists)
 * all work, and a section heading further up is not mistaken for the row.
 */
export function contextOf(el: Element): string {
  const own = spacedText(el);
  if (rows.has(el)) return clip(own, 80); // a listed row is its own row
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const t = spacedText(p);
    if (t.length > own.length) return clip(t, 80);
  }
  return '';
}

/**
 * Words around an element for the goal ranking only (never rendered, never on an approval card): the first ancestor
 * that shows clearly more than the element's own name (its row or card, if at most 200 characters), and the nearest
 * heading or legend before it. The same rule as the measured Tier 0 prototype (eval/compress/tier0.js).
 */
export function rankContext(el: Element, own: string, memo: Map<Element, string> = new Map()): string {
  let row = '';
  for (let p = el.parentElement, up = 0; p && p !== document.body && up < 6; p = p.parentElement, up++) {
    let t = memo.get(p);
    if (t === undefined) {
      // A container with this much raw text cannot be a row; skip its layout text (innerText) altogether.
      t = (p.textContent?.length ?? 0) > 5000 ? ' '.repeat(201) : txt((p as HTMLElement).innerText ?? p.textContent);
      memo.set(p, t);
    }
    if (t.length > own.length + 2) { row = t.length <= 200 ? t : ''; break; }
  }
  let head = '';
  for (let p: Element | null = el; p && !head; p = p.parentElement) {
    if (p.matches('fieldset')) head = txt(p.querySelector('legend')?.textContent);
    let s = p.previousElementSibling;
    for (let i = 0; s && i < 4 && !head; s = s.previousElementSibling, i++) if (/^H[1-4]$/.test(s.tagName) || roleOf(s) === 'heading') head = txt(s.textContent);
  }
  return [head && head !== own && !row.includes(head) ? head : '', row.replace(own, '')].filter(Boolean).join(' ');
}

/** What the page shows for an element, CSS generated text included (for approval cards). */
export const shownText = (el: Element): string => spacedText(el);

/** For the classifier: the same text plus CSS generated text, with a space at every boundary ("Remove<span>2</span>" reads "Remove 2"). */
function spacedText(el: Element): string {
  return txt(textParts(el, true).join(' '));
}

/** The text a select shows for an option: its label attribute, else its text. */
const optText = (o: HTMLOptionElement): string => txt(o.label || o.textContent);

export function kindOf(el: Element): Kind | null {
  const tag = el.tagName.toLowerCase();
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  if (tag === 'table' || role === 'grid' || role === 'table') return 'table';
  if (role === 'combobox' || (tag === 'input' && (el.hasAttribute('list') || el.getAttribute('aria-autocomplete') === 'list'))) return 'combobox';
  if ((el.getAttribute('aria-haspopup') ?? '').toLowerCase() === 'listbox') return 'combobox';
  if (tag === 'select') return 'select';
  if (tag === 'textarea' || role === 'textbox' || (el as HTMLElement).isContentEditable && el.getAttribute('contenteditable') !== null) return 'textarea';
  if (tag === 'input') {
    const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
    if (t === 'hidden') return null;
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (BUTTON_INPUTS.has(t)) return 'button';
    return 'input';
  }
  if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox') return 'checkbox';
  if (role === 'radio' || role === 'menuitemradio') return 'radio';
  if (tag === 'a' || role === 'link') return 'link';
  if (tag === 'button' || tag === 'summary' || role === 'button' || role === 'menuitem' || role === 'tab' || role === 'option') return 'button';
  return null;
}

/** The first piece of text in a row: its first cell or child with text, controls left out. */
function rowName(el: Element): string {
  const noControls = (e: Element): boolean => e.matches(INTERACTIVE);
  let cur = el;
  for (;;) {
    const parts: { n: Node; t: string }[] = [];
    for (const n of Array.from(cur.childNodes)) {
      const t = n instanceof Element ? (noControls(n) || n.matches(NOT_VISIBLE_TEXT) ? '' : visibleText(n, noControls)) : n.nodeType === Node.TEXT_NODE ? txt(n.nodeValue) : '';
      if (t) parts.push({ n, t });
    }
    if (!parts.length) return '';
    if (parts.length > 1 || !(parts[0].n instanceof Element)) return parts[0].t;
    cur = parts[0].n;
  }
}

/**
 * The text that names a control: what a person can read in it. Only a control that shows no text of its own (an icon
 * button) is named by hidden text, such as a screen reader label; the classifier always reads all of it (riskTexts).
 */
const nameText = (el: Element): string => visibleText(el, (e) => roleOf(e) === 'listbox') || ownText(el);

export function labelFor(el: Element, kind: Kind): string {
  const aria = byIdRef(el, el.getAttribute('aria-labelledby')) || txt(el.getAttribute('aria-label'));
  if (aria) return aria;
  if (rows.has(el)) return rowName(el);
  const id = el.getAttribute('id');
  if (id) {
    const lab = rootOf(el).querySelector(`label[for="${CSS.escape(id)}"]`);
    if (lab) { const t = nameText(lab); if (t) return t; }
  }
  const wrap = el.closest('label');
  if (wrap) { const t = nameText(wrap); if (t) return t; }
  if (kind === 'table') {
    const capEl = (el as HTMLTableElement).caption;
    const cap = capEl && visibleText(capEl);
    if (cap) return cap;
    // The nearest heading before the table: its previous siblings, then those of up to 3 wrapping elements.
    for (let node: Element | null = el, up = 0; node && up < 4; node = node.parentElement, up++) {
      let p = node.previousElementSibling;
      for (let i = 0; p && i < 3; i++, p = p.previousElementSibling) {
        const t = /^H[1-6]$/.test(p.tagName) ? visibleText(p) : '';
        if (t) return t;
      }
    }
    return 'Table';
  }
  if (kind === 'button' || kind === 'link') {
    // Only an input or button shows its value: an <li> has a numeric one, a <data> or <output> a machine one.
    const v = el instanceof HTMLInputElement || el instanceof HTMLButtonElement ? el.value : '';
    const t = nameText(el) || txt(v) || txt(el.getAttribute('alt'));
    if (t) return t;
    // An input button with no value shows the browser's default text; the label must say what the human sees.
    if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'image')) return 'Submit';
    if (el instanceof HTMLInputElement && el.type === 'reset') return 'Reset';
    const img = el.querySelector('img[alt]');
    if (img) return txt(img.getAttribute('alt'));
  }
  if ((kind === 'checkbox' || kind === 'radio') && el.tagName !== 'INPUT') { const t = nameText(el); if (t) return t; }
  return txt(el.getAttribute('placeholder')) || txt(el.getAttribute('title')) || txt(el.getAttribute('name')) || '';
}

/** Texts the destructive classifier reads (contract safety.matched_text). */
export function riskTexts(el: Element, label: string): (string | null | undefined)[] {
  // Only form controls carry a text value (an <li> has a numeric .value).
  const v = 'value' in el && typeof (el as HTMLInputElement).value === 'string' ? (el as HTMLInputElement).value : null;
  const texts: (string | null | undefined)[] = [label, v, el.getAttribute('aria-label'), el.getAttribute('title'), ownText(el), spacedText(el)];
  // A native select: each option on its own, so options with no whitespace between them are still read one by one.
  if (el instanceof HTMLSelectElement) for (const o of Array.from(el.options)) texts.push(optText(o), o.value);
  // A submit button with no label at all still submits.
  // An input of type submit or image with no value draws "Submit" whatever its aria-label or <label> says.
  if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'image') && !el.hasAttribute('value')) texts.push('submit');
  // A submit button with no label at all still submits.
  if (el instanceof HTMLButtonElement && el.type === 'submit' && !!el.form && !txt(label)) texts.push('submit');
  // Names of what is inside: an icon's aria-label, an image's alt, a title (open shadow roots included).
  for (const d of collect(el, '[aria-label],img[alt],[title]')) texts.push(d.getAttribute('aria-label'), d.getAttribute('alt'), d.getAttribute('title'));
  return texts;
}

function isChecked(el: Element): boolean {
  if (el instanceof HTMLInputElement) return el.checked;
  return el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true';
}

/** The listbox a combobox controls (aria-controls / aria-owns / datalist). */
export function listboxOf(el: Element): Element | null {
  const root = rootOf(el);
  for (const a of ['aria-controls', 'aria-owns']) {
    const id = el.getAttribute(a);
    if (id) { const lb = root.getElementById?.(id) ?? document.getElementById(id); if (lb) return lb; }
  }
  if (el instanceof HTMLInputElement && el.list) return el.list;
  return null;
}

export function optionTexts(lb: Element | null, visibleOnly: boolean): string[] {
  if (!lb) return [];
  if (lb instanceof HTMLDataListElement) return Array.from(lb.options).map((o) => txt(o.value || o.textContent));
  return Array.from(lb.querySelectorAll('[role=option i]')).filter((o) => !visibleOnly || isVisible(o)).map((o) => txt(o.textContent)).filter(Boolean);
}

export function isVisible(el: Element): boolean {
  const h = el as HTMLElement;
  if (typeof h.checkVisibility === 'function' && !h.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

/** "rgb(a, b, c)" or "rgba(a, b, c, d)" as [r, g, b, alpha], or null for anything else (a color function, a keyword). */
function rgba(c: string): [number, number, number, number] | null {
  const m = c.match(/^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  return [+m[1], +m[2], +m[3], a];
}

/**
 * Whether a person can read text in el where it is. Page text a reader can't see is how hidden instructions reach an
 * agent, so it is left out of the page text lines: text faded to opacity 0 (on el or any ancestor), a font under 3 px,
 * text clipped away by an ancestor (a 1 px box with overflow hidden, clip: rect(0 0 0 0), clip-path inset(50%)), and
 * text drawn in the color of the background behind it, or fully transparent. Off-page text is checked per text node
 * (unseen). Controls are not affected: their labels come from labelFor.
 */
const readableCache = new Map<Element, boolean>();
/** The style caches hold for one snapshot only. */
let inSnapshot = false;
export function readable(el: Element): boolean {
  let r = readableCache.get(el);
  if (r === undefined) { r = readableNow(el); readableCache.set(el, r); }
  return r;
}
function readableNow(el: Element): boolean {
  const box = boxOf(el) as HTMLElement;
  if (typeof box.checkVisibility === 'function' && !box.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  const cs = getComputedStyle(el);
  if (cs.visibility !== 'visible') return false;
  if (parseFloat(cs.fontSize) < 3) return false;
  const fg = rgba(cs.color);
  const csAny = cs as CSSStyleDeclaration & { webkitTextStrokeWidth?: string; webkitTextFillColor?: string; webkitBackgroundClip?: string };
  const noStroke = cs.textShadow === 'none' && !csAny.webkitTextStrokeWidth?.match(/[1-9]/);
  const bgClipText = cs.backgroundClip === 'text' || csAny.webkitBackgroundClip === 'text';
  if (!bgClipText && csAny.webkitTextFillColor) {
    const fill = rgba(csAny.webkitTextFillColor);
    if (fill && fill[3] < 0.08 && noStroke) return false;
  }
  if (fg && fg[3] < 0.08 && noStroke) return false;
  // Clipped away by itself or an ancestor, effective opacity (including filter: opacity()), and composited background up the tree.
  let bg: [number, number, number, number] | null = null;
  const bgLayers: [number, number, number, number][] = [];
  let unknownBg = false;
  let effectiveOpacity = 1;
  for (let a: Element | null = el; a; a = a.parentElement ?? ((a.getRootNode() as ShadowRoot).host ?? null)) {
    const s = a === el ? cs : getComputedStyle(a);
    const op = parseFloat(s.opacity);
    if (!Number.isNaN(op)) {
      effectiveOpacity *= op;
      if (effectiveOpacity < 0.08) return false;
    }
    if (s.filter && s.filter !== 'none') {
      for (const m of s.filter.matchAll(/opacity\(\s*([\d.]+%?)\s*\)/g)) {
        const fo = m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
        if (!Number.isNaN(fo)) {
          effectiveOpacity *= fo;
          if (effectiveOpacity < 0.08) return false;
        }
      }
    }
    if ((s.position === 'absolute' || s.position === 'fixed') && clipsAll(s.clip)) return false;
    if (clipPathHidesAll(s.clipPath)) return false;
    if (s.overflow !== 'visible' || s.overflowX !== 'visible' || s.overflowY !== 'visible') {
      const b = a.getBoundingClientRect();
      if (b.width <= 2 || b.height <= 2) return false;
    }
    if (!bg && !unknownBg) {
      if (s.backgroundImage && s.backgroundImage !== 'none') unknownBg = true;
      else {
        const c = rgba(s.backgroundColor);
        if (c && c[3] >= 0.99) bg = c;
        else if (c && c[3] > 0.01) bgLayers.push(c);
        else if (!c) unknownBg = true;
      }
    }
    if (a === document.documentElement) break;
  }
  if (fg && fg[3] * effectiveOpacity < 0.08 && noStroke) return false;
  // No opaque background up to the root: the canvas, which is white unless the page asks for a dark color scheme.
  if (!bg && !unknownBg && !/dark/.test(getComputedStyle(document.documentElement).colorScheme)) bg = [255, 255, 255, 1];
  // Composite translucent ancestor backgrounds (for example rgba(15, 23, 42, 0.85)) over the base background.
  if (bg && !unknownBg && bgLayers.length) {
    let [br, bgG, bb] = bg;
    for (let i = bgLayers.length - 1; i >= 0; i--) {
      const [lr, lg, lb, la] = bgLayers[i];
      br = lr * la + br * (1 - la);
      bgG = lg * la + bgG * (1 - la);
      bb = lb * la + bb * (1 - la);
    }
    bg = [br, bgG, bb, 1];
  }
  // Apply background contrast check only to opaque foreground text; translucent text (such as
  // rgba(255, 255, 255, 0.87) over dark panels or sibling overlays) is gated by the near-invisible
  // alpha threshold (< 0.08) above so visible light-on-dark hero/panel text is never dropped.
  if (fg && fg[3] >= 0.99 && bg && !unknownBg && noStroke) {
    const alpha = fg[3] * effectiveOpacity;
    const r = fg[0] * alpha + bg[0] * (1 - alpha);
    const g = fg[1] * alpha + bg[1] * (1 - alpha);
    const b = fg[2] * alpha + bg[2] * (1 - alpha);
    const d = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
    if (d < 24) return false;
  }
  return true;
}
/** clip: rect() that leaves at most 2 px either way (rect(0 0 0 0), rect(1px, 1px, 1px, 1px)). */
function clipsAll(clip: string): boolean {
  const m = clip.match(/^rect\(([^)]*)\)$/);
  if (!m) return false;
  const [t, r, b, l] = m[1].split(/[ ,]+/).map(parseFloat); // auto is NaN, and NaN compares false
  return b - t <= 2 || r - l <= 2;
}
/** clip-path that leaves nothing: inset() whose opposite sides meet, circle(0), ellipse(0 ...). */
function clipPathHidesAll(p: string): boolean {
  if (/^(circle|ellipse)\(0(px|%)?[ )]/.test(p)) return true;
  const m = p.match(/^inset\(([^)]*?)(?: round .*)?\)$/);
  if (!m) return false;
  const v = m[1].trim().split(/\s+/).map((x) => (x.endsWith('%') ? parseFloat(x) : x === '0px' || x === '0' ? 0 : NaN));
  const [t, r = t, b = t, l = r] = v;
  return t + b >= 100 || r + l >= 100;
}
/** The element whose box el's text sits in: el, or its nearest ancestor with a box when el is display: contents. */
function boxOf(el: Element): Element {
  let b = el;
  while (getComputedStyle(b).display === 'contents') {
    const up = b.parentElement ?? (b.getRootNode() as ShadowRoot).host;
    if (!up) break;
    b = up;
  }
  return b;
}
/** Whether a person can read text that sits right inside p. */
const textShown = (p: Element): boolean => isVisible(boxOf(p)) && readable(p);
/**
 * A text node nobody can see where it is: its glyphs take no room (scale(0)), or sit wholly left of or above the page
 * (left: -9999px, text-indent: -9999px).
 */
function unseen(n: Node): boolean {
  const rg = document.createRange();
  rg.selectNodeContents(n);
  const r = rg.getBoundingClientRect();
  return r.width === 0 || r.height === 0 || r.right + scrollX <= 0 || r.bottom + scrollY <= 0;
}

const NOT_VISIBLE_TEXT = 'script,style,template,noscript,input,select,textarea,[aria-hidden=true]';
/**
 * The text of el a person can read, by the same tests as page text (textBlocks): for heading, alert, legend, caption
 * and table cell text, where hidden spans would otherwise reach the agent. Text of controls inside el stays (a heading
 * that is a link). skip leaves out more.
 */
export function visibleText(el: Element, skip?: (e: Element) => boolean): string {
  // Called from the executor too, on a page that may have changed since the last snapshot.
  if (!inSnapshot) readableCache.clear();
  if (el.closest('[aria-hidden=true]')) return '';
  const shown = new Map<Element, boolean>();
  let out = '';
  const stack: { n: Node; host: Element }[] = [{ n: el, host: el }];
  const push = (kids: ArrayLike<Node>, host: Element): void => { for (let i = kids.length - 1; i >= 0; i--) stack.push({ n: kids[i], host }); };
  while (stack.length) {
    const { n, host } = stack.pop()!;
    if (n.nodeType === Node.TEXT_NODE) {
      const v = n.nodeValue ?? '';
      if (!v.trim()) { out += v; continue; }
      const p = n.parentElement ?? host;
      let vis = shown.get(p);
      if (vis === undefined) { vis = textShown(p); shown.set(p, vis); }
      if (vis && !unseen(n)) out += v;
      continue;
    }
    if (!(n instanceof Element) || n.matches(NOT_VISIBLE_TEXT) || skip?.(n)) continue;
    if (n.shadowRoot) { push(n.shadowRoot.childNodes, n); continue; }
    if (n instanceof HTMLSlotElement) { const a = n.assignedNodes({ flatten: true }); push(a.length ? a : n.childNodes, host); continue; }
    push(n.childNodes, host);
  }
  return txt(out);
}

/** A hidden native checkbox, radio or file input is still usable through its visible label. */
function proxyLabel(el: Element): Element | null {
  if (!(el instanceof HTMLInputElement) || !['checkbox', 'radio', 'file'].includes(el.type)) return null;
  const lab = el.labels?.[0];
  return lab && isVisible(lab) ? lab : null;
}

function inViewport(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
}

function groupOf(el: Element): string {
  const fs = el.closest('fieldset');
  const lg = fs?.querySelector('legend');
  if (lg) { const t = visibleText(lg); if (t) return t; }
  const rg = el.closest('[role=radiogroup i],[role=group i]');
  if (rg) return byIdRef(rg, rg.getAttribute('aria-labelledby')) || txt(rg.getAttribute('aria-label'));
  return el instanceof HTMLInputElement && el.type === 'radio' ? el.name : '';
}

function stateOf(el: Element, kind: Kind): ElState | undefined {
  if (kind === 'checkbox' || kind === 'radio') return isChecked(el) ? 'checked' : 'unchecked';
  const ex = el.getAttribute('aria-expanded');
  if (kind === 'combobox') return ex === 'true' ? 'expanded' : 'collapsed';
  if (kind === 'button' && ex !== null) return ex === 'true' ? 'expanded' : 'collapsed';
  return undefined;
}

export function valueOf(el: Element, kind: Kind): string | undefined {
  if (el instanceof HTMLSelectElement) return el.selectedOptions[0] ? optText(el.selectedOptions[0]) : '';
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
  if (kind === 'textarea') return txt(el.textContent);
  if (kind === 'combobox') return txt(el.getAttribute('aria-valuetext')) || ownText(el);
  return undefined;
}

function tableShape(el: Element): { rows: number; cols: number } {
  const trs = Array.from(el.querySelectorAll('tr,[role=row i]'));
  const head = trs.filter((r) => r.closest('thead') || (r.querySelector('th,[role=columnheader i]') && !r.querySelector('td,[role=cell i],[role=gridcell i]'))).length;
  const cols = trs.reduce((m, r) => Math.max(m, r.querySelectorAll('td,th,[role=cell i],[role=gridcell i],[role=columnheader i]').length), 0);
  return { rows: Math.max(0, trs.length - head), cols };
}

function describe(el: Element, kind: Kind, ref: number): ElementDesc {
  const label = labelFor(el, kind);
  const d: ElementDesc = { kind, label, inViewport: inViewport(proxyLabel(el) ?? el), ref };
  const ctx = contextOf(el);
  if (ctx) d.ctx = ctx;
  // What the page shows when the label comes from elsewhere (aria-label "Cancel" on a button that reads Delete).
  if (kind === 'button' || kind === 'link' || kind === 'checkbox' || kind === 'radio') {
    const shown = clip(spacedText(el), 60);
    if (shown && normText(shown) !== normText(label)) d.shown = shown;
  }
  if (kind === 'input') d.type = ((el as HTMLInputElement).type || 'text').toLowerCase();
  if (d.type === 'file') d.file = true;
  if (kind === 'input' || kind === 'textarea' || kind === 'select' || kind === 'combobox') d.val = valueOf(el, kind) ?? '';
  if (el instanceof HTMLSelectElement) {
    d.opts = Array.from(el.options).map(optText);
    const raw = Array.from(el.options).map((o) => txt(o.textContent));
    if (raw.some((t, i) => t !== d.opts![i])) d.optText = raw;
  }
  else if (kind === 'combobox') {
    const lb = listboxOf(el);
    const expanded = el.getAttribute('aria-expanded') === 'true';
    if (expanded) { const o = optionTexts(lb, !(lb instanceof HTMLDataListElement)); if (o.length) d.opts = o; }
  }
  const st = stateOf(el, kind);
  if (st) d.state = st;
  if (kind === 'radio' || kind === 'checkbox') { const g = groupOf(el); if (g && g !== label) d.group = g; }
  const ph = txt(el.getAttribute('placeholder'));
  if (ph && ph !== label) d.hint = ph;
  else if (el instanceof HTMLInputElement && el.type === 'date') d.hint = 'YYYY-MM-DD';
  if (kind === 'table') Object.assign(d, tableShape(el));
  if ((el as HTMLInputElement).required || el.getAttribute('aria-required') === 'true') d.req = true;
  if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') d.disabled = true;
  const risk = classifyRisk(kind, riskTexts(el, label));
  if (risk) d.risk = risk;
  return d;
}

/** Options inside a listbox that a combobox owns are its opts, not elements of their own. */
function ownedByCombobox(el: Element, owned: Set<Element>): boolean {
  if (roleOf(el) !== 'option') return false;
  const lb = el.closest('[role=listbox i]');
  return !!lb && owned.has(lb);
}

/**
 * Elements the page gave a click style listener, as told by the MAIN world recorder (recorder.ts) for a fresh nonce, plus
 * elements with an onclick attribute. Without the recorder (a page opened before the extension loaded) only the
 * attribute counts.
 */
export function probeClickables(nodes: Element[] = collect(document, '*')): Set<Element> {
  const found = new Set<Element>();
  const nonce = `xarvis-${uuid()}`;
  const on = (e: Event): void => { const t = e.composedPath()[0]; if (t instanceof Element) found.add(t); };
  document.addEventListener(nonce, on, true);
  try { document.dispatchEvent(new CustomEvent('xarvis:probe', { detail: nonce })); } finally { document.removeEventListener(nonce, on, true); }
  for (const el of nodes) if (el.hasAttribute('onclick')) found.add(el);
  return found;
}

/** Text inside these is not free page text: it belongs to a control, a heading line, or is not shown. */
const NOT_TEXT = 'head,script,style,template,noscript,option,select,textarea,button,a[href],summary,[role=button i],[role=link i],[role=option i],[role=listbox i],[role=tab i],[role=menuitem i],[role=checkbox i],[role=radio i],[role=switch i],[role=combobox i],[aria-hidden=true],[contenteditable="" i],[contenteditable=true i],[contenteditable=plaintext-only i],' + CONTEXT;

const displayCache = new Map<Element, string>();
const displayOf = (el: Element): string => { let d = displayCache.get(el); if (d === undefined) { d = getComputedStyle(el).display; displayCache.set(el, d); } return d; };

/** The nearest ancestor (or el) that lays out as a block: text nodes are grouped into lines by it. */
function blockOf(el: Element): Element {
  let b: Element = el;
  // Up through inline ancestors, across a shadow root to its host (text right under a shadow root is in the host's line).
  for (;;) {
    if (b === document.body || !/^(inline|contents)/.test(displayOf(b))) break;
    const r = b.getRootNode();
    const up = b.parentElement ?? (r instanceof ShadowRoot ? r.host : null);
    if (!up) break;
    b = up;
  }
  return b;
}

/**
 * Visible page text that is not part of a control, grouped by block (MiniWoB++ miss audit gap G2): the numbers, the
 * question in a popup, a paragraph, table cells, the plain text label next to an unlabeled input. kept are the elements
 * the snapshot lists; text inside them is already their label (tables excepted: their cells are text).
 */
function textBlocks(kept: Set<Element>): Map<Element, string> {
  // A table row is one line, its cells joined by " | ".
  const CELL = 'td,th,[role=cell i],[role=gridcell i],[role=columnheader i],[role=rowheader i]';
  const parts = new Map<Element, { key: Element; blk: Element; v: string; sp: boolean }[]>();
  const shown = new Map<Element, boolean>();
  // Whitespace (or a line break) since the last text: inline pieces with none between them join with no space ("$42").
  let gap = true;
  let lastBlk: Element | null = null;
  // Subtrees that are not free text are skipped whole, so their text is never visited. An open shadow root is walked
  // where its host is, so a control's shadow text stays the control's.
  const skip = (el: Element): boolean => el.matches(NOT_TEXT) || (kept.has(el) && kindOf(el) !== 'table' && !rows.has(el)) || (el instanceof HTMLLabelElement && !!el.control);
  // Nodes in the order the page shows them. A shadow host shows its shadow tree, and its light children only where a
  // slot puts them, so a control's shadow or slotted text stays the control's. Iterative, so a deep page cannot
  // overflow the stack.
  const stack: { n: Node; host: Element | null }[] = [{ n: document, host: null }];
  const push = (kids: ArrayLike<Node>, host: Element | null): void => { for (let i = kids.length - 1; i >= 0; i--) stack.push({ n: kids[i], host }); };
  while (stack.length) {
    const { n, host } = stack.pop()!;
    if (n.nodeType === Node.TEXT_NODE) { addText(n, host); continue; }
    if (!(n instanceof Element)) { push(n.childNodes, host); continue; }
    // A skipped control or a line break stands between the texts around it, so they do not run together.
    if (skip(n) || n.tagName === 'BR') { gap = true; continue; }
    if (n.shadowRoot) { push(n.shadowRoot.childNodes, n); continue; }
    if (n instanceof HTMLSlotElement) { const a = n.assignedNodes({ flatten: true }); push(a.length ? a : n.childNodes, host); continue; }
    push(n.childNodes, host);
  }
  function addText(n: Node, host: Element | null): void {
    const v = n.nodeValue ?? '';
    if (!v.trim()) { gap = true; return; }
    const p = n.parentElement ?? host;
    if (!p) return;
    let vis = shown.get(p);
    if (vis === undefined) { vis = textShown(p); shown.set(p, vis); }
    // Hidden text is not shown, so it changes nothing about the spacing of what is.
    if (!vis || unseen(n)) return;
    const blk = blockOf(p);
    // A nested block in between (text, <p>inner</p>, text) also separates the pieces of the outer block.
    const sp = gap || /^\s/.test(v) || (lastBlk !== null && lastBlk !== blk);
    gap = /\s$/.test(v);
    lastBlk = blk;
    let b = blk;
    let key = blk;
    // closest() stops at a shadow root; the block (which crosses to the host) finds a cell around a custom element.
    const cell = p.closest(CELL) ?? blk.closest(CELL);
    if (cell && (blk === cell || cell.contains(blk)) && cell.parentElement) { key = cell; b = cell.parentElement; }
    let arr = parts.get(b);
    if (!arr) { arr = []; parts.set(b, arr); }
    arr.push({ key, blk, v, sp });
  }
  const out = new Map<Element, string>();
  for (const [b, arr] of parts) {
    const t = txt(arr.map((x, i) => {
      if (!i) return x.v;
      const prev = arr[i - 1];
      if (x.key !== prev.key && x.key.matches(CELL)) return ' | ' + x.v;
      return (x.blk !== prev.blk || x.sp ? ' ' : '') + x.v;
    }).join(''));
    if (t) out.set(b, t);
  }
  return out;
}

export interface SnapshotOptions {
  /** What the agent is about to do: with a goal, the budget keeps the items that match it best (Tier 1, rank.ts). */
  goal?: string;
  /** Token budget (contract default 800); the character budget scales with it at 4 characters a token. */
  maxTokens?: number;
}

export function takeSnapshot(opts: SnapshotOptions = {}): SnapshotResult {
  displayCache.clear(); readableCache.clear();
  inSnapshot = true;
  try { return snapshotOnce(opts); } finally { inSnapshot = false; displayCache.clear(); readableCache.clear(); }
}

function snapshotOnce(opts: SnapshotOptions): SnapshotResult {
  const nodes = collect(document, '*');
  const clickable = probeClickables(nodes);
  const owned = new Set<Element>();
  for (const el of nodes) if (el.matches(ANY) && kindOf(el) === 'combobox') { const lb = listboxOf(el); if (lb) owned.add(lb); }
  // A clickable that holds a visible control or a named visible clickable is a container (a list, a card grid): its
  // children are listed instead. Unnamed icons inside a row (a trash or star icon) do not make the row a container.
  const holder = new Set<Element>();
  const mark = (el: Element): void => { for (let p = el.parentElement; p && !holder.has(p); p = p.parentElement) holder.add(p); };
  for (const el of nodes) if (el.matches(INTERACTIVE) && !el.matches('table,[role=grid i],[role=table i]') && isVisible(el)) mark(el);
  // A heading is listed as a heading line, so a clickable heading inside a clickable card leaves the card a target.
  // An element already marked has every ancestor marked too, so it adds nothing.
  for (const c of clickable) if (!holder.has(c) && !c.matches(INTERACTIVE) && !c.matches(CONTEXT) && isVisible(c) && labelFor(c, 'button')) mark(c);
  // A row that opens something and also holds a checkbox or a menu button is a target of its own, or nothing in the
  // snapshot opens it. It has to look clickable (a pointer cursor), show a name outside its controls, be short, and
  // hold no link or named clickable, as that would be the thing to click.
  rows = new WeakSet();
  const isRowTarget = (el: Element): boolean => {
    if (el.matches(INTERACTIVE) || el.matches(CONTEXT) || el === document.body || el === document.documentElement || !isVisible(el)) return false;
    if ((el.textContent?.length ?? 0) > 5000 || getComputedStyle(el).cursor !== 'pointer') return false;
    if (Array.from(el.querySelectorAll('*')).some((c) => isVisible(c) && (c.matches('a[href],[role=link i]') || (clickable.has(c) && !c.matches(INTERACTIVE) && !!labelFor(c, 'button'))))) return false;
    return !!rowName(el) && visibleText(el).length <= 200;
  };
  const items: SnapItem[] = [];
  const els: Element[] = [];
  const kept = new Set<Element>();
  const clickKept = new WeakSet<Element>();
  const kinds = new WeakMap<Element, Kind>();
  const order: { el: Element; item: SnapItem }[] = [];
  for (const el of nodes) {
    if (el.matches(CONTEXT) && !el.matches(INTERACTIVE)) {
      if (!isVisible(el)) continue;
      const role = roleOf(el);
      const level = Number(el.getAttribute('aria-level') ?? '2');
      if (role === 'heading' && level > 3) continue;
      const t = visibleText(el);
      if (!t) continue;
      order.push({ el, item: { t: 'ctx', prefix: role === 'alert' || role === 'status' ? '!' : '#', text: t, inViewport: inViewport(el) } });
      continue;
    }
    let kind = el.matches(INTERACTIVE) ? kindOf(el) : null;
    let viaListener = false;
    if (!kind && clickable.has(el) && !holder.has(el) && el !== document.body && el !== document.documentElement) {
      kind = el.tagName === 'A' ? 'link' : 'button';
      viaListener = true;
    } else if (!kind && clickable.has(el) && holder.has(el) && isRowTarget(el)) {
      rows.add(el);
      kind = 'button';
      viaListener = true;
    }
    if (!kind) continue;
    if (ownedByCombobox(el, owned)) continue;
    if (!isVisible(el) && !proxyLabel(el)) continue;
    // A control nested in a button, link, tab, menu item or option we already list is part of it (the link inside a
    // tab is the same target as the tab).
    const parentCtl = el.parentElement?.closest(WRAPS);
    if (parentCtl && kept.has(parentCtl)) continue;
    if (kind === 'table' && tableShape(el).rows === 0) continue;
    // An ARIA tab, menu item or option that wraps one native button or link with the same name is listed as that
    // control, which is what takes the click (a jQuery UI tab and its link were two entries with one name).
    if (el.matches(ARIA_WRAP) && !el.matches('a[href],button')) {
      const inner = Array.from(el.querySelectorAll('a[href],button')).filter(isVisible);
      if (inner.length === 1 && normText(labelFor(inner[0], kindOf(inner[0]) ?? 'button')) === normText(labelFor(el, kind))) continue;
    }
    if (viaListener && !labelFor(el, kind)) continue; // an unnamed icon says nothing the model can use
    els.push(el); kept.add(el);
    if (viaListener) clickKept.add(el);
    kinds.set(el, kind);
    order.push({ el, item: { t: 'el', el: describe(el, kind, els.length - 1) } });
  }
  // Free text blocks, placed in document order among the items (a block comes before the elements inside it).
  const blocks = textBlocks(kept);
  const pos = new Map<Element, number>();
  nodes.forEach((n, i) => pos.set(n, i));
  const withText = order.map((o) => ({ at: pos.get(o.el) ?? 0, item: o.item }));
  /** The block each text line came from, for ranking. */
  const from = new Map<SnapItem, Element>();
  for (const [b, t] of blocks) {
    const item: SnapItem = { t: 'ctx', prefix: '#', text: t, inViewport: inViewport(b), isText: true };
    from.set(item, b);
    withText.push({ at: (pos.get(b) ?? -1) + 0.5, item });
  }
  withText.sort((a, b) => a.at - b.at);
  for (const w of withText) items.push(w.item);
  const meta = { url: location.href, title: document.title, scrollY: scrollY, scrollHeight: document.documentElement.scrollHeight };
  const want = typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) ? opts.maxTokens : SNAPSHOT_MAX_TOKENS;
  const maxTokens = Math.max(200, Math.min(4000, Math.round(want)));
  let scores: number[] | undefined;
  if (opts.goal && opts.goal.trim()) {
    const memo = new Map<Element, string>();
    const docs: RankDoc[] = items.map((it) => it.t === 'ctx'
      // A price or a status says nothing alone: it counts with the card or row it sits in.
      ? { name: it.text, ctx: from.has(it) ? rankContext(from.get(it)!, it.text, memo) : undefined, inViewport: it.inViewport }
      : { name: it.el.label, ctx: rankContext(els[it.el.ref], it.el.label, memo), extra: [it.el.shown, it.el.val, ...(it.el.opts ?? [])].filter(Boolean).join(' '), kind: it.el.kind, disabled: it.el.disabled, inViewport: it.el.inViewport });
    scores = scoreForGoal(opts.goal, docs);
  }
  const result = formatSnapshot(meta, items, maxTokens * 4, maxTokens, scores);
  const byId = new Map<string, Element>();
  for (const [id, ref] of Object.entries(result.refs)) byId.set(id, els[ref]);
  current = { byId, result, gen: uuid(), clickables: clickKept, kinds };
  return result;
}

/** Table rows as objects keyed by header text (code, not the model, copies data out). Text nobody can read is left out. */
export function extractTable(el: Element): { headers: string[]; rows: Record<string, string>[] } {
  const trs = Array.from(el.querySelectorAll('tr,[role=row i]')).filter((r) => isVisible(r));
  let headers: string[] = [];
  const body: Element[] = [];
  for (const r of trs) {
    const ths = r.querySelectorAll('th,[role=columnheader i]');
    const tds = r.querySelectorAll('td,[role=cell i],[role=gridcell i]');
    if (!headers.length && ths.length && !tds.length) { headers = Array.from(ths).map((c) => visibleText(c)); continue; }
    body.push(r);
  }
  const rows = body.map((r) => {
    const cells = Array.from(r.querySelectorAll('td,th,[role=cell i],[role=gridcell i]')).map((c) => visibleText(c));
    const o: Record<string, string> = {};
    cells.forEach((c, i) => { o[headers[i] || `col${i + 1}`] = c; });
    return o;
  });
  return { headers, rows };
}
