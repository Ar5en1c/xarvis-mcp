#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Fetch the official MiniWoB++ task pages (MIT, Farama Foundation) at a pinned commit into eval/miniwob/vendor/.
// Only miniwob/html (task pages, core.js, shared assets), the task registry and the license are kept. The git tree
// hash of miniwob/html is checked against the pin, then every file is listed with its SHA-256 in MANIFEST.json;
// eval/miniwob/run-miniwob.mjs re-hashes every file against that manifest before it runs, so a run on edited task
// files cannot pass for an official one. The folder is git-ignored; nothing from it is committed here.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './lib/paths.mjs';

export const MINIWOB_REPO = 'https://github.com/Farama-Foundation/miniwob-plusplus.git';
export const MINIWOB_COMMIT = '63ef788082fc5f51bd8f134ff8135831f6621457';
export const MINIWOB_HTML_TREE = '66582d14edd0bebfcd00c51fa14fcf6b261ffcbc';
export const VENDOR = process.env.XARVIS_MINIWOB_DIR ?? path.join(ROOT, 'eval/miniwob/vendor');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

export function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? listFiles(p, base) : [path.relative(base, p).split(path.sep).join('/')];
  }).sort();
}
/** Every registered environment id (miniwob/<id>-v1) in registration.py, in order. */
export const registryIds = (src) => [...src.matchAll(/id="miniwob\/([^"]+)-v1"/g)].map((m) => m[1]);
export const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miniwob-'));
  try {
    git(tmp, 'init', '-q');
    git(tmp, 'fetch', '-q', '--depth', '1', '--filter=blob:none', MINIWOB_REPO, MINIWOB_COMMIT);
    git(tmp, 'sparse-checkout', 'set', '--no-cone', '/miniwob/html/', '/miniwob/registration.py', '/LICENSE');
    git(tmp, 'checkout', '-q', 'FETCH_HEAD');
    const head = git(tmp, 'rev-parse', 'HEAD');
    const tree = git(tmp, 'rev-parse', 'HEAD:miniwob/html');
    if (head !== MINIWOB_COMMIT) throw Error(`fetched ${head}, expected ${MINIWOB_COMMIT}`);
    if (tree !== MINIWOB_HTML_TREE) throw Error(`miniwob/html tree ${tree}, expected ${MINIWOB_HTML_TREE}`);
    if (git(tmp, 'status', '--porcelain')) throw Error('checkout is not clean');
    fs.rmSync(VENDOR, { recursive: true, force: true });
    fs.mkdirSync(VENDOR, { recursive: true });
    fs.cpSync(path.join(tmp, 'miniwob/html'), path.join(VENDOR, 'html'), { recursive: true });
    fs.copyFileSync(path.join(tmp, 'miniwob/registration.py'), path.join(VENDOR, 'registration.py'));
    fs.copyFileSync(path.join(tmp, 'LICENSE'), path.join(VENDOR, 'LICENSE'));
    const files = Object.fromEntries(listFiles(VENDOR).map((f) => [f, sha256File(path.join(VENDOR, f))]));
    const manifest = { repo: MINIWOB_REPO, commit: MINIWOB_COMMIT, htmlTree: MINIWOB_HTML_TREE, fetchedAt: new Date().toISOString(), files };
    fs.writeFileSync(path.join(VENDOR, 'MANIFEST.json'), JSON.stringify(manifest, null, 1) + '\n');
    console.log(`MiniWoB++ ${MINIWOB_COMMIT.slice(0, 7)} (html tree ${tree.slice(0, 7)}): ${Object.keys(files).length} files in ${path.relative(ROOT, VENDOR)}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
