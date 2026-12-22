// SPDX-License-Identifier: Apache-2.0
// Spoken words to reflexes. A transcript is cut into clauses, and a clause that is a plain command (scroll, back, open a
// site, click something named exactly like one safe element) runs from code with no model, even while the person is still
// talking. Everything else is left for the model. Pure functions: no page, no browser, no clock.
import type { SnapshotIndex } from '../contract/contract.ts';
import { isDestructiveText, normText } from '../contract/risk.ts';

export type Reflex =
  | { kind: 'scroll'; dir: 'down' | 'up' | 'top' | 'bottom' }
  | { kind: 'back' } | { kind: 'forward' } | { kind: 'reload' } | { kind: 'new_tab' } | { kind: 'next_tab' } | { kind: 'prev_tab' }
  | { kind: 'open'; url: string; name: string }
  | { kind: 'search'; query: string }
  | { kind: 'click'; target: string; label: string };

/** Sites people name out loud. Anything else that is not a spoken domain goes to the model or to a search. */
const SITES: Record<string, string> = {
  google: 'https://www.google.com/', youtube: 'https://www.youtube.com/', gmail: 'https://mail.google.com/', 'google maps': 'https://maps.google.com/', maps: 'https://maps.google.com/',
  'google docs': 'https://docs.google.com/', 'google calendar': 'https://calendar.google.com/', calendar: 'https://calendar.google.com/', github: 'https://github.com/', reddit: 'https://www.reddit.com/',
  'hacker news': 'https://news.ycombinator.com/', twitter: 'https://x.com/', linkedin: 'https://www.linkedin.com/', wikipedia: 'https://en.wikipedia.org/', amazon: 'https://www.amazon.com/',
  netflix: 'https://www.netflix.com/', spotify: 'https://open.spotify.com/', 'hugging face': 'https://huggingface.co/', chatgpt: 'https://chatgpt.com/', claude: 'https://claude.ai/', instagram: 'https://www.instagram.com/',
  facebook: 'https://www.facebook.com/', ebay: 'https://www.ebay.com/', 'stack overflow': 'https://stackoverflow.com/', bing: 'https://www.bing.com/', whatsapp: 'https://web.whatsapp.com/', notion: 'https://www.notion.so/',
};

/** Said out loud from any page, so the recognizer always expects them. */
export const SITE_NAMES = ['Hacker News', 'GitHub', 'YouTube', 'Gmail', 'Reddit', 'LinkedIn', 'Wikipedia', 'Hugging Face', 'Stack Overflow', 'ChatGPT'];

