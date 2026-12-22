# SPDX-License-Identifier: Apache-2.0
# Liquid's d1 decision model on the same 48 commands: "which of these elements", answered in one pass with a probability, no generated tokens.
# usage: bakeoff-d1.py <name> <llama-server> <model.gguf> <all|N>   N: only the N best word matches first, then the page's first elements up to N
import json, os, re, shutil, statistics as st, subprocess, sys, time, urllib.request
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
name, server, model, pick = sys.argv[1:5]
G = json.load(open(f'{ROOT}/eval/out/bakeoff-cands.json')); URL = 'http://127.0.0.1:8097'; LOCK = '/tmp/m1-gpu.lock'
WORD = {'input': 'text field', 'textarea': 'text field', 'combobox': 'text field with suggestions', 'select': 'menu', 'radio': 'radio button'}
def describe(g, i):
    e = g['index'][i]; m = re.search(rf'^\[{i}\] .*$', g['more'], re.M) or re.search(rf'^\[{i}\] .*$', g['text'], re.M); line = m.group(0) if m else ''
    q = lambda k: (re.search(rf' {k}="((?:[^"\\]|\\.)*)"', line) or [None, ''])[1]
    s = f"{WORD.get(e['kind'], e['kind'])} \"{e['label']}\""
    if q('group'): s += f", next to: {q('group')}"
    if e.get('opts'): s += ', options: ' + ', '.join(e['opts'][:6])
    return s
def post(d):
    t = time.perf_counter(); r = json.load(urllib.request.urlopen(urllib.request.Request(URL + '/v1/systemone', json.dumps(d).encode(), {'Content-Type': 'application/json'}), timeout=60)); return r, (time.perf_counter() - t) * 1000
for _ in range(600):
    try: os.mkdir(LOCK); open(LOCK + '/owner', 'w').write(f'xarvis-live {os.getpid()}\n'); break
    except FileExistsError: time.sleep(1)
srv = None; out = []
try:
    srv = subprocess.Popen([server, '-m', model, '-c', '4096', '-np', '1', '-ngl', '99', '-b', '4096', '-ub', '4096', '--host', '127.0.0.1', '--port', '8097'], stdout=subprocess.DEVNULL, stderr=open(f'{ROOT}/eval/out/bakeoff-{name}-server.log', 'w'))
    for _ in range(120):
        try: urllib.request.urlopen(URL + '/health', timeout=1); break
        except Exception: time.sleep(.5)
    for n, g in enumerate(G):
        ids = [i for i in g['index'] if g['index'][i]['kind'] != 'table']
        if pick != 'all': first = re.findall(r'^\[(e\d+)\]', g['more'], re.M); ids = (first + [i for i in ids if i not in first])[:int(pick)]
        q = {'state': {'page': re.search(r'^title: (.*)$', g['text'], re.M)[1], 'the person said': g['goal']}, 'questions': {'target': {'type': 'choice', 'instructions': 'Which control on the page does the person want to use first?', 'criteria': {i: describe(g, i) for i in ids}}}}
        if n == 0: post(q)
        r, ms = post(q); a = r['answers']['target']
        if n == 0: print(json.dumps(r)[:400])
        p = a.get('probabilities') or a.get('probs') or {}; c = a['choice']
        out.append(dict(id=g['id'], type=g['type'], listed=bool(g['right']), ok=c in g['right'], answer=c, p=p.get(c) if isinstance(p, dict) else None, right=g['right'], ms=round(ms), options=len(ids), label=describe(g, c)))
finally:
    if srv: srv.terminate(); srv.wait()
    shutil.rmtree(LOCK, ignore_errors=True)
json.dump(dict(model=os.path.basename(model), pick=pick, results=out), open(f'{ROOT}/eval/out/bakeoff-{name}-text.json', 'w'), indent=1)
L = [x for x in out if x['listed']]
print(f"{name} {pick}: right {sum(x['ok'] for x in out)}/48, of listed {sum(x['ok'] for x in L)}/{len(L)}; median {st.median(x['ms'] for x in out):.0f} ms over {st.median(x['options'] for x in out)} options")
print('by type', {k: f"{sum(x['ok'] for x in out if x['type']==k)}/16" for k in ('literal', 'paraphrase', 'context')})
if out and out[0]['p'] is not None:
    for t in (.5, .7, .9): S = [x for x in out if x['p'] >= t]; print(f"  sure at {t}: acts on {len(S)}, right {sum(x['ok'] for x in S)}")
for x in out:
    if not x['ok']: print('  miss', x['id'], '' if x['listed'] else '(not listed)', x['label'][:70], x['p'] and round(x['p'], 2), 'want', ','.join(x['right']))
