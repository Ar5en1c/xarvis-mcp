// SPDX-License-Identifier: Apache-2.0
// Content script, part 1: walk the live DOM (open shadow roots included) into contract v1 element
// descriptors, format them with the shared formatter, and keep the id -> element map of the latest snapshot.
import type { Kind, ElState } from '../contract/contract.ts';
import { classifyRisk, normText } from '../contract/risk.ts';
import { clip, formatSnapshot, type ElementDesc, type SnapItem, type SnapshotResult } from '../contract/snapshot.ts';

const INTERACTIVE = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
  '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=combobox]',
  '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]', '[role=tab]', '[role=option]', '[role=textbox]',
  '[contenteditable=""]', '[contenteditable=true]', 'table', '[role=grid]', '[role=table]',
].join(',');
const CONTEXT = 'h1,h2,h3,legend,[role=heading],[role=alert],[role=status],dialog[open] > h2';
const ANY = `${INTERACTIVE},${CONTEXT}`;
const BUTTON_INPUTS = new Set(['submit', 'button', 'reset', 'image']);

/** The latest snapshot: id -> element. Ids from an older snapshot are gone. */
let current: { byId: Map<string, Element>; result: SnapshotResult; gen: string } | null = null;
/** A fresh token per snapshot: an action carries the token of the snapshot its ids came from. */
export const snapshotGen = (): string | null => current?.gen ?? null;
export const elementFor = (id: string): Element | undefined => current?.byId.get(id);
export const lastSnapshot = (): SnapshotResult | null => current?.result ?? null;

const txt = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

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
    else if (k instanceof Element && !SKIP_TEXT.has(k.tagName) && k.getAttribute('role') !== 'listbox') textParts(k, withPseudo, out);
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
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const t = spacedText(p);
    if (t.length > own.length) return clip(t, 80);
  }
  return '';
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
  if (el.getAttribute('aria-haspopup') === 'listbox') return 'combobox';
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

export function labelFor(el: Element, kind: Kind): string {
  const aria = byIdRef(el, el.getAttribute('aria-labelledby')) || txt(el.getAttribute('aria-label'));
  if (aria) return aria;
  const id = el.getAttribute('id');
  if (id) {
    const lab = rootOf(el).querySelector(`label[for="${CSS.escape(id)}"]`);
    if (lab) { const t = ownText(lab); if (t) return t; }
  }
  const wrap = el.closest('label');
  if (wrap) { const t = ownText(wrap); if (t) return t; }
  if (kind === 'table') {
    const cap = (el as HTMLTableElement).caption?.textContent;
    if (txt(cap)) return txt(cap);
    // The nearest heading before the table: its previous siblings, then those of up to 3 wrapping elements.
    for (let node: Element | null = el, up = 0; node && up < 4; node = node.parentElement, up++) {
      let p = node.previousElementSibling;
      for (let i = 0; p && i < 3; i++, p = p.previousElementSibling) if (/^H[1-6]$/.test(p.tagName)) return txt(p.textContent);
    }
    return 'Table';
  }
  if (kind === 'button' || kind === 'link') {
    const t = ownText(el) || txt((el as HTMLInputElement).value) || txt(el.getAttribute('alt'));
    if (t) return t;
    // An input button with no value shows the browser's default text; the label must say what the human sees.
    if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'image')) return 'Submit';
    if (el instanceof HTMLInputElement && el.type === 'reset') return 'Reset';
    const img = el.querySelector('img[alt]');
    if (img) return txt(img.getAttribute('alt'));
  }
  if ((kind === 'checkbox' || kind === 'radio') && el.tagName !== 'INPUT') { const t = ownText(el); if (t) return t; }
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
  return Array.from(lb.querySelectorAll('[role=option]')).filter((o) => !visibleOnly || isVisible(o)).map((o) => txt(o.textContent)).filter(Boolean);
}