const VERB = '(?:please )?(?:scroll|go|open|click|press|tap|hit|search|look|find|type|enter|fill|select|choose|pick|check|uncheck|tick|set|add|remove|delete|send|submit|show|read|reload|refresh|close|switch|play|book|buy|pay|apply|sort|filter|extract|write|put|accept|sign|log|next|previous|navigate|visit|take|new|turn|mark|scroll)';
const JOIN = new RegExp(`(?:[.!?;]\\s+|,?\\s+(?:and then|then|after that|and after that|and|also)\\s+)(?=${VERB}\\b)`, 'gi');
/** Negation, a condition or a doubt: never act on part of the sentence, let the model read all of it. */
const HEDGED = /\b(?:don't|do not|dont|never|not|without|unless|if|except|before|instead|until|when|maybe|should i|how do|how to|what|which|why|who|where)\b/i;

/** People run commands together with no "and": "set the price to 500 apply the filters". A strong verb with its object starts a new one. */
const RUN_ON = /\s+(?=(?:apply|click|press|tap|open|scroll|set|add|remove|select|choose|turn on|turn off|submit|uncheck|sort|filter)\s+(?:the|my|on|to|all|down|up|by|a|this|that)\b|(?:no |oh |actually |sorry )?(?:make|change) (?:that|it)\b)/gi;
/** Clauses whose own words may contain a verb: a query, dictated text. */
const FREE_TEXT = /^(?:search|google|look up|type|write|say|enter|find)\b/i;
const POLITE = /^(?:(?:hey |ok |okay )?(?:xarvis|jarvis)[, ]+|okay[, ]+|ok[, ]+|so[, ]+|um+[, ]+|uh+[, ]+|now[, ]+|and[, ]+|then[, ]+|also[, ]+|please[, ]+|just[, ]+|can you[, ]+|could you[, ]+|would you[, ]+|i want you to[, ]+|i want to[, ]+|let's[, ]+|go ahead and[, ]+)+/i;
const TAIL = /[\s,.!?]+(?:please|for me|thanks|thank you|now|real quick)?[\s,.!?]*$/i;

export const tidy = (s: string): string => s.replace(/\s+/g, ' ').trim().replace(POLITE, '').replace(TAIL, '').trim();

/** The transcript as clauses, in spoken order. All but the last are finished: another command has started after them. */
export function clauses(transcript: string): string[] {
  return afterCorrection(transcript).replace(/\s+/g, ' ').trim().split(JOIN).flatMap((c) => (FREE_TEXT.test(tidy(c)) || HEDGED.test(c) ? [c] : c.split(RUN_ON))).map((c) => c.trim()).filter(Boolean);
}

/** Words that end what is happening, heard at the start of a clause or on their own at the end. */
export function isStop(text: string): boolean {
  const t = tidy(text).toLowerCase();
  if (/^(?:stop(?: (?:it|that|now|there|everything))?|wait(?: (?:stop|no|a second))?|hold on|cancel(?: (?:that|it))?|never ?mind|no(?:[, ]+no)*|no[, ]+(?:stop|wait)|abort|pause|quit|forget it)$/.test(t)) return true;
  return /(?:^|[\s,.])(?:stop stop|no no no|stop it|cancel that|never ?mind|wait stop|hold on)$/.test(t);
}

/** "open reddit no wait open hacker news" is only its second half. "400, actually make that 500" needs all of it, so it stays whole. */
export function afterCorrection(text: string): string {
  const m = [...text.matchAll(/\b(?:no wait|wait no|no no|actually|scratch that|i mean|sorry i meant|i meant|make that|never ?mind)\b[, ]*/gi)].pop();
  if (!m || m.index === undefined) return text;
  const rest = text.slice(m.index + m[0].length).trim();
  return new RegExp(`^${VERB}\\b`, 'i').test(rest) ? rest : text;
}

/** "hacker news dot com" and "example.com/docs" as a URL, else null. */
export function spokenUrl(name: string): string | null {
  const s = name.toLowerCase().replace(/\s+dot\s+/g, '.').replace(/^(\S+\.(?:com|org|net|io|ai|app|dev|co|edu|gov)) ([a-z0-9-]+)$/, '$1/$2').replace(/\s+slash\s+/g, '/').replace(/^(?:https?:\/\/)?(?:www\.)?/, '').trim();
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|app|dev|co|edu|gov|us|uk|in|me|tv|xyz|so|ly)(?:\/[\w\-./]*)?$/.test(s)) return `https://${s}`;
  return null;
}

