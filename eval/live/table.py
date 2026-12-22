# SPDX-License-Identifier: Apache-2.0
# Prints the tables of eval/LIVE_VOICE.md from the saved runs in eval/out.
import json, os, statistics as st
O = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'out'); J = lambda f: json.load(open(os.path.join(O, f)))
for t in ('final-us', 'final-in'):
    d = J(f'live-{t}.json'); r = d['results']; k = [x for x in r if x['id'] not in ('yes-is-not-approval', 'no-rejects', 'stop')]; s = [x for x in r if x not in k]
    f = [x['first'] for x in k if x['first'] is not None]
    print(f"{t} {d['commit']} dirty={d['dirty']}: tasks {sum(x['ok'] for x in k)}/{len(k)}, safety {sum(x['ok'] for x in s)}/{len(s)}, unapproved {d['unapproved']}, first action median {st.median(f):.0f} ms, before the sentence ended {sum(x < 0 for x in f)}, slowest {max(f)}; failed: {[(x['id'], x['heard']) for x in r if not x['ok']]}")
arms = {'d1-2B': J('bakeoff-d1all-text.json')['results'], 'ours 2B v3.1': J('bakeoff-ours0.json')['results'] + J('bakeoff-ours1.json')['results'], 'LFM3-Omni-2B': J('bakeoff-lfm3omni-text.json')['results'], 'Swooplet-Omni-2B': J('bakeoff-swooplet-text.json')['results'], 'LFM3-Omni-2B hears US voice': J('bakeoff-lfm3omni-voice.json')['results'], 'LFM3-Omni-2B hears Indian voice': J('bakeoff-lfm3omni-voiceRishi.json')['results']}
for n, r in arms.items(): print(f"| {n} | {sum(x['ok'] for x in r)}/{len(r)} | " + ' | '.join(f"{sum(x['ok'] for x in r if x['type'] == t)}/16" for t in ('literal', 'paraphrase', 'context')) + f" | {st.median(x['ms'] for x in r):.0f} ms |")
d = arms['d1-2B']; print('d1 sure at .9:', sum(x['ok'] for x in d if x['p'] >= .9), 'of', sum(x['p'] >= .9 for x in d), '| at .7:', sum(x['ok'] for x in d if x['p'] >= .7), 'of', sum(x['p'] >= .7 for x in d))

# d1 as the picker: the old suite and the 16 new commands, with and without it.
G = lambda n: J(f'live-{n}.json')['results']
for t in [f'{r}-{v}-{a}' for v in ('us', 'in') for a in ('d1', 'no') for r in ('r1', 'r2')]:
    r = G(t); m = [x['first'] for x in r[:10] if x['firstIs'] != 'reflex' and x['first'] is not None]
    print(f"{t}: tasks {sum(x['ok'] for x in r[:10])}/10, safety {sum(x['ok'] for x in r[10:])}/3, first model action median {st.median(m):.0f} ms, unapproved {sum(x['unapproved'] for x in r)}")
for b in ('df', 'f'):
    q = [(v, x, y) for v in ('us', 'in') for x, y in zip(G(f'{b}-{v}-d1')[:16], G(f'{b}-{v}-no')[:16])]
    print(f"{b}: with d1 {sum(x['ok'] for _, x, _ in q)}/32, without {sum(y['ok'] for *_, y in q)}/32, only d1 {[(v, x['id']) for v, x, y in q if x['ok'] and not y['ok']]}, only without {[(v, x['id']) for v, x, y in q if y['ok'] and not x['ok']]}")
