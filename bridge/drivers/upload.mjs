// SPDX-License-Identifier: Apache-2.0
// Which local files xarvis-mcp may put in a page's file input. A page can talk an agent into sending it a private file,
// so there are two locks: the file has to sit inside an allowed folder (symlinks resolved), and a person approves every
// upload (the verifier forces that). Allowed: the --upload-dir folders, or with none given the folder the server was
// started in, unless that is the home folder or above it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const inside = (dir, p) => { const r = path.relative(dir, p); return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); };

export function uploadRoots(dirs = [], { cwd = process.cwd(), home = os.homedir() } = {}) {
  const real = (d) => { try { return fs.realpathSync(path.resolve(cwd, d)); } catch { return null; } };
  if (dirs.length) return dirs.map((d) => { const r = real(d); if (!r || !fs.statSync(r).isDirectory()) throw Error(`--upload-dir ${d} is not a folder`); return r; });
  const here = real(cwd), h = real(home);
  return !here || (h && inside(here, h)) ? [] : [here];
}

/** { path, name, size, mtimeMs, ino } of the file to upload, or { error } with nothing about files outside the roots. */
export function checkUpload(value, roots, { cwd = process.cwd(), home = os.homedir() } = {}) {
  if (!roots.length) return { error: 'file upload is off: start xarvis-mcp with --upload-dir <folder>, and only files in that folder can be uploaded' };
  let p = String(value ?? '').trim();
  if (!p) return { error: 'give the path of the file to upload as value' };
  if (/^file:/i.test(p)) { try { p = fileURLToPath(p); } catch { return { error: `not a file path: ${p.slice(0, 120)}` }; } }
  if (p === '~' || p.startsWith('~/')) p = path.join(home, p.slice(1));
  p = path.resolve(cwd, p);
  const outside = { error: `only files inside ${roots.join(' or ')} can be uploaded; --upload-dir <folder> changes that` };
  let real;
  try { real = fs.realpathSync(p); } catch {
    // Say a file is missing only where the agent may look.
    let dir = path.dirname(p);
    try { dir = fs.realpathSync(dir); } catch { return outside; }
    return roots.some((r) => inside(r, dir)) ? { error: `no such file: ${path.basename(p)}` } : outside;
  }
  if (!roots.some((r) => inside(r, real))) return outside;
  const st = fs.statSync(real);
  if (!st.isFile()) return { error: `not a file: ${path.basename(p)}` };
  return { path: real, name: path.basename(real), size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
}
export const sameFile = (a, b) => !!a && !!b && !a.error && !b.error && a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
export const sizeText = (n) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
