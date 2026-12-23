// SPDX-License-Identifier: Apache-2.0
// Content script, part 2: run one verified action on the live page, then check that it took effect
// (verify-and-repair). The destructive gate is re-checked here on the live element, independent of the model.
import type { Action, Kind } from '../contract/contract.ts';
import { classifyRisk, needsApproval, normText, NO_UPLOAD } from '../contract/risk.ts';
import { clip, LABEL_MAX } from '../contract/snapshot.ts';
import { contextOf, deepAll, elementFor, shownText, extractTable, isRow, isVisible, kindOf, labelFor, listboxOf, optionTexts, riskTexts, snapshotGen, snapKindOf, listedKindOf, valueOf } from './domObserver.ts';
import { toTime24 } from './values.ts';

export interface ExecResult {
  ok: boolean;
  /** How the effect was confirmed, or why it failed. */
  detail: string;
  /** The first strategy failed verification and a repair strategy fixed it. */
  repaired?: boolean;
  mutations?: number;
  data?: unknown;
  needsApproval?: boolean;
  /** A fill on a file input: every check passed, and the caller has to set the file. */
  fileInput?: boolean;
  /** With needsApproval: the destructive listbox option the executor would click, shown on the approval card. */
  option?: string;
}

/** What the human approved: the target label and option shown on the card, and the snapshot the ids came from. */
export interface Binding { label?: string; option?: string; gen?: string; ctx?: string; destructive?: boolean; /** Text the target showed on the card. */ shown?: string; /** Page URL the card was shown for. */ url?: string }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const txt = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

/** Count DOM mutations while fn runs plus a settle window (quiet for 120 ms, at most maxMs). */
async function watch<T>(fn: () => Promise<T> | T, maxMs = 1500): Promise<{ value: T; mutations: number; urlChanged: boolean }> {
  let n = 0, last = performance.now();
  const mo = new MutationObserver((recs) => { n += recs.length; last = performance.now(); });
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const url = location.href;
  const t0 = performance.now();
  try {
    const value = await fn();
    await sleep(30);
    while (performance.now() - t0 < maxMs && performance.now() - last < 120) await sleep(30);
    return { value, mutations: n, urlChanged: location.href !== url };
  } finally { mo.disconnect(); }
}

function center(el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/**
 * The full pointer and mouse sequence a real click produces, at the element's center, then the native
 * activation (el.click()). Events from a content script have isTrusted false; this reaches handlers on
 * pointerdown, mousedown, mouseup and click, which covers React, Vue and most custom widgets.
 */
export function pointerClick(el: Element): void {
  const h = el as HTMLElement;
  h.scrollIntoView?.({ block: 'center', inline: 'center' });
  const { x, y } = center(el);
  const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
  const pe = (t: string, buttons: number) => el.dispatchEvent(new PointerEvent(t, { ...base, buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  const me = (t: string, buttons: number) => el.dispatchEvent(new MouseEvent(t, { ...base, buttons }));
  pe('pointerover', 0); pe('pointerenter', 0); me('mouseover', 0);
  pe('pointerdown', 1); me('mousedown', 1);
  h.focus?.({ preventScroll: true });
  pe('pointerup', 0); me('mouseup', 0);
  // An SVG element has no click(): send the click event itself.
  if (typeof h.click === 'function') h.click(); else me('click', 0);
}

/** Set a value the way a framework's input tracker sees it (native setter, then input and change events). */
export function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (set) set.call(el, value); else el.value = value;
}

function fireInput(el: Element, data: string | null, inputType = 'insertText'): void {
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data, inputType }));
}
const fireChange = (el: Element) => el.dispatchEvent(new Event('change', { bubbles: true }));
const key = (el: Element, type: 'keydown' | 'keyup' | 'keypress', k: string) =>
  el.dispatchEvent(new KeyboardEvent(type, { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, bubbles: true, cancelable: true, composed: true }));

/** Best effort normalization to the YYYY-MM-DD a date input needs. */
export function toIsoDate(v: string): string {
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return s;
}

/** The value a fill should set: dates and times in the format their input takes, anything else as given. */
const fillValue = (el: Element, v: string): string => el instanceof HTMLInputElement ? (el.type === 'date' ? toIsoDate(v) : el.type === 'time' ? toTime24(v) : v) : v;

/** fill: one shot with the native setter. */
function fillOnce(el: Element, value: string): void {
  const h = el as HTMLElement;
  h.scrollIntoView?.({ block: 'center' });
  h.focus?.({ preventScroll: true });
  el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNativeValue(el, value);
    fireInput(el, value);
    fireChange(el);
  } else {
    h.textContent = value;
    fireInput(el, value);
  }
}

