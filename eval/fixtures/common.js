// SPDX-License-Identifier: Apache-2.0
// Shared fixture helpers. `controlled` reproduces how React tracks an input: an instance level value setter
// records the last value the app wrote, and the input event only counts as a change when the DOM value differs
// from it. So `el.value = x` plus an input event is ignored (and undone by the next render), exactly like React;
// only a native prototype setter or real typing gets through.
window.__fixture = { name: document.documentElement.dataset.fixture, events: [] };
const log = (e) => { window.__fixture.events.push(e); };

function controlled(el, get, set, render) {
  const proto = Object.getPrototypeOf(el);
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  let tracked = desc.get.call(el);
  Object.defineProperty(el, 'value', {
    configurable: true,
    get() { return desc.get.call(this); },
    set(v) { tracked = String(v); desc.set.call(this, v); },
  });
  const onEvent = () => {
    const v = desc.get.call(el);
    if (v !== tracked) { tracked = v; set(v); render(); }
  };
  el.addEventListener('input', onEvent);
  el.addEventListener('change', onEvent);
  return () => { if (el.value !== get()) el.value = get(); };
}

/** A small accessible combobox: input[role=combobox] + listbox of role=option, filters as you type. */
function combobox(input, listbox, options, onPick) {
  const render = (q) => {
    const want = q.trim().toLowerCase();
    listbox.replaceChildren(...options.filter((o) => o.toLowerCase().includes(want)).map((o, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option'); li.id = `${listbox.id}-o${i}`; li.textContent = o;
      li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(o); });
      return li;
    }));
  };
  const open = () => { listbox.hidden = false; input.setAttribute('aria-expanded', 'true'); render(input.value); };
  const close = () => { listbox.hidden = true; input.setAttribute('aria-expanded', 'false'); };
  const pick = (o) => { onPick(o); close(); };
  input.addEventListener('focus', open);
  input.addEventListener('click', open);
  input.addEventListener('input', () => { open(); render(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') { const first = listbox.querySelector('[role=option]'); if (first && !listbox.hidden) { e.preventDefault(); pick(first.textContent); } }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  close();
}
