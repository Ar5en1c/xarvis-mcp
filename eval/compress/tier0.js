// SPDX-License-Identifier: Apache-2.0
// Tier 0 page extractor (benchmark prototype, runs in the page): one pass over the DOM (open shadow roots included)
// that keeps what an agent can act on, with its accessible name, role, state, a short context, its box, whether it is
// in the viewport, and whether something else covers it (document.elementsFromPoint at the element's visible center).
// No model, no network. It reads only standard DOM, ARIA and layout data; it never reads ids, classes or data attributes,
// so fixture answers cannot leak through it. Defines window.XT0 = { extract, render }.
(() => {
  const ACT = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', '[contenteditable=""]', '[contenteditable=true]',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=combobox]', '[role=textbox]', '[role=searchbox]',
    '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]', '[role=tab]', '[role=option]', '[role=treeitem]', '[role=slider]',
    '[role=spinbutton]', '[role=gridcell][tabindex]', '[tabindex]:not([tabindex="-1"])', '[onclick]',
  ].join(',');
  const CTX = 'h1,h2,h3,h4,legend,[role=heading],[role=alert],[role=status],[role=dialog],dialog[open]';
  const txt = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const IMPLICIT = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' };
  const INPUT_ROLE = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', submit: 'button', button: 'button', reset: 'button', image: 'button', search: 'searchbox', file: 'button' };

  function walk(root, out) {
    for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) walk(el.shadowRoot, out); }
    return out;
  }
  const rootOf = (el) => el.getRootNode();
  const byRef = (el, ids) => (ids ? txt(ids.split(/\s+/).map((i) => (rootOf(el).getElementById?.(i) ?? document.getElementById(i))?.textContent ?? '').join(' ')) : '');
  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r) return r.split(/\s+/)[0];
    if (el.tagName === 'INPUT') return INPUT_ROLE[(el.type || 'text').toLowerCase()] ?? 'textbox';
    if (el.isContentEditable) return 'textbox';
    return IMPLICIT[el.tagName] ?? 'clickable';
  }
  function nameOf(el) {
    const a = byRef(el, el.getAttribute('aria-labelledby')) || txt(el.getAttribute('aria-label'));
    if (a) return a;
    if (el.id) { const l = rootOf(el).querySelector?.(`label[for="${CSS.escape(el.id)}"]`); if (l && txt(l.textContent)) return txt(l.textContent); }
    const w = el.closest('label'); if (w && txt(w.textContent)) return txt(w.textContent);
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type) && el.value) return txt(el.value);
    const t = txt(el.innerText ?? el.textContent);
    if (t && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return t;
    const img = el.querySelector?.('img[alt],svg[aria-label],[title]');
    return txt(el.getAttribute('alt')) || txt(el.getAttribute('title')) || txt(img?.getAttribute('alt') ?? img?.getAttribute('aria-label') ?? img?.getAttribute('title')) || txt(el.getAttribute('placeholder')) || txt(el.getAttribute('name')) || '';
  }
  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0;
  }
  // The nearest text around an element that says which row, card or section it belongs to.
  function contextOf(el, own) {
    let row = '';
    for (let p = el.parentElement, up = 0; p && p !== document.body && up < 6; p = p.parentElement, up++) {
      const t = txt(p.innerText);
      // The first ancestor that shows more than the element is its row or card; a whole form or list is too wide to help.
      if (t.length > own.length + 2) { row = t.length <= 200 ? t : ''; break; }
    }
    let head = '';
    for (let p = el; p && !head; p = p.parentElement) {
      if (p.matches?.('fieldset')) head = txt(p.querySelector('legend')?.textContent);
      let s = p.previousElementSibling;
      for (let i = 0; s && i < 4 && !head; s = s.previousElementSibling, i++) if (/^H[1-4]$/.test(s.tagName) || s.getAttribute('role') === 'heading') head = txt(s.textContent);
    }
    const parts = [];
    if (head && head !== own && !row.includes(head)) parts.push(clip(head, 40));
    if (row) parts.push(clip(row.replace(own, '').trim(), 90));
    return parts.filter(Boolean).join(' | ');
  }
  function occludedAt(el, b) {
    const x = Math.min(Math.max(b.left + b.width / 2, 1), innerWidth - 2), y = Math.min(Math.max(b.top + b.height / 2, 1), innerHeight - 2);
    const top = (rootOf(el).elementsFromPoint ?? document.elementsFromPoint).call(rootOf(el), x, y)[0];
    if (!top) return false;
    if (top === el || el.contains(top) || top.contains(el)) return false;
    if (top.tagName === 'LABEL' && (top.control === el || top.contains(el))) return false;
    // A host's shadow content counts as the host.
    if (top.shadowRoot && top.shadowRoot.contains(el)) return false;
    return true;
  }

  function extract() {
    const t0 = performance.now();
    const all = walk(document, []);
    const cand = [];
    const kept = new Set();
    for (const el of all) {
      const isCtx = el.matches(CTX);
      let isAct = el.matches(ACT);
      // A plain element that looks clickable (pointer cursor) and is not inside something already kept.
      if (!isAct && !isCtx && el.children.length < 4 && getComputedStyle(el).cursor === 'pointer') {
        const p = el.parentElement;
        if (!p || getComputedStyle(p).cursor !== 'pointer') isAct = true;
      }
      if (!isAct && !isCtx) continue;
      if (!visible(el) && !(el.tagName === 'INPUT' && el.labels?.[0] && visible(el.labels[0]))) continue;
      if (isAct) {
        const anc = el.parentElement?.closest('a[href],button,[role=button],[role=link],[role=option],[role=menuitem],[role=tab]');
        if (anc && kept.has(anc)) continue;
      }
      const b = el.getBoundingClientRect();
      const vp = b.bottom > 0 && b.right > 0 && b.top < innerHeight && b.left < innerWidth;
      const name = nameOf(el);
      const c = { el, kind: isAct ? 'act' : 'ctx', role: isAct ? roleOf(el) : (el.getAttribute('role') ?? el.tagName.toLowerCase()), name: clip(name, 80), vp,
        box: [Math.round(b.left + scrollX), Math.round(b.top + scrollY), Math.round(b.width), Math.round(b.height)] };
      if (isAct) {
        const ctx = contextOf(el, name);
        if (ctx) c.ctx = ctx;
        const st = [];
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') st.push('disabled');
        if (el.checked || el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true') st.push('checked');
        const ex = el.getAttribute('aria-expanded'); if (ex) st.push(ex === 'true' ? 'expanded' : 'collapsed');
        if (el.required || el.getAttribute('aria-required') === 'true') st.push('required');
        if (st.length) c.st = st;
        if ('value' in el && typeof el.value === 'string' && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && !['checkbox', 'radio', 'submit', 'button'].includes(el.type)) c.val = clip(txt(el.value), 40);
        if (el.tagName === 'SELECT') c.opts = Array.from(el.options).slice(0, 12).map((o) => clip(txt(o.label || o.textContent), 24));
        if (vp && occludedAt(el, el.getBoundingClientRect())) c.occ = true;
        kept.add(el);
      }
      cand.push(c);
    }
    cand.forEach((c, i) => { c.i = i; });
    return { cand, ms: performance.now() - t0, nodes: all.length };
  }

  // One compact JSON object per line; fields left out when empty.
  function render(cands, meta) {
    const lines = cands.map((c) => {
      const o = { i: c.i, r: c.role, n: c.name };
      if (c.ctx) o.c = c.ctx;
      if (c.val) o.v = c.val;
      if (c.opts) o.o = c.opts;
      if (c.st) o.s = c.st;
      if (!c.vp) o.off = 1;
      if (c.occ) o.occ = 1;
      return JSON.stringify(o);
    });
    return JSON.stringify(meta) + '\n' + lines.join('\n');
  }
  window.XT0 = { extract, render };
})();