/** fill repair: clear, then type key by key (keydown, value, input, keyup), then blur. */
async function fillTyped(el: Element, value: string): Promise<void> {
  const h = el as HTMLElement;
  h.focus?.({ preventScroll: true });
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNativeValue(el, ''); fireInput(el, null, 'deleteContentBackward');
    let cur = '';
    for (const ch of value) {
      key(el, 'keydown', ch); key(el, 'keypress', ch);
      cur += ch; setNativeValue(el, cur); fireInput(el, ch);
      key(el, 'keyup', ch);
      await sleep(4);
    }
    fireChange(el);
  } else {
    h.textContent = value; fireInput(el, value);
  }
  // Blur commits the change on many inputs, but on a widget with an open list it may commit the highlighted option.
  if (optionsOpen()) return;
  h.blur?.();
  el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
}

function currentValue(el: Element, kind: Kind): string { return valueOf(el, kind) ?? ''; }
function fillOk(el: Element, kind: Kind, want: string): boolean {
  const got = currentValue(el, kind);
  return el instanceof HTMLInputElement && (el.type === 'date' || el.type === 'time') ? got === fillValue(el, want) : txt(got) === txt(want);
}

/** Visible options of a combobox's listbox, or of any listbox that is open on the page. */
function visibleOptions(el: Element): Element[] {
  const lb = listboxOf(el);
  // The combobox's own listbox; without an aria link, only options that sit inside an open listbox.
  if (lb && !(lb instanceof HTMLDataListElement)) return Array.from(lb.querySelectorAll('[role=option i]')).filter(isVisible);
  return Array.from(document.querySelectorAll('[role=listbox i] [role=option i]')).filter(isVisible);
}

const OPTION_SEL = '[role=option i],[role=menuitem i],[role=menuitemradio i],[role=menuitemcheckbox i]';
/** Any open option or menu item on the page that the destructive rule matches (keys or blur could commit it without a click). */
function destructiveOptionOpen(): boolean {
  return deepAll(OPTION_SEL).some((o) => isVisible(o) && !!classifyRisk('button', riskTexts(o, o.textContent ?? '')));
}
/** Escape to every expanded combobox and to the focused element: closes open lists without committing anything. */
function closeOpenLists(): void {
  const targets = new Set<Element>(deepAll('[aria-expanded="true"]'));
  let f: Element | null = document.activeElement;
  while (f?.shadowRoot?.activeElement) f = f.shadowRoot.activeElement;
  if (f && f !== document.body) targets.add(f);
  for (const t of targets) { key(t, 'keydown', 'Escape'); key(t, 'keyup', 'Escape'); }
}

/** Any open option or menu item at all: some widgets commit the highlighted one on blur. */
function optionsOpen(): boolean {
  return deepAll(OPTION_SEL).some(isVisible);
}

function matchOption(opts: Element[], want: string): Element | undefined {
  const w = normText(want);
  const t = (o: Element) => normText(o.textContent);
  return opts.find((o) => t(o) === w) ?? opts.find((o) => t(o).startsWith(w)) ?? opts.find((o) => t(o).includes(w));
}

async function waitFor<T>(fn: () => T | undefined | null | false, ms = 1200): Promise<T | undefined> {
  const t0 = performance.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() - t0 > ms) return undefined;
    await sleep(40);
  }
}

function checkedOf(el: Element): boolean {
  if (el instanceof HTMLInputElement) return el.checked;
  return el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true';
}

function clickTarget(el: Element): Element {
  // A hidden native checkbox or radio is pressed through its visible label.
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio') && !isVisible(el) && el.labels?.[0]) return el.labels[0];
  return el;
}

class NeedsApproval extends Error {
  constructor(msg: string, readonly option?: string) { super(msg); }
}
class Refused extends Error {}

/**
 * Run one action that already passed verifyAction. `approved` is the human's yes from the side panel, bound to
 * `approvedLabel`: the target label shown on the approval card.
 */
