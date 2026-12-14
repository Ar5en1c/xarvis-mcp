// SPDX-License-Identifier: Apache-2.0
// Listener recorder: runs in the page's MAIN world at document_start (manifest content script, world MAIN) and notes
// which elements get click style listeners, so the snapshot can index clickable spans, divs and list items that have no
// role (MiniWoB++ miss audit gap G1). It writes nothing to the DOM: no attributes, no classes, no nodes.
//
// The snapshot code runs in the isolated world and cannot read this world's variables. It asks by dispatching
// 'xarvis:probe' on document with a fresh random nonce as detail; this script answers by dispatching an event named
// with that nonce on every clickable element it knows (composed, so elements in open shadow roots answer too), and the
// snapshot collects event.composedPath()[0]. Both worlds see the same DOM nodes, so nothing is serialized.
//
// Threat model: the page shares this world and can read the nonce, forge answers or wrap this script. A forged answer
// only adds a candidate to the snapshot (named by its own text and still classified by risk.ts); a suppressed answer
// drops back to the snapshot without clickables. Approvals and destructive checks never read anything from here.

declare global { interface Window { __xarvisRecorder?: boolean } }

const CLICKY = new Set(['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'touchstart']);
const NONCE_RE = /^xarvis-[0-9a-f-]{36}$/;
const MAX_SCAN = 20000;

if (!window.__xarvisRecorder) {
  Object.defineProperty(window, '__xarvisRecorder', { value: true, enumerable: false });
  const seen = new WeakSet<Element>();
  const refs = new Set<WeakRef<Element>>();
  // Listeners on the page roots serve the whole page (delegation); they say nothing about any one element.
  const note = (el: Element): void => {
    if (seen.has(el) || el === document.documentElement || el === document.body) return;
    seen.add(el);
    refs.add(new WeakRef(el));
  };
  const orig = EventTarget.prototype.addEventListener;
  // A Proxy keeps the native function's name and length; its toString reads as native code, without the name.
  EventTarget.prototype.addEventListener = new Proxy(orig, {
    apply(target, self, args: Parameters<EventTarget['addEventListener']>) {
      try { if (args[1] && CLICKY.has(String(args[0])) && self instanceof Element) note(self); } catch { /* never break the page */ }
      return Reflect.apply(target, self, args);
    },
  });

  type JQ = ((x: unknown) => { find(sel: string): ArrayLike<Element> }) & { _data?: (el: unknown, key: string) => Record<string, { selector?: string }[]> | undefined };

  /** Clickables known only at snapshot time: jQuery delegated handlers, React onClick props, onclick properties. */
  function delegated(out: Set<Element>): void {
    const all = document.querySelectorAll('*');
    const n = Math.min(all.length, MAX_SCAN);
    const jq = (window as unknown as { jQuery?: JQ }).jQuery;
    const jqScan = (node: unknown): void => {
      const ev = jq!._data!(node, 'events');
      if (!ev) return;
      for (const type of Object.keys(ev)) {
        if (!CLICKY.has(type)) continue;
        for (const h of ev[type]) if (h.selector) { try { for (const m of Array.from(jq!(node).find(h.selector))) out.add(m); } catch { /* bad selector */ } }
      }
    };
    const hasJq = typeof jq === 'function' && typeof jq._data === 'function';
    // Delegated handlers on the page roots name their targets by selector: those targets count, the roots do not.
    if (hasJq) for (const root of [document, document.documentElement, document.body]) { try { if (root) jqScan(root); } catch { /* ignore */ } }
    for (let i = 0; i < n; i++) {
      const el = all[i];
      if (el === document.documentElement || el === document.body) continue;
      if (typeof (el as HTMLElement).onclick === 'function') out.add(el);
      // Each React root has its own random suffix, so every element's own keys are read (a plain element has none).
      for (const k of Object.keys(el)) {
        if (!k.startsWith('__reactProps$')) continue;
        const p = (el as unknown as Record<string, { onClick?: unknown } | undefined>)[k];
        if (p && typeof p.onClick === 'function') out.add(el);
      }
      if (hasJq) { try { jqScan(el); } catch { /* ignore */ } }
    }
  }

  document.addEventListener('xarvis:probe', (e) => {
    const nonce = (e as CustomEvent).detail;
    if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return;
    const out = new Set<Element>();
    for (const r of refs) { const el = r.deref(); if (!el) refs.delete(r); else if (el.isConnected) out.add(el); }
    try { delegated(out); } catch { /* the recorded set still answers */ }
    for (const el of out) { try { el.dispatchEvent(new Event(nonce, { bubbles: true, composed: true })); } catch { /* one element failing does not stop the rest */ } }
  }, true);
}

export {};
