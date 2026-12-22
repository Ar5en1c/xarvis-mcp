// SPDX-License-Identifier: Apache-2.0
// Page bundle entry, the same file in both modes. In the extension it is the content script and answers the background
// worker only (chrome.runtime messages; pages cannot reach this). In CDP mode (xarvis-mcp) it is injected into a CDP
// isolated world, where page scripts cannot see or patch it, and the driver calls globalThis.__xarvis(request) with the
// same request and reply shapes.
import { snapshotGen, takeSnapshot } from './domObserver.ts';
import { execute } from './actionExecutor.ts';
import type { ContentRequest } from '../shared/messages.ts';

declare global { interface Window { __xarvisContent?: boolean } }

/** A spoken scroll: the page, or the tallest scrolling area on screen when the page itself does not scroll. */
function scrollPage(dir: 'down' | 'up' | 'top' | 'bottom'): { ok: boolean; detail: string } {
  const root = document.scrollingElement ?? document.documentElement;
  let el: Element = root;
  if (root.scrollHeight <= root.clientHeight + 4) {
    let best = 0;
    for (const x of document.querySelectorAll('main, section, div, ul, [role=main], [role=feed]')) if (x.scrollHeight > x.clientHeight + 40 && x.clientHeight > Math.max(best, 200) && /auto|scroll/.test(getComputedStyle(x).overflowY)) { best = x.clientHeight; el = x; }
  }
  const from = el.scrollTop, page = el === root ? innerHeight : el.clientHeight;
  el.scrollTo({ top: dir === 'top' ? 0 : dir === 'bottom' ? el.scrollHeight : from + (dir === 'down' ? 0.8 : -0.8) * page, behavior: 'instant' });
  return el.scrollTop !== from ? { ok: true, detail: `scrolled ${dir}` } : { ok: false, detail: `already at the ${dir === 'down' || dir === 'bottom' ? 'bottom' : 'top'}` };
}

async function dispatch(msg: ContentRequest): Promise<unknown> {
  try {
    if (msg?.type === 'snapshot') {
      const r = takeSnapshot({ goal: typeof msg.goal === 'string' ? msg.goal : undefined, maxTokens: typeof msg.maxTokens === 'number' ? msg.maxTokens : undefined, more: typeof msg.more === 'string' ? msg.more : undefined });
      return { ok: true, gen: snapshotGen(), text: r.text, index: r.index, elements: r.elements, omitted: r.omitted, chars: r.chars, tokens: r.tokens, more: r.more };
    }
    if (msg?.type === 'scroll') return scrollPage(msg.dir);
    if (msg?.type === 'history') { const by = msg.dir === 'forward' ? 1 : -1; setTimeout(() => history.go(by), 0); return { ok: true, detail: '' }; }
    if (msg?.type === 'execute') return await execute(msg.action, msg.approved === true, { label: msg.approvedLabel, option: msg.approvedOption, ctx: msg.approvedCtx, destructive: msg.approvedDestructive, shown: msg.approvedShown, url: msg.approvedUrl, gen: msg.gen });
    return { ok: false, detail: 'unknown request' };
  } catch (e) {
    return { ok: false, detail: `content script error: ${(e as Error).message}` };
  }
}

if (!window.__xarvisContent) {
  window.__xarvisContent = true;
  // The same bundle runs where there is no extension (a CDP isolated world, a test page): register only when it exists.
  const runtime = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
  if (runtime?.onMessage) {
    runtime.onMessage.addListener((msg: ContentRequest, sender, reply) => {
      if (sender.id !== runtime.id || sender.tab) return false; // only the extension's own worker
      if (msg?.to !== 'content') return false;
      dispatch(msg).then(reply);
      return true;
    });
  } else {
    // CDP mode: the driver evaluates in this isolated world only. Not writable, so nothing here can swap it.
    Object.defineProperty(globalThis, '__xarvis', { value: (msg: ContentRequest) => dispatch(msg), enumerable: false, writable: false, configurable: false });
  }
}