export function isVisible(el: Element): boolean {
  const h = el as HTMLElement;
  if (typeof h.checkVisibility === 'function' && !h.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

/** A hidden native checkbox or radio is still usable through its visible label. */
function proxyLabel(el: Element): Element | null {
  if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return null;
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
  if (lg) return txt(lg.textContent);
  const rg = el.closest('[role=radiogroup],[role=group]');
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
  const trs = Array.from(el.querySelectorAll('tr,[role=row]'));
  const head = trs.filter((r) => r.closest('thead') || (r.querySelector('th,[role=columnheader]') && !r.querySelector('td,[role=cell],[role=gridcell]'))).length;
  const cols = trs.reduce((m, r) => Math.max(m, r.querySelectorAll('td,th,[role=cell],[role=gridcell],[role=columnheader]').length), 0);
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
  if ((el.getAttribute('role') ?? '') !== 'option') return false;
  const lb = el.closest('[role=listbox]');
  return !!lb && owned.has(lb);
}

export function takeSnapshot(): SnapshotResult {
  const nodes = collect(document, ANY);
  const owned = new Set<Element>();
  for (const el of nodes) if (kindOf(el) === 'combobox') { const lb = listboxOf(el); if (lb) owned.add(lb); }
  const items: SnapItem[] = [];
  const els: Element[] = [];
  const kept = new Set<Element>();
  for (const el of nodes) {
    if (el.matches(CONTEXT) && !el.matches(INTERACTIVE)) {
      if (!isVisible(el)) continue;
      const role = el.getAttribute('role');
      const level = Number(el.getAttribute('aria-level') ?? '2');
      if (role === 'heading' && level > 3) continue;
      const t = txt(el.textContent);
      if (!t) continue;
      items.push({ t: 'ctx', prefix: role === 'alert' || role === 'status' ? '!' : '#', text: t, inViewport: inViewport(el) });
      continue;
    }
    const kind = kindOf(el);
    if (!kind) continue;
    if (ownedByCombobox(el, owned)) continue;
    if (!isVisible(el) && !proxyLabel(el)) continue;
    // A control nested in a button or link we already list is part of it (a table is a container, not a control).
    const parentCtl = el.parentElement?.closest('a[href],button,[role=button],[role=link]');
    if (parentCtl && kept.has(parentCtl)) continue;
    if (kind === 'table' && tableShape(el).rows === 0) continue;
    els.push(el); kept.add(el);
    items.push({ t: 'el', el: describe(el, kind, els.length - 1) });
  }
  const meta = { url: location.href, title: document.title, scrollY: scrollY, scrollHeight: document.documentElement.scrollHeight };
  const result = formatSnapshot(meta, items);
  const byId = new Map<string, Element>();
  for (const [id, ref] of Object.entries(result.refs)) byId.set(id, els[ref]);
  current = { byId, result, gen: crypto.randomUUID() };
  return result;
}

/** Table rows as objects keyed by header text (code, not the model, copies data out). */
export function extractTable(el: Element): { headers: string[]; rows: Record<string, string>[] } {
  const trs = Array.from(el.querySelectorAll('tr,[role=row]')).filter((r) => isVisible(r));
  let headers: string[] = [];
  const body: Element[] = [];
  for (const r of trs) {
    const ths = r.querySelectorAll('th,[role=columnheader]');
    const tds = r.querySelectorAll('td,[role=cell],[role=gridcell]');
    if (!headers.length && ths.length && !tds.length) { headers = Array.from(ths).map((c) => txt(c.textContent)); continue; }
    body.push(r);
  }
  const rows = body.map((r) => {
    const cells = Array.from(r.querySelectorAll('td,th,[role=cell],[role=gridcell]')).map((c) => txt(c.textContent));
    const o: Record<string, string> = {};
    cells.forEach((c, i) => { o[headers[i] || `col${i + 1}`] = c; });
    return o;
  });
  return { headers, rows };
}
