// SPDX-License-Identifier: Apache-2.0
// The microphone, heard by Chrome's own on-device recognizer. Audio never leaves the machine: recognition only ever starts
// with processLocally, and when the on-device pack is missing and can't be installed this fails instead of using a server.
import { isStop } from './intent.ts';

import { SITE_NAMES } from './intent.ts';

type Recognition = EventTarget & { lang: string; continuous: boolean; interimResults: boolean; processLocally: boolean; phrases?: unknown; start(track?: MediaStreamTrack): void; abort(): void };
type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable';
interface RecognitionClass { new (): Recognition; available?(o: object): Promise<Availability>; install?(o: object): Promise<boolean> }
interface ResultEvent extends Event { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }

export interface ListenDeps { onText(text: string, final: boolean): void; onState(s: 'starting' | 'installing' | 'on' | 'off', detail?: string): void }
export class MicBlocked extends Error {}

/** How strongly the page's own names are expected. 1 to 3 heard them right in tests; 8 made the recognizer invent them. */
const BOOST = 1.5;
let speaking = 0;

export interface Listener { off(): void; /** Names on the page now. */ expect(words: string[]): void }

export async function listen(d: ListenDeps): Promise<Listener> {
  const R = (globalThis as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass });
  const Rec = R.SpeechRecognition ?? R.webkitSpeechRecognition;
  if (!Rec?.available || !Rec.install) throw Error('This Chrome has no on-device speech. Voice needs Google Chrome 139 or newer.');
  d.onState('starting');
  // The English the person speaks, where Chrome has an on-device pack for it: American English hears an Indian accent badly.
  const set = (await chrome.storage.local.get('voiceLang')).voiceLang as string | undefined;
  let lang = 'en-US';
  for (const l of [set, ...navigator.languages].filter((x): x is string => !!x && /^en-/i.test(x))) if (await Rec.available({ langs: [l], processLocally: true }).catch(() => 'unavailable') !== 'unavailable') { lang = l; break; }
  const o = { langs: [lang], processLocally: true };
  if (await Rec.available(o) !== 'available') {
    d.onState('installing', lang);
    if (!await Rec.install(o)) throw Error('Chrome could not install its on-device English speech pack, so voice stays off. Nothing was sent anywhere.');
  }
  let stream: MediaStream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); } catch (e) {
    if (/NotAllowed|Permission/i.test(`${(e as Error).name} ${(e as Error).message}`)) throw new MicBlocked('Chrome has not allowed the microphone for Xarvis yet.');
    throw e;
  }
  const track = stream.getAudioTracks()[0];
  let on = true, rec: Recognition | null = null, quick = 0;
  const off = (why?: string): void => { if (!on) return; on = false; rec?.abort(); for (const t of stream.getTracks()) t.stop(); d.onState('off', why); };
  let names: string[] = SITE_NAMES;
  const Phrase = (globalThis as unknown as { SpeechRecognitionPhrase?: new (p: string, boost: number) => unknown }).SpeechRecognitionPhrase;
  const hint = (r: Recognition): void => { if (!Phrase || !names.length) return; try { r.phrases = names.map((w) => new Phrase(w, BOOST)); } catch { /* an older Chrome, or a pack without hints */ } };
  const begin = (): void => {
    const began = performance.now();
    rec = new Rec();
    rec.lang = lang; rec.continuous = true; rec.interimResults = true; rec.processLocally = true; hint(rec);
    rec.addEventListener('result', (ev) => {
      const e = ev as ResultEvent;
      let tail = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i][0].transcript;
        if (e.results[i].isFinal) { if (!speaking || isStop(text)) d.onText(text, true); } else tail += text;
      }
      // While Xarvis itself is talking the only word that counts is stop.
      if (tail.trim() && (!speaking || isStop(tail))) d.onText(tail, false);
    });
    rec.addEventListener('error', (ev) => {
      const code = (ev as Event & { error?: string }).error ?? '';
      if (code === 'phrases-not-supported') { names = []; return; }
      if (code === 'not-allowed' || code === 'language-not-supported' || code === 'service-not-allowed') off(`speech stopped: ${code}`);
    });
    // The recognizer ends by itself after a long silence; listening goes on until the person turns it off.
    rec.addEventListener('end', () => {
      if (!on) return;
      quick = performance.now() - began < 1000 ? quick + 1 : 0;
      if (quick >= 5) { off('speech keeps ending; turn the mic on again'); return; }
      setTimeout(() => { if (on) begin(); }, 60);
    });
    rec.start(track);
  };
  begin();
  track.addEventListener('ended', () => off('the microphone was disconnected'));
  d.onState('on');
  return { off: () => off(), expect: (w) => { names = [...SITE_NAMES, ...w]; if (rec) hint(rec); } };
}

/** Say a short line with a voice that is on this machine; silent when there is none. */
export function say(text: string): void {
  const v = speechSynthesis.getVoices().filter((x) => x.localService && x.lang.startsWith('en'));
  if (!v.length || !text) return;
  const u = new SpeechSynthesisUtterance(text.slice(0, 200));
  u.voice = v.find((x) => x.default) ?? v[0]; u.rate = 1.1;
  speaking++;
  const done = (): void => { setTimeout(() => { speaking = Math.max(0, speaking - 1); }, 250); };
  u.onend = done; u.onerror = done;
  speechSynthesis.speak(u);
}
export const hush = (): void => speechSynthesis.cancel();
