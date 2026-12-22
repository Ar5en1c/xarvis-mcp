// SPDX-License-Identifier: Apache-2.0
// Google Chrome itself (its on-device speech is not in Chrome for Testing) with a throwaway profile, never the user's own.
// Branded Chrome takes no --load-extension, so the extension is loaded over the debugging pipe. Speech is synthetic: a
// spoken file is played into the track the panel gets instead of a microphone.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { ROOT, PORTS } from '../../scripts/lib/paths.mjs';
import { startModelServer } from '../../bridge/model-server.mjs';
import { fixtureServer, gpuLock, sleep } from './browser.mjs';
const CHROME = process.env.XARVIS_LIVE_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Text to a 16 kHz wav with a macOS voice. seconds is the length of the speech itself. */
export function speech(text, voice = 'Samantha', rate = 180) {
  const f = path.join(os.tmpdir(), `xv-${crypto.randomUUID()}`);
  execFileSync('say', ['-v', voice, '-r', String(rate), '-o', `${f}.aiff`, text]); execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', `${f}.aiff`, `${f}.wav`]);
  const b = fs.readFileSync(`${f}.wav`); fs.rmSync(`${f}.aiff`); fs.rmSync(`${f}.wav`);
  return b.toString('base64');
}

export async function openLiveChrome() {
  await gpuLock('xarvis-live');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-voice-')), port = 9700 + Math.floor(Math.random() * 200);
  const model = await startModelServer({ port: PORTS.model }), fixtures = await fixtureServer();
  const c = spawn(CHROME, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', '--autoplay-policy=no-user-gesture-required', '--window-size=1120,860', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  process.on('exit', () => { c.kill('SIGKILL'); try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still closing */ } });
  let buf = '', id = 0; const wait = new Map();
  c.stdio[4].on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); wait.get(m.id)?.(m); } });
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; wait.set(n, r); c.stdio[3].write(JSON.stringify({ id: n, method, params }) + '\0'); });
  const loaded = await send('Extensions.loadUnpacked', { path: path.join(ROOT, 'dist/extension') });
  if (!loaded.result) throw Error(`extension not loaded: ${JSON.stringify(loaded.error)}`);
  let b; for (let i = 0; i < 30 && !b; i++) { b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null); if (!b) await sleep(200); }
  const ctx = b.contexts()[0], page = ctx.pages()[0];
  await send('Target.createTarget', { url: `chrome-extension://${loaded.result.id}/sidepanel.html`, newWindow: true, width: 440, height: 860 });
  let panel; for (let i = 0; i < 50 && !panel; i++) { panel = ctx.pages().find((p) => p.url().includes('sidepanel.html')); if (!panel) await sleep(100); }
  await panel.waitForSelector('#mic');
  // The stand-in microphone, and a second panel port that writes down every event with the panel's clock.
  await panel.evaluate(() => {
    const ac = new AudioContext(), out = ac.createMediaStreamDestination();
    const hum = ac.createGain(); hum.gain.value = 0; hum.connect(out); const osc = ac.createOscillator(); osc.connect(hum); osc.start();
    navigator.mediaDevices.getUserMedia = async () => out.stream.clone();
    window.__ev = [];
    window.__say = async (b64) => {
      const buf = await ac.decodeAudioData(Uint8Array.from(atob(b64), (x) => x.charCodeAt(0)).buffer), s = ac.createBufferSource(); s.buffer = buf; s.connect(out);
      const d = buf.getChannelData(0); let a = 0, z = d.length - 1; while (a < z && Math.abs(d[a]) < 0.01) a++; while (z > a && Math.abs(d[z]) < 0.01) z--;
      s.start(); const t = performance.now(); return { start: t + (a / buf.sampleRate) * 1000, end: t + (z / buf.sampleRate) * 1000 };
    };
    speechSynthesis.speak = (u) => { window.__ev.push({ t: performance.now(), type: 'spoken', text: u.text }); setTimeout(() => u.onend?.(), 50); };
    const p = chrome.runtime.connect({ name: 'xarvis-panel' }); p.onMessage.addListener((e) => { if (e.type !== 'model' || e.status.state !== 'loading') window.__ev.push({ t: performance.now(), ...e }); });
  });
  const close = async () => { await b.close().catch(() => {}); c.kill(); model.server.close(); fixtures.close(); await sleep(500); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); };
  return { ctx, page, panel, close, FX: `http://127.0.0.1:${PORTS.fixtures}` };
}
