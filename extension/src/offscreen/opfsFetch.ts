// SPDX-License-Identifier: Apache-2.0
// A fetch for the engine's `fetch` option that keeps model files in the Origin Private File System.
// First use streams each file from the local model server into OPFS; every later read (including the
// engine's HTTP Range reads) is served from that file. Nothing here talks to anything but the given base URLs.

/** fromNet: bytes downloaded into OPFS during this load. reused: files that were already complete in OPFS when first asked for. */
export interface OpfsStats { fromNet: number; downloaded: string[]; reused: string[] }

const DIR = 'xarvis-models';

async function dirFor(base: string): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(DIR, { create: true });
  const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base)))).slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  return top.getDirectoryHandle(h, { create: true });
}

const nameOf = (url: string): string => new URL(url).pathname.split('/').filter(Boolean).join('__').replace(/[^A-Za-z0-9._-]/g, '_');

/** A complete cached copy and the ETag it was downloaded with (the .done marker holds "<size> <etag>"). */
async function existing(dir: FileSystemDirectoryHandle, name: string): Promise<{ file: File; etag: string } | null> {
  try {
    const [size, ...tag] = (await (await (await dir.getFileHandle(name + '.done')).getFile()).text()).split(' ');
    const f = await (await dir.getFileHandle(name)).getFile();
    return Number(size) === f.size ? { file: f, etag: tag.join(' ') } : null;
  } catch { return null; }
}

function serve(f: File, init?: RequestInit): Response {
  const range = new Headers(init?.headers).get('Range');
  const m = range?.match(/^bytes=(\d+)-(\d*)$/);
  if (!m) return new Response(f.stream(), { status: 200, headers: { 'Content-Length': String(f.size) } });
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), f.size - 1) : f.size - 1;
  const part = f.slice(start, end + 1);
  return new Response(part.stream(), { status: 206, headers: { 'Content-Length': String(part.size), 'Content-Range': `bytes ${start}-${end}/${f.size}` } });
}

export function opfsFetch(bases: string[], net: typeof fetch, onBytes: (n: number, fromOpfs: boolean) => void): { fetch: typeof fetch; stats: OpfsStats } {
  const stats: OpfsStats = { fromNet: 0, downloaded: [], reused: [] };
  const seen = new Set<string>();
  const inflight = new Map<string, Promise<File | null>>();

  async function ensure(url: string): Promise<File | null> {
    const base = bases.find((b) => url.startsWith(b))!;
    const dir = await dirFor(base);
    const name = nameOf(url);
    const have = await existing(dir, name);
    // Reuse only the same file: the server's ETag (size, mtime and path) must match the one it was cached with. Only
    // when the server cannot be reached at all is the cached copy used as is. Any HTTP answer that is not a success
    // (a 404 because the new model folder has no such file, for one) drops the cached copy, so an optional file of
    // the previous model is never served for the next one.
    let head: Response | null | 'down' = null;
    if (have) head = await net(url, { method: 'HEAD' }).catch(() => 'down' as const);
    if (have && head !== 'down' && head && !head.ok) {
      await dir.removeEntry(name + '.done').catch(() => {}); await dir.removeEntry(name).catch(() => {});
      seen.add(name);
      return null;
    }
    const etag = head === 'down' ? null : head?.headers.get('ETag') ?? '';
    if (have && (etag === null || (etag !== '' && etag === have.etag))) { if (!seen.has(name)) { seen.add(name); stats.reused.push(name); } return have.file; }
    seen.add(name);
    const res = await net(url);
    if (!res.ok || !res.body) {
      if (have) { await dir.removeEntry(name + '.done').catch(() => {}); await dir.removeEntry(name).catch(() => {}); }
      return null;
    }
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await w.write(value);
        stats.fromNet += value.byteLength;
        onBytes(value.byteLength, false);
      }
      await w.close();
    } catch (err) {
      await w.abort().catch(() => {});
      throw err;
    }
    const f = await fh.getFile();
    const marker = await (await dir.getFileHandle(name + '.done', { create: true })).createWritable();
    await marker.write(`${f.size} ${res.headers.get('ETag') ?? ''}`); await marker.close();
    stats.downloaded.push(name);
    return f;
  }

  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!bases.some((b) => url.startsWith(b))) return net(input, init);
    let p = inflight.get(url);
    if (!p) { p = ensure(url).finally(() => inflight.delete(url)); inflight.set(url, p); }
    let file: File | null;
    try { file = await p; } catch { return net(input, init); }
    if (!file) return net(input, init);
    return serve(file, init);
  };
  return { fetch: f, stats };
}

/** Remove every cached model file. */
export async function clearOpfs(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(DIR, { recursive: true }); } catch { /* nothing cached */ }
}
