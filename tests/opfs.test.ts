// SPDX-License-Identifier: Apache-2.0
// OPFS model cache: reuse only on a matching ETag, drop the copy on a 404, keep it when the server is unreachable.
// navigator.storage is replaced by a small in-memory directory tree with the methods opfsFetch uses.
import test from 'node:test';
import assert from 'node:assert/strict';

class FakeFile {
  name: string; data: Uint8Array<ArrayBuffer> | null = null;
  constructor(name: string) { this.name = name; }
  async getFile(): Promise<File> { return new File([this.data ?? new Uint8Array(0)], this.name); }
  async createWritable() {
    const parts: Uint8Array[] = [];
    return {
      write: async (v: Uint8Array | string) => { parts.push(typeof v === 'string' ? new TextEncoder().encode(v) : v); },
      close: async () => {
        const joined = Buffer.concat(parts);
        const out = new Uint8Array(new ArrayBuffer(joined.byteLength));
        out.set(joined);
        this.data = out;
      },
    };
  }
}
class FakeDir {
  dirs = new Map<string, FakeDir>(); files = new Map<string, FakeFile>();
  async getDirectoryHandle(n: string, o?: { create?: boolean }) {
    if (!this.dirs.has(n)) { if (!o?.create) throw new Error('NotFound'); this.dirs.set(n, new FakeDir()); }
    return this.dirs.get(n)!;
  }
  async getFileHandle(n: string, o?: { create?: boolean }) {
    if (!this.files.has(n)) { if (!o?.create) throw new Error('NotFound'); this.files.set(n, new FakeFile(n)); }
    return this.files.get(n)!;
  }
  async removeEntry(n: string) { if (!this.files.delete(n) && !this.dirs.delete(n)) throw new Error('NotFound'); }
}
const root = new FakeDir();
Object.defineProperty(globalThis, 'navigator', { value: { storage: { getDirectory: async () => root } }, configurable: true });
const { opfsFetch } = await import('../extension/src/offscreen/opfsFetch.ts');

const BASE = 'http://127.0.0.1:17891/model/';
type Server = { status: number; body: string; etag: string } | 'down';
function makeNet(state: { s: Server; gets: number }): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const s = state.s;
    if (s === 'down') throw new TypeError('Failed to fetch');
    if (init?.method !== 'HEAD') state.gets++;
    return new Response(init?.method === 'HEAD' || s.status !== 200 ? null : s.body, { status: s.status, headers: { ETag: s.etag } });
  }) as typeof fetch;
}
const read = async (f: typeof fetch) => { const r = await f(BASE + 'vocab_keep.json'); return r.ok ? r.text() : `HTTP ${r.status}`; };

test('OPFS cache: same ETag reuses, new ETag downloads, 404 drops the copy, unreachable server keeps it', async () => {
  const st = { s: { status: 200, body: 'model A', etag: '"a"' } as Server, gets: 0 };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model A');
  assert.equal(st.gets, 1);

  // Same file on the server: served from OPFS, no GET.
  const again = opfsFetch([BASE], makeNet(st), () => {});
  assert.equal(await read(again.fetch), 'model A');
  assert.equal(st.gets, 1);
  assert.deepEqual(again.stats.reused, ['model__vocab_keep.json']);

  // Server is down: the cached copy is used as is.
  st.s = 'down';
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model A');

  // Another checkpoint at the same URL: different ETag, downloaded again.
  st.s = { status: 200, body: 'model B', etag: '"b"' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model B');
  assert.equal(st.gets, 2);

  // A checkpoint without this optional file: the 404 reaches the engine and the old copy is gone.
  st.s = { status: 404, body: '', etag: '' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'HTTP 404');
  st.s = 'down';
  await assert.rejects(read(opfsFetch([BASE], makeNet(st), () => {}).fetch));
});
