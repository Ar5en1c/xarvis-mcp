#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Serves the local model files to the extension on 127.0.0.1 only, straight from where they already live
// (no copy, no download). GET and HEAD with HTTP Range, a fixed allow list of file names, nothing else.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MODEL_DIR, MTP_FILE, PICK_FILE, PORTS } from '../scripts/lib/paths.mjs';

const MODEL_FILES = new Set(['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json', 'chat_template.jinja', 'vocab_keep.json', 'model.safetensors']);

export function resolveFile(urlPath, modelDir = MODEL_DIR, mtpFile = MTP_FILE, pickFile = PICK_FILE) {
  const parts = urlPath.split('?')[0].split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  const [dir, name] = parts;
  if (dir === 'model' && MODEL_FILES.has(name)) return path.join(modelDir, name);
  if (dir === 'mtp' && name === path.basename(mtpFile)) return mtpFile;
  if (dir === 'pick' && name === path.basename(pickFile)) return pickFile;
  return null;
}

export function startModelServer({ port = PORTS.model, modelDir = MODEL_DIR, mtpFile = MTP_FILE, log = () => {} } = {}) {
  const stats = { requests: 0, bytes: 0 };
  const server = http.createServer((req, res) => {
    stats.requests++;
    // Only loopback names: a page that rebinds its own DNS name to 127.0.0.1 sends its own Host and is refused.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    const file = resolveFile(req.url ?? '', modelDir, mtpFile);
    if (!file || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    const st = fs.statSync(file);
    const size = st.size;
    // Identity of this exact file: size, mtime and resolved path, so switching checkpoints (or repointing a symlink)
    // to another file with the same size and preserved mtime still invalidates the cache.
    const realFile = fs.realpathSync(file);
    const etag = `"${size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${crypto.createHash('sha256').update(realFile).digest('hex').slice(0, 12)}"`;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    let start = 0, end = size - 1, status = 200;
    if (m) {
      start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
      status = 206;
    }
    const headers = { ETag: etag, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream' };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    const rs = fs.createReadStream(file, { start, end });
    rs.on('data', (c) => { stats.bytes += c.length; });
    rs.pipe(res);
    log(`${status} ${req.url} ${end - start + 1}`);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, stats, port }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const { port } = await startModelServer({ log: (l) => process.stderr.write(l + '\n') });
  process.stderr.write(`xarvis model server on http://127.0.0.1:${port} (model: ${MODEL_DIR})\n`);
}
