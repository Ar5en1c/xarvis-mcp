// SPDX-License-Identifier: Apache-2.0
// Page bundle entry, the same file in both modes. In the extension it is the content script and answers the background
// worker only (chrome.runtime messages; pages cannot reach this). In CDP mode (xarvis-mcp) it is injected into a CDP
// isolated world, where page scripts cannot see or patch it, and the driver calls globalThis.__xarvis(request) with the
// same request and reply shapes.
import { elementFor, snapshotGen, takeSnapshot } from './domObserver.ts';
import { execute } from './actionExecutor.ts';
import type { ContentRequest } from '../shared/messages.ts';

declare global { interface Window { __xarvisContent?: boolean } }

async function dispatch(msg: ContentRequest): Promise<unknown> {
  try {
    if (msg?.type === 'snapshot') {
      const r = takeSnapshot({ goal: typeof msg.goal === 'string' ? msg.goal : undefined, maxTokens: typeof msg.maxTokens === 'number' ? msg.maxTokens : undefined });
      return { ok: true, gen: snapshotGen(), text: r.text, index: r.index, elements: r.elements, omitted: r.omitted, chars: r.chars, tokens: r.tokens };
    }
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
    // The file input an id names, for DOM.setFileInputFiles: only for the snapshot the id came from.
    Object.defineProperty(globalThis, '__xarvisFileInput', { value: (gen: string, id: string) => { const el = gen === snapshotGen() ? elementFor(id) : undefined; return el instanceof HTMLInputElement && el.type === 'file' && el.isConnected ? el : null; }, enumerable: false, writable: false, configurable: false });
    Object.defineProperty(globalThis, '__xarvis', { value: (msg: ContentRequest) => dispatch(msg), enumerable: false, writable: false, configurable: false });
  }
}
