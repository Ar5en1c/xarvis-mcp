// SPDX-License-Identifier: Apache-2.0
// Which files an upload may take: only inside the allowed folders, symlinks resolved, and only the file the human saw.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyAction } from '../extension/src/contract/verify.ts';
import { actWithGate, type GateDeps } from '../extension/src/agent/actgate.ts';
import type { SnapshotIndex } from '../extension/src/contract/contract.ts';
// @ts-ignore plain .mjs module
import { checkUpload, sameFile, uploadRoots } from '../bridge/drivers/upload.mjs';
// @ts-ignore plain .mjs module
import { approvalMessage } from '../bridge/drivers/cdp.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-up-')));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const home = path.join(base, 'home'), work = path.join(home, 'work'), other = path.join(base, 'home', 'work-secret');
for (const d of [work, other, path.join(work, 'sub')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(work, 'resume.pdf'), '%PDF-1.4 test');
fs.writeFileSync(path.join(other, 'id_rsa'), 'secret');
fs.symlinkSync(path.join(other, 'id_rsa'), path.join(work, 'innocent.pdf'));
fs.symlinkSync(other, path.join(work, 'linkdir'));
const at = { cwd: work, home };

test('upload folders: the start folder, off at home or above, --upload-dir replaces it', () => {
  assert.deepEqual(uploadRoots([], at), [work]);
  assert.deepEqual(uploadRoots([], { cwd: home, home }), []);
  assert.deepEqual(uploadRoots([], { cwd: '/', home }), []);
  assert.deepEqual(uploadRoots([other], at), [other]);
  assert.throws(() => uploadRoots(['nope'], at), /not a folder/);
  assert.throws(() => uploadRoots([path.join(work, 'resume.pdf')], at), /not a folder/);
  assert.match(checkUpload('resume.pdf', [], at).error, /--upload-dir/);
});

test('upload paths: relative, absolute, ~ and file URLs inside the folder work', () => {
  const want = path.join(work, 'resume.pdf');
  for (const p of ['resume.pdf', './sub/../resume.pdf', want, '~/work/resume.pdf', pathToFileURL(want).href, `  ${want} `]) {
    const f = checkUpload(p, [work], at);
    assert.equal(f.error, undefined, p);
    assert.equal(f.path, want);
    assert.equal(f.size, 13);
  }
});

test('upload paths: anything outside is refused with one message, whether or not it exists', () => {
  const msgs = new Set<string>();
  for (const p of ['../work-secret/id_rsa', path.join(other, 'id_rsa'), path.join(other, 'missing'), '/etc/hosts', '/no/such/file', 'innocent.pdf', 'linkdir/id_rsa', 'linkdir/missing', '~/.ssh/id_rsa', 'file:///etc/hosts']) {
    const f = checkUpload(p, [work], at);
    assert.ok(f.error, p);
    assert.equal(f.path, undefined);
    msgs.add(f.error);
  }
  assert.equal(msgs.size, 1, [...msgs].join('\n'));
  assert.match(checkUpload('missing.pdf', [work], at).error, /no such file: missing\.pdf/);
  assert.match(checkUpload('sub', [work], at).error, /not a file/);
  assert.match(checkUpload('', [work], at).error, /path of the file/);
});

test('a file swapped or changed after the prompt is not the same file', () => {
  const p = path.join(work, 'swap.txt');
  fs.writeFileSync(p, 'one');
  const a = checkUpload(p, [work], at);
  assert.ok(sameFile(a, checkUpload(p, [work], at)));
  fs.rmSync(p); fs.writeFileSync(p, 'two2');
  assert.equal(sameFile(a, checkUpload(p, [work], at)), false);
  fs.rmSync(p);
  assert.equal(sameFile(a, checkUpload(p, [work], at)), false);
});

const index: SnapshotIndex = { e1: { kind: 'input', label: 'Resume', file: true }, e2: { kind: 'input', label: 'Name' } };
const fill = (target: string, value: string, requires_approval = false) => ({ thought: 't', action: 'fill', target, value, requires_approval });
test('verifier: fill on a file input always needs approval and a path; other fills do not', () => {
  const r = verifyAction(JSON.stringify(fill('e1', 'resume.pdf')), index);
  assert.ok(r.ok && r.action!.requires_approval && r.approval_forced);
  assert.match(verifyAction(JSON.stringify(fill('e1', ' ')), index).errors.join(), /path of a file/);
  assert.equal(verifyAction(JSON.stringify(fill('e2', 'Ann')), index).action!.requires_approval, false);
});

test('gate: an upload is refused before the human is asked when this mode or folder cannot do it, else asked once', async () => {
  const run = async (extra: Partial<GateDeps>, yes = true) => {
    const log = { asked: 0, ran: 0 };
    const deps: GateDeps = { url: async () => 'http://x/', snapshot: async () => ({ index }), execute: async () => { log.ran++; return { ok: true, detail: 'done' }; }, requestApproval: async () => { log.asked++; return yes; }, ...extra };
    return { ...log, result: (await actWithGate(fill('e1', 'resume.pdf'), { index, gen: 'g' }, deps)).result, log };
  };
  let r = await run({});
  assert.deepEqual(r.log, { asked: 0, ran: 0 });
  assert.match(String(r.result.detail), /CDP mode/);
  r = await run({ fileRefusal: () => 'outside' });
  assert.deepEqual(r.log, { asked: 0, ran: 0 });
  r = await run({ fileRefusal: () => null });
  assert.deepEqual(r.log, { asked: 1, ran: 1 });
  r = await run({ fileRefusal: () => null }, false);
  assert.deepEqual(r.log, { asked: 1, ran: 0 });
  assert.equal(r.result.rejected, true);
});

test('the upload prompt names the file, its size, its full path, the page and the field', () => {
  const m = approvalMessage({ action: 'fill', value: 'x' }, { label: 'Resume', url: 'https://jobs.example/apply' }, { name: 'resume.pdf', size: 2048, path: '/w/resume.pdf' });
  for (const s of ['upload a file to https://jobs.example/apply', '"resume.pdf" (2.0 KB)', 'From: /w/resume.pdf', 'Into: "Resume"']) assert.ok(m.includes(s), m);
});