export async function execute(a: Action, approved: boolean, bind: Binding = {}): Promise<ExecResult> {
  // Ids name elements of one snapshot only. If the page was snapshotted again since, the id may name something else.
  if (bind.gen !== undefined && a.target !== null && bind.gen !== snapshotGen()) return { ok: false, detail: 'the page was snapshotted again since this action was planned; ids changed, not run' };
  // Checked here too, in the page, so a route change between the caller's check and this call is caught.
  if (approved && bind.url !== undefined && location.href !== bind.url) return { ok: false, detail: `the page changed since the approval (${location.href.slice(0, 120)}); not run` };
  // A list with a destructive option left open (a click on a combobox opens one) would be committed by the focus move
  // this action makes. Close it with Escape first; if it stays open, do not act. Picking from that very list is a
  // select on its combobox, which runs through the option guard instead.
  const tgt = a.target ? elementFor(a.target) : undefined;
  const pickingFromIt = a.action === 'select' && !!tgt && tgt.getAttribute('aria-expanded') === 'true';
  if (a.action !== 'done' && a.action !== 'ask_user' && !pickingFromIt && destructiveOptionOpen()) {
    closeOpenLists();
    await sleep(60);
    if (destructiveOptionOpen()) return { ok: false, detail: 'a list with a destructive option is open and did not close; not acting, a focus change could commit it' };
  }
  let r: ExecResult;
  try { r = await run(a, approved, bind); } catch (e) {
    if (e instanceof NeedsApproval) r = { ok: false, detail: e.message, needsApproval: true, option: e.option };
    else if (e instanceof Refused) r = { ok: false, detail: e.message };
    else throw e;
  }
  // A combobox list left open (after a fill, a failed pick, or a pause for approval) could be committed by the next
  // focus change, so it is closed with Escape, which commits nothing.
  const el = a.target ? elementFor(a.target) : undefined;
  if (el && (a.action === 'fill' || a.action === 'select') && kindOf(el) === 'combobox' && optionsOpen()) {
    key(el, 'keydown', 'Escape'); key(el, 'keyup', 'Escape');
    await sleep(60);
    if (r.ok && a.action === 'fill' && !fillOk(el, 'combobox', a.value)) r = { ok: false, detail: 'the value did not stay after the open list was closed' };
  }
  return r;
}

