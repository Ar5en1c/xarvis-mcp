// SPDX-License-Identifier: Apache-2.0
// Content script entry: answers the background worker only (chrome.runtime messages; pages cannot reach this).
import { snapshotGen, takeSnapshot } from './domObserver.ts';
import { execute } from './actionExecutor.ts';
import type { ContentRequest } from '../shared/messages.ts';

declare global { interface Window { __xarvisContent?: boolean } }

// The same bundle can run where there is no extension (a CDP isolated world, a test page): register only when it exists.
const runtime = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
if (!window.__xarvisContent && runtime?.onMessage) {
  window.__xarvisContent = true;
  runtime.onMessage.addListener((msg: ContentRequest, sender, reply) => {
    if (sender.id !== runtime.id || sender.tab) return false; // only the extension's own worker
    if (msg?.to !== 'content') return false;
    (async () => {
      try {
        if (msg.type === 'snapshot') {
          const r = takeSnapshot({ goal: typeof msg.goal === 'string' ? msg.goal : undefined, maxTokens: typeof msg.maxTokens === 'number' ? msg.maxTokens : undefined });
          reply({ ok: true, gen: snapshotGen(), text: r.text, index: r.index, elements: r.elements, omitted: r.omitted, chars: r.chars, tokens: r.tokens });
        } else if (msg.type === 'execute') {
          reply(await execute(msg.action, msg.approved === true, { label: msg.approvedLabel, option: msg.approvedOption, ctx: msg.approvedCtx, destructive: msg.approvedDestructive, gen: msg.gen }));
        } else reply({ ok: false, detail: 'unknown request' });
      } catch (e) {
        reply({ ok: false, detail: `content script error: ${(e as Error).message}` });
      }
    })();
    return true;
  });
}
