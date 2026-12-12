// SPDX-License-Identifier: Apache-2.0
// OPFS model cache: reuse only on a matching ETag, drop the copy on a 404, keep it when the server is unreachable.
// navigator.storage is replaced by a small in-memory directory tree with the methods opfsFetch uses.
import test from 'node:test';
import assert from 'node:assert/strict';

class FakeFile {
  name: string; data: Uint8Array<ArrayBuffer> | null = null; aborted = 0;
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
      abort: async () => { this.aborted++; },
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
const { opfsFetch, clearOpfs } = await import('../extension/src/offscreen/opfsFetch.ts');

const BASE = 'http://127.0.0.1:17891/model/';
type Server = { status: number; body: string; etag: string; getStatus?: number; failStream?: boolean } | 'down';
function makeNet(state: { s: Server; gets: number }): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const s = state.s;
    if (s === 'down') throw new TypeError('Failed to fetch');
    if (init?.method !== 'HEAD') state.gets++;
    const status = init?.method === 'HEAD' ? s.status : (s.getStatus ?? s.status);
    if (init?.method !== 'HEAD' && s.failStream) {
      const stream = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('half')); c.error(new Error('stream broke')); },
      });
      return new Response(stream, { status: 200, headers: { ETag: s.etag } });
    }
    return new Response(init?.method === 'HEAD' || status !== 200 ? null : s.body, { status, headers: s.etag ? { ETag: s.etag } : {} });
  }) as typeof fetch;
}
const read = async (f: typeof fetch, name = 'vocab_keep.json', init?: RequestInit) => { const r = await f(BASE + name, init); return r.ok ? r.text() : `HTTP ${r.status}`; };

test('OPFS cache: ETag reuse, Range reads, 404/500/empty-ETag invalidation, offline fallback, concurrency and abort', async () => {
  await clearOpfs();
  const st = { s: { status: 200, body: 'model A!', etag: '"a"' } as Server, gets: 0 };
  // Concurrent callers on an uncached file share one GET.
  const first = opfsFetch([BASE], makeNet(st), () => {});
  const [a1, a2] = await Promise.all([read(first.fetch), read(first.fetch, 'vocab_keep.json', { headers: { Range: 'bytes=0-4' } })]);
  assert.equal(a1, 'model A!');
  assert.equal(a2, 'model');
  assert.equal(st.gets, 1);

  // Same file on the server: served from OPFS (including Range reads), no GET.
  const again = opfsFetch([BASE], makeNet(st), () => {});
  const rangeRes = await again.fetch(BASE + 'vocab_keep.json', { headers: { Range: 'bytes=6-7' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 6-7/8');
  assert.equal(await rangeRes.text(), 'A!');
  assert.equal(st.gets, 1);
  assert.deepEqual(again.stats.reused, ['model__vocab_keep.json']);

  // Server is down: the cached copy is used as is.
  st.s = 'down';
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model A!');

  // Another checkpoint at the same URL: different ETag, downloaded again.
  st.s = { status: 200, body: 'model B', etag: '"b"' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model B');
  assert.equal(st.gets, 2);

  // A checkpoint without this optional file: the 404 reaches the engine and the old copy is gone.
  st.s = { status: 404, body: '', etag: '' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'HTTP 404');
  st.s = 'down';
  await assert.rejects(read(opfsFetch([BASE], makeNet(st), () => {}).fetch));

  // HTTP 500 on HEAD also drops the cached copy instead of serving stale bytes.
  st.s = { status: 200, body: 'model C', etag: '"c"' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model C');
  st.s = { status: 500, body: '', etag: '' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'HTTP 500');
  st.s = 'down';
  await assert.rejects(read(opfsFetch([BASE], makeNet(st), () => {}).fetch));

  // Missing/empty ETag never reuses stale cache when the server file changes.
  st.s = { status: 200, body: 'no-etag-1', etag: '' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'no-etag-1');
  st.s = { status: 200, body: 'no-etag-2', etag: '' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'no-etag-2');

  // GET returning 404 after a HEAD ETag mismatch evicts the stale copy.
  st.s = { status: 200, body: 'model D', etag: '"d"' };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'model D');
  st.s = { status: 200, body: '', etag: '"e"', getStatus: 404 };
  assert.equal(await read(opfsFetch([BASE], makeNet(st), () => {}).fetch), 'HTTP 404');
  st.s = 'down';
  await assert.rejects(read(opfsFetch([BASE], makeNet(st), () => {}).fetch));

  // Mid-stream read error aborts the writable stream and leaves no .done marker.
  st.s = { status: 200, body: '', etag: '"broken"', failStream: true };
  const broken = opfsFetch([BASE], makeNet(st), () => {});
  await assert.rejects(read(broken.fetch, 'config.json'));
  const modelDir = [...root.dirs.get('xarvis-models')!.dirs.values()][0];
  assert.equal(modelDir.files.get('model__config.json')?.aborted, 1);
  assert.equal(modelDir.files.has('model__config.json.done'), false);
});
