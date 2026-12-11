// SPDX-License-Identifier: Apache-2.0
// Measures real Qwen3.5 token counts (the engine's tokenizer over the local youxai-apply-2b folder) for the
// snapshot budget. Skips when the weights folder is not on this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONTRACT } from '../extension/src/contract/contract.ts';
import { formatSnapshot, estimateTokens, type SnapItem } from '../extension/src/contract/snapshot.ts';
import { buildMessages } from '../extension/src/contract/prompt.ts';
// @ts-ignore plain .mjs helper
import { MODEL_DIR } from '../scripts/lib/paths.mjs';
// @ts-ignore plain .mjs helper
import { loadTokenizer } from '../scripts/lib/tokenizer-node.mjs';

const have = fs.existsSync(`${MODEL_DIR}/tokenizer.json`);

test('a snapshot filled to the budget stays under 800 real tokens, and the estimate bounds every line', { skip: !have && 'model folder not present' }, async () => {
  const tok = await loadTokenizer();
  const ex = CONTRACT.snapshot.example;
  const exTokens = tok.encode(ex).length;
  // Dense worst case: digits, quotes, mixed kinds, filled to the char budget.
  const items: SnapItem[] = [{ t: 'ctx', prefix: '#', text: 'Order #48213 (2026-12-11) review: 3 items, $1,249.99 total', inViewport: true }];
  for (let i = 0; i < 120; i++) {
    const k = i % 4;
    items.push({ t: 'el', el: k === 0 ? { kind: 'input', type: 'tel', label: `Phone ${i} (+1-555-01${i})`, val: `+1 (555) 01${i}-2${i}`, req: true, inViewport: true, ref: i }
      : k === 1 ? { kind: 'select', label: `Qty item SKU-${9000 + i}`, val: '1', opts: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], inViewport: true, ref: i }
      : k === 2 ? { kind: 'checkbox', label: `Gift wrap "deluxe" #${i}`, state: 'unchecked', group: 'Extras', inViewport: true, ref: i }
      : { kind: 'button', label: `Drop SKU-${9000 + i} ($${i}9.99)`, risk: 'destructive', inViewport: true, ref: i } });
  }
  const snap = formatSnapshot({ url: 'http://127.0.0.1:17892/checkout.html?cart=48213&step=3', title: 'Checkout: review order', scrollY: 640, scrollHeight: 5200 }, items);
  const n = tok.encode(snap.text).length;
  const prompt = tok.encode(tok.chatPrompt(buildMessages('Take the gift wrap off every item and keep quantities', 3, 12, [], snap.text))).length;
  console.log(JSON.stringify({ estimate: snap.tokens, exampleChars: ex.length, exampleTokens: exTokens, denseChars: snap.chars, denseTokens: n, charsPerToken: +(snap.chars / n).toFixed(2), fullPromptTokens: prompt }));
  assert.ok(snap.chars <= CONTRACT.snapshot.max_chars);
  assert.ok(snap.tokens <= CONTRACT.snapshot.max_tokens, `estimate ${snap.tokens}`);
  assert.ok(n <= snap.tokens, `real ${n} > estimate ${snap.tokens}`);
  for (const line of [...snap.text.split('\n'), ex, 'Gr\u00fc\u00dfe aus M\u00fcnchen \u2192 \u6771\u4eac \ud83d\ude80', 'https://example.com/a?b=1&c=%20']) {
    const r = tok.encode(line).length, e = estimateTokens(line);
    assert.ok(r <= e, `line ${JSON.stringify(line)}: real ${r} > estimate ${e}`);
  }
  assert.ok(n <= CONTRACT.snapshot.max_tokens, `dense snapshot is ${n} tokens`);
  assert.ok(prompt < 1400, `full prompt ${prompt} tokens`);
});