async function run(a: Action, approved: boolean, bind: Binding): Promise<ExecResult> {
  const approvedLabel = bind.label;
  /** The target and the nodes that stand for it (its click target, its labels): what an approval of the target covers. */
  let self: Element[] = [];
  /**
   * Every click this executor dispatches goes through here. A destructive node needs the human, whatever the action is
   * called. Without approval it pauses and names the node; with approval it clicks only the approved target (or the
   * nodes that stand for it) or the exact node named on the card, and refuses any other destructive node.
   */
  const click = (node: Element): void => {
    const k = kindOf(node);
    // Anything clicked is classified as a button: a text box or table taking a click is still a click target.
    const kk = !k || k === 'table' || k === 'textarea' ? 'button' : k;
    const text = txt(k ? labelFor(node, k) : node.textContent) || shownText(node);
    if (classifyRisk(kk, riskTexts(node, text))) {
      const named = bind.option !== undefined && normText(text) === normText(bind.option);
      // The card names the node when it is not the target, or when the page shows it differently from the target label.
      const shown = shownText(node) || text;
      const nameIt = !self.includes(node) || normText(shown) !== normText(bind.label ?? labelFor(self[0], kindOf(self[0]) ?? 'button'));
      if (!approved) throw new NeedsApproval(`destructive ${(node.getAttribute('role') ?? '').toLowerCase() === 'option' ? 'option' : 'element'} "${text.slice(0, 60)}": needs human approval`, nameIt ? (self.includes(node) ? shown : text) : undefined);
      if (!self.includes(node) && !named) throw new Refused(`would click destructive "${text.slice(0, 60)}", which is not what was approved; not run`);
    }
    pointerClick(node);
  };
  if (a.action === 'ask_user' || a.action === 'done') return { ok: true, detail: 'no page action' };
  if (a.action === 'scroll' && a.target === null) {
    const y0 = scrollY;
    window.scrollBy({ top: (a.value === 'up' ? -1 : 1) * Math.round(innerHeight * 0.8), behavior: 'instant' as ScrollBehavior });
    await sleep(80);
    const moved = scrollY !== y0;
    return { ok: true, detail: moved ? `scrolled to ${Math.round(scrollY)}` : 'already at the edge' };
  }
  if (a.action === 'extract' && a.target === null) {
    const t = Array.from(document.querySelectorAll('table,[role=grid i],[role=table i]')).find(isVisible);
    if (!t) return { ok: false, detail: 'no table on the page' };
    const data = extractTable(t);
    return { ok: true, detail: `extracted ${data.rows.length} rows`, data };
  }
  const el = a.target ? elementFor(a.target) : undefined;
  if (!el) return { ok: false, detail: `target ${a.target} is not in the latest snapshot` };
  if (!el.isConnected) return { ok: false, detail: `target ${a.target} left the page; take a new snapshot` };
  const kind = snapKindOf(el);
  if (!kind) return { ok: false, detail: `target ${a.target} is no longer an interactive element` };
  // The model (and any approval card) saw the kind the snapshot listed; a target that turned into something else is a
  // different element as far as they know.
  const listed = listedKindOf(el);
  if (listed && listed !== kind) return { ok: false, detail: `target ${a.target} changed from ${listed} to ${kind} since the snapshot; take a new snapshot` };
  self = [el, clickTarget(el), ...Array.from((el as HTMLInputElement).labels ?? [])];

  // Hard gate, recomputed from the live element: no destructive click without a human approval.
  const liveLabel = labelFor(el, kind);
  // The index (and so the card) holds the label clipped to the contract's limit; compare in that same form.
  if (approved && approvedLabel !== undefined && normText(clip(liveLabel, LABEL_MAX)) !== normText(approvedLabel))
    return { ok: false, detail: `the element changed since the approval ("${liveLabel.slice(0, 40)}" is not "${approvedLabel.slice(0, 40)}"); not run` };
  // Same label, different row (a list re-rendered under the card): the container text must match too.
  if (approved && bind.ctx !== undefined && normText(contextOf(el)) !== normText(bind.ctx))
    return { ok: false, detail: `the element's row changed since the approval ("${contextOf(el).slice(0, 40)}" is not "${bind.ctx.slice(0, 40)}"); not run` };
  // Same label, different visible text (an aria-label kept while the text a person reads changed): not what was approved.
  if (approved && bind.shown !== undefined && (kind === 'button' || kind === 'link' || kind === 'checkbox' || kind === 'radio')) {
    const live = clip(shownText(el), 60);
    if (normText(live) && normText(live) !== normText(bind.shown)) return { ok: false, detail: `the text the element shows changed since the approval ("${live.slice(0, 40)}" is not "${bind.shown.slice(0, 40)}"); not run` };
  }
  const risk = classifyRisk(kind === 'textarea' || kind === 'table' ? 'button' : kind, riskTexts(el, liveLabel));
  // Approved as harmless but destructive now: the human never saw that, so ask again instead.
  if (approved && bind.destructive === false && needsApproval(a.action, risk)) return { ok: false, detail: 'the element became destructive after the approval', needsApproval: true };
  if (needsApproval(a.action, risk) && !approved) return { ok: false, detail: 'destructive element: needs human approval', needsApproval: true };

  switch (a.action) {
    case 'scroll': {
      (el as HTMLElement).scrollIntoView({ block: 'center' });
      await sleep(80);
      return { ok: true, detail: 'scrolled into view' };
    }
    case 'extract': {
      const data = extractTable(el);
      return { ok: true, detail: `extracted ${data.rows.length} rows`, data };
    }
    case 'fill': {
      // Page code cannot set a file. The CDP driver sees fileInput and hands the browser the approved file itself.
      if (el instanceof HTMLInputElement && el.type === 'file') return { ok: false, detail: NO_UPLOAD, fileInput: true };
      const value = fillValue(el, a.value);
      const w = await watch(() => fillOnce(el, value), 600);
      if (fillOk(el, kind, value)) return { ok: true, detail: `value is "${txt(currentValue(el, kind)).slice(0, 40)}"`, mutations: w.mutations };
      const w2 = await watch(() => fillTyped(el, value), 900);
      if (fillOk(el, kind, value)) return { ok: true, repaired: true, detail: 'typed key by key after the setter did not stick', mutations: w2.mutations };
      return { ok: false, detail: `value is "${txt(currentValue(el, kind)).slice(0, 40)}" after fill and typed repair` };
    }
    case 'select': {
      if (el instanceof HTMLSelectElement) {
        const want = normText(a.value);
        // After approval only the option text the human saw on the card counts: no value attribute, no prefix match.
        const shown = (o: HTMLOptionElement) => normText(o.label || o.textContent);
        const opt = Array.from(el.options).find((o) => shown(o) === want)
          ?? (approved ? undefined : Array.from(el.options).find((o) => normText(o.value) === want) ?? Array.from(el.options).find((o) => shown(o).startsWith(want)));
        if (!opt) return { ok: false, detail: `no option "${a.value}"` };
        const w = await watch(() => { el.focus(); setNativeValue(el, opt.value); fireInput(el, null, 'insertReplacementText'); fireChange(el); }, 600);
        if (el.value === opt.value) return { ok: true, detail: `selected "${txt(opt.textContent)}"`, mutations: w.mutations };
        opt.selected = true; fireChange(el);
        return el.value === opt.value ? { ok: true, repaired: true, detail: `selected "${txt(opt.textContent)}" via option.selected` } : { ok: false, detail: 'select value did not change' };
      }
      // Custom combobox: open it, type to filter when it takes text, pick the matching option, confirm the value.
      const w = await watch(async () => {
        if (!visibleOptions(el).length) click(el);
        // After approval only the exact option the human saw may be clicked; no fuzzy match.
        const pick = (): Element | undefined => approved ? visibleOptions(el).find((o) => normText(o.textContent) === normText(bind.option ?? a.value)) : matchOption(visibleOptions(el), a.value);
        let opt = await waitFor(pick, 500);
        if (!opt && (el instanceof HTMLInputElement || el.getAttribute('contenteditable') !== null)) {
          await fillTyped(el, a.value); (el as HTMLElement).focus();
          opt = await waitFor(pick, 1200);
        }
        if (!opt) return null;
        const chosen = txt(opt.textContent);
        click(opt);
        return chosen;
      }, 1500);
      const chosen = w.value;
      if (!chosen) return { ok: false, detail: `no option matching "${a.value}" appeared` };
      const ok = await waitFor(() => normText(currentValue(el, kind)).includes(normText(chosen)) || normText(document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent).includes(normText(chosen)), 600);
      if (ok) return { ok: true, detail: `selected "${chosen}"`, mutations: w.mutations };
      // No keyboard repair (ArrowDown, Enter): the keys commit whichever option is active, not the one checked, and Enter
      // bubbles to page handlers the gate never saw.
      return { ok: false, detail: `picked "${chosen}" but the combobox shows "${txt(currentValue(el, kind)).slice(0, 40)}"` };
    }
    case 'check': {
      const want = a.value === 'true';
      if (checkedOf(el) === want) return { ok: true, detail: `already ${want ? 'checked' : 'unchecked'}` };
      const w = await watch(() => click(clickTarget(el)), 600);
      if (checkedOf(el) === want) return { ok: true, detail: want ? 'checked' : 'unchecked', mutations: w.mutations };
      // Repair: press through the label, then the keyboard.
      const lab = (el as HTMLInputElement).labels?.[0];
      if (lab) { click(lab); await sleep(120); if (checkedOf(el) === want) return { ok: true, repaired: true, detail: 'checked through its label' }; }
      key(el, 'keydown', ' '); key(el, 'keyup', ' ');
      await sleep(120);
      return checkedOf(el) === want ? { ok: true, repaired: true, detail: 'checked with the space key' } : { ok: false, detail: 'checked state did not change' };
    }
    case 'click': {
      const target = clickTarget(el);
      const before = { checked: checkedOf(el), expanded: el.getAttribute('aria-expanded'), focus: document.activeElement };
      const w = await watch(() => click(target), 1500);
      const changed = (w2: { mutations: number; urlChanged: boolean }) => w2.mutations > 0 || w2.urlChanged || checkedOf(el) !== before.checked || el.getAttribute('aria-expanded') !== before.expanded;
      if (changed(w)) return { ok: true, detail: w.urlChanged ? 'navigated' : `${w.mutations} DOM changes`, mutations: w.mutations };
      // Repair: the handler may sit on an inner element (hit test at the center), or listen to keys only.
      const { x, y } = center(target);
      const hit = document.elementFromPoint(x, y);
      // Not in a row: its center can be one of its own controls, which nobody asked to click.
      if (hit && hit !== target && target.contains(hit) && !isRow(target)) {
        const w2 = await watch(() => click(hit), 1200);
        if (changed(w2)) return { ok: true, repaired: true, detail: `clicked inner <${hit.tagName.toLowerCase()}>`, mutations: w2.mutations };
      }
      // No Enter key repair: a synthetic Enter bubbles to page handlers (send a message, confirm a dialog) the gate never saw.
      return { ok: true, detail: 'clicked, no visible change', mutations: 0 };
    }
  }
  return { ok: false, detail: `unsupported action ${a.action}` };
}

/** Options a combobox would offer right now (for the bridge). */
export function comboboxOptions(id: string): string[] {
  const el = elementFor(id);
  return el ? optionTexts(listboxOf(el), true) : [];
}
