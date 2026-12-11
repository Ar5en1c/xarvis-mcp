// SPDX-License-Identifier: Apache-2.0
// Load the engine's own BPE tokenizer (vendored youxai-webgpu) in Node, over the local model folder.
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { ROOT, MODEL_DIR } from './paths.mjs';

export async function loadTokenizer(modelDir = MODEL_DIR) {
  const out = path.join(ROOT, 'eval/out/tokenizer.bundle.mjs');
  await build({ entryPoints: [path.join(ROOT, 'extension/vendor/youxai-webgpu/src/decoder/tokenizer.ts')], bundle: true, format: 'esm', platform: 'neutral', outfile: out, logLevel: 'silent' });
  const { BpeTokenizer } = await import(out + '?t=' + Date.now());
  const localFetch = async (u) => {
    const f = path.join(modelDir, String(u).split('/').pop());
    if (!fs.existsSync(f)) return new Response(null, { status: 404 });
    return new Response(fs.readFileSync(f));
  };
  return BpeTokenizer.load('local', localFetch);
}
