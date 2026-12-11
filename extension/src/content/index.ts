// SPDX-License-Identifier: Apache-2.0
// Content script entry: answers the background worker only (chrome.runtime messages; pages cannot reach this).
import { takeSnapshot } from './domObserver.ts';
import { execute } from './actionExecutor.ts';
import type { ContentRequest } from '../shared/messages.ts';

declare global { interface Window { __xarvisContent?: boolean } }

if (!window.__xarvisContent) {
  window.__xarvisContent = true;
  chrome.runtime.onMessage.addListener((msg: ContentRequest, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false; // only the extension's own worker
    if (msg?.to !== 'content') return false;
    (async () => {
      try {
        if (msg.type === 'snapshot') {
          const r = takeSnapshot();
          reply({ ok: true, text: r.text, index: r.index, elements: r.elements, omitted: r.omitted, chars: r.chars, tokens: r.tokens });
        } else if (msg.type === 'execute') {
          reply(await execute(msg.action, msg.approved === true, msg.approvedLabel));
        } else reply({ ok: false, detail: 'unknown request' });
      } catch (e) {
        reply({ ok: false, detail: `content script error: ${(e as Error).message}` });
      }
    })();
    return true;
  });
}