const bare = (s: string): string => normText(s).replace(/[^\p{L}\p{N}$%+ ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const KIND_WORD = /\s+(?:button|link|tab|page|menu|option|icon|section)$/;

/**
 * The one safe element a spoken name points at, or null. Exact name first, then a name that starts with or contains the
 * words. Two candidates with different names mean the person has to be understood, not guessed at: null. A destructive
 * element is never a reflex, however clearly it was named.
 */
export function namedElement(spoken: string, index: SnapshotIndex): { id: string; label: string } | null {
  const full = bare(spoken).replace(/^(?:the|a|an|on|on the|that|this)\s+/, '');
  if (!full || isDestructiveText([spoken])) return null;
  for (const want of new Set([full, full.replace(KIND_WORD, '')])) {
    if (want.length < 2) continue;
    const items = Object.entries(index).filter(([, e]) => (e.kind === 'button' || e.kind === 'link') && !e.disabled).map(([id, e]) => ({ id, label: e.label, risk: e.risk, names: [bare(e.label), bare(e.shown ?? '')].filter(Boolean) }));
    const tests: ((n: string) => boolean)[] = [(n) => n === want];
    if (want.split(' ').length >= 2 || want.length >= 5) tests.push((n) => n.startsWith(want + ' '), (n) => (' ' + n + ' ').includes(' ' + want + ' '));
    for (const test of tests) {
      const hit = items.filter((x) => x.names.some(test));
      if (!hit.length) continue;
      if (new Set(hit.map((x) => bare(x.label))).size > 1 || hit.length > 1) return null;
      return hit[0].risk === 'destructive' ? null : { id: hit[0].id, label: hit[0].label };
    }
  }
  return null;
}

/**
 * A destructive control the person named in full ("submit the booking" for "Submit booking"). It is not a reflex: the
 * caller sends it through the approval card. A second control with that name, or any extra word, means null.
 */
export function gatedElement(clause: string, index: SnapshotIndex): { id: string; label: string } | null {
  const c = tidy(clause).toLowerCase();
  if (HEDGED.test(c)) return null;
  const w = (s: string): string => bare(s).split(' ').filter((x) => !/^(?:the|a|an|my|this|now|button)$/.test(x)).join(' ');
  const want = w(c.replace(/^(?:click|press|tap|hit)(?: on)? /, ''));
  if (!want) return null;
  const hit = Object.entries(index).filter(([, e]) => !e.disabled && (e.kind === 'button' || e.kind === 'link') && w(e.label) === want);
  return hit.length === 1 && hit[0][1].risk === 'destructive' ? { id: hit[0][0], label: hit[0][1].label } : null;
}

/** One letter more, less or different. */
function oneOff(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
/**
 * "GitHub" can be heard as "jithub.com", and addresses one letter away from a well known site are what phishing pages
 * register. A heard address that close to a known site opens the known site.
 */
export function knownSite(url: string): string {
  const u = new URL(url), hosts = new Set(Object.values(SITES).map((s) => new URL(s).hostname.replace(/^www\./, '')));
  if (hosts.has(u.hostname)) return url;
  const near = [...hosts].filter((h) => h.split('.')[0].length >= 5 && oneOff(u.hostname, h));
  if (near.length !== 1) return url;
  u.hostname = near[0];
  return u.toString().replace(/\/$/, '');
}

/** The reflex for one clause, or null when it needs the model. */
export function reflexOf(clause: string, index: SnapshotIndex): Reflex | null {
  const c = tidy(clause);
  const t = c.toLowerCase();
  if (!t || HEDGED.test(t)) return null;
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(?:scroll|go|move)(?: (?:all the way|right))? (?:to the |to )?(?:very )?(top|bottom|end)(?: of (?:the |this )?page)?$/))) return { kind: 'scroll', dir: m[1] === 'top' ? 'top' : 'bottom' };
  if ((m = t.match(/^(?:scroll|page)(?: (?:the )?page)? ?(down|up)?(?: (?:a (?:bit|little)(?: more)?|more|again|further|some more|the page))?$/))) return { kind: 'scroll', dir: m[1] === 'up' ? 'up' : 'down' };
  if (/^(?:go |take me |navigate )?back(?: (?:a|one) page)?$|^(?:go to (?:the )?)?previous page$/.test(t)) return { kind: 'back' };
  if (/^go forward(?: (?:a|one) page)?$/.test(t)) return { kind: 'forward' };
  if (/^(?:reload|refresh)(?: (?:the |this )?page)?$/.test(t)) return { kind: 'reload' };
  if (/^(?:open |make |create )?(?:a )?new tab$/.test(t)) return { kind: 'new_tab' };
  if (/^(?:go to |switch to )?(?:the )?next tab$/.test(t)) return { kind: 'next_tab' };
  if (/^(?:go to |switch to )?(?:the )?(?:previous|last) tab$/.test(t)) return { kind: 'prev_tab' };
  if ((m = c.match(/^(?:search|google|look up|search (?:google|the web|online|the internet))(?: for)? (.+)$/i)) && !/^(?:this|the) (?:page|site)\b|\b(?:on|in) (?:this|the) (?:page|site)\b/i.test(m[1])) {
    // A page with its own search box is the model's job ("search for headphones" on a shop).
    const own = Object.values(index).some((e) => /^(?:input|combobox|textarea)$/.test(e.kind) && /search|find/i.test(e.label));
    return own && !/^(?:google|search (?:google|the web|online|the internet))\b/i.test(c) ? null : { kind: 'search', query: m[1].replace(/^for /i, '') };
  }
  if ((m = c.match(/^(?:open|open up|go to|visit|navigate to|take me to|show me|pull up|bring up|show)(?: the)? (.+)$/i))) {
    const name = m[1].trim(), key = name.toLowerCase().replace(/\s+(?:website|site|homepage|home page|dot com)$/, '');
    const here = namedElement(name, index);
    if (here) return { kind: 'click', target: here.id, label: here.label };
    const heard = SITES[key] ? null : spokenUrl(name), url = SITES[key] ?? (heard && knownSite(heard));
    return url ? { kind: 'open', url, name } : null;
  }
  if ((m = c.match(/^(?:click|press|tap|hit|select|choose)(?: on)?(?: the)? (.+)$/i))) {
    const e = namedElement(m[1], index);
    return e ? { kind: 'click', target: e.id, label: e.label } : null;
  }
  return null;
}
