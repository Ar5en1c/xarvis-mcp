# SPDX-License-Identifier: Apache-2.0
# Swooplet-Omni-2B or LFM3-Omni-2B through llama-server (Metal, outside the browser) on the same 48 page and command pairs.
# usage: bakeoff-llama.py <name> <model.gguf> <mmproj.gguf> [text|voice] [own|plain]   own: Swooplet's training prompt, plain: an instruction prompt for a model not trained on it
import base64, json, os, re, statistics as st, subprocess, sys, time, urllib.request
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
name, model, mm, how, style = sys.argv[1], sys.argv[2], sys.argv[3], (sys.argv[4:] + ['text'])[0], (sys.argv[5:] + ['own'])[0]
G = json.load(open(f'{ROOT}/eval/out/bakeoff-cands.json')); URL = 'http://127.0.0.1:8097'; LOCK = '/tmp/m1-gpu.lock'
SYS = 'You control the computer. Answer only with actions.' if style == 'own' else ('You control a web page for the user. You get the numbered things on the screen and what the person said. Answer with one action and nothing else: '
  '"click 002" to click, tick or open thing 002, "type 003 hello" to type into field 003, "set 004 value" to choose a value in menu 004. Pick the one number that fits what the person said.')
HEAD, SAID, END = f'<|im_start|>system\n{SYS}<|im_end|>\n<|im_start|>user\nOn screen:\n', '\n\nThe person said:', '<|im_end|>\n<|im_start|>assistant\n<think></think>'
KIND = {'input': 'field', 'textarea': 'field', 'combobox': 'field', 'select': 'menu', 'radio': 'radio button', 'table': 'table'}
def rows(g, ids):
    out = []
    for i in ids:
        e = g['index'][i]; m = re.search(rf'^\[{i}\] .*$', g['text'] + '\n' + g['more'], re.M); line = m.group(0) if m else ''
        val = re.search(r' val="((?:[^"\\]|\\.)*)"', line); state = re.search(r' state=(\w+)', line); group = re.search(r' group="((?:[^"\\]|\\.)*)"', line)
        s = f"{int(i[1:]):03d} {KIND.get(e['kind'], e['kind'])} {e['label']}"
        if group: s += f" ({group.group(1)})"
        if state: s += {'checked': ' on', 'unchecked': ' off'}.get(state.group(1), ' ' + state.group(1))
        if val and val.group(1): s += ' ' + val.group(1)
        out.append(s.replace('<', '('))
    return '\n'.join(out)
def post(path, data):
    return json.load(urllib.request.urlopen(urllib.request.Request(URL + path, json.dumps(data).encode(), {'Content-Type': 'application/json'}), timeout=60))
def lock():
    for _ in range(600):
        try: os.mkdir(LOCK); open(LOCK + '/owner', 'w').write(f'xarvis-live {os.getpid()}\n'); return
        except FileExistsError: time.sleep(1)
    raise SystemExit('GPU lock busy')
lock(); srv = None
try:
    srv = subprocess.Popen(['/opt/homebrew/bin/llama-server', '-m', model, '--mmproj', mm, '-c', '4096', '-np', '1', '-ngl', '99', '-b', '1024', '-ub', '1024', '--cache-ram', '0', '--host', '127.0.0.1', '--port', '8097'], stdout=open('/dev/null', 'w'), stderr=open(f'{ROOT}/eval/out/bakeoff-{name}-server.log', 'w'))
    for _ in range(120):
        try: urllib.request.urlopen(URL + '/health', timeout=1); break
        except Exception: time.sleep(.5)
    marker = '<__media__>'
    if how == 'voice':
        with urllib.request.urlopen(URL + '/props', timeout=5) as r: marker = json.load(r).get('media_marker') or marker
    out, last, reads = [], None, []
    def ask(p, media=None, n=24):
        t = time.perf_counter(); r = post('/completion', {'prompt': {'prompt_string': p, 'multimodal_data': [media]} if media else p, 'temperature': 0, 'n_predict': n, 'cache_prompt': True})
        return r, (time.perf_counter() - t) * 1000
    for g in G:
        ids = sorted(g['index'], key=lambda i: int(i[1:])); extra = [i for i in ids if f'\n[{i}] ' in '\n' + g['more']]; page = HEAD + rows(g, [i for i in ids if i not in extra])
        if page != last: r, ms = ask(page, n=0); reads.append(ms); last = page; ask(page + SAID + ' hello' + END, n=1)
        p = page + ('\n' + rows(g, extra) if extra else '') + SAID
        if how == 'voice':
            voice = os.environ.get('VOICE', 'Samantha'); wav = f"{ROOT}/eval/out/say/{'' if voice == 'Samantha' else voice + '-'}{g['id']}.wav"
            if not os.path.exists(wav): os.makedirs(os.path.dirname(wav), exist_ok=True); subprocess.run(['say', '-v', voice, '--data-format=LEI16@16000', '-o', wav, g['goal']], check=True)
            r, ms = ask(p + marker + END, base64.b64encode(open(wav, 'rb').read()).decode())
        else: r, ms = ask(p + ' ' + g['goal'] + END)
        a = r['content'].strip(); m = re.search(r'\b(\d{3})\b', a.split('\n')[0]); t = f'e{int(m.group(1))}' if m else None; tm = r.get('timings', {})
        out.append(dict(id=g['id'], type=g['type'], listed=bool(g['right']), ok=t in g['right'], answer=a[:120], right=g['right'], ms=round(ms), read=tm.get('prompt_n'), tokens=tm.get('predicted_n')))
finally:
    if srv: srv.terminate(); srv.wait()
    import shutil; shutil.rmtree(LOCK, ignore_errors=True)
json.dump(dict(model=os.path.basename(model), how=how, style=style, results=out), open(f'{ROOT}/eval/out/bakeoff-{name}-{how}{os.environ.get("VOICE", "")}.json', 'w'), indent=1)
L = [x for x in out if x['listed']]
print(f"{name} {how} {style}: right {sum(x['ok'] for x in out)}/48, of listed {sum(x['ok'] for x in L)}/{len(L)}; median {st.median(x['ms'] for x in out):.0f} ms, page read {st.median(reads):.0f} ms, {st.median(x['tokens'] for x in out)} tokens, new prompt tokens {st.median(x['read'] for x in out)}")
print('by type', {k: f"{sum(x['ok'] for x in out if x['type']==k)}/{sum(x['type']==k for x in out)}" for k in ('literal', 'paraphrase', 'context')})
for x in out:
    if not x['ok']: print('  miss', x['id'], '' if x['listed'] else '(not listed)', repr(x['answer'])[:80], 'want', ','.join(x['right']))
