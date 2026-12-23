# Xarvis extension and local model

This is the other half of the repo. For the MCP server, `npx xarvis-mcp`, see the [main README](../README.md).

Xarvis is a browser agent that runs inside Chrome. A 2B model on WebGPU plans each step, the page is read as compact text, and every request Xarvis makes goes to 127.0.0.1. There's no WASM runtime and no API key. When you use the side panel, no screenshot or page text leaves the machine.

It has two ways in:

- The side panel is for people. Type a task ("fill this form", "extract this table", "filter under $500"), watch each step with its tok/s, and approve or reject anything destructive.
- The local agent bridge is for agents. An MCP server (`bridge/cli.mjs --mode extension`, or `npm run bridge`) lets Claude Code, Codex or a Python script drive any tab through the same extension with the Intent Firewall active by default (`--firewall balanced`). They get text snapshots instead of screenshots, so cloud vision tokens cost $0. If that client is a cloud model, the snapshot text you hand it goes to that model's provider. Xarvis itself still sends nothing off the machine.

Status: alpha. The extension isn't in the Chrome Web Store, so you load it unpacked from a checkout. Most of the code was written with Claude Code; Kuldeep Singh set the design and checks.

## How it works

```
 side panel (human)        MCP client (Claude Code, Codex, scripts)
        |                              | stdio
        | port                  bridge/cli.mjs --mode extension
        |                              | (Intent Firewall active by default)
        |                              | ws://127.0.0.1:17890 (extension origin only)
        v                              v
   background service worker: agent loop, approval gate, bridge client
        |                      |                         |
   content script          offscreen document       side panel approval
   domObserver.ts          youxai-webgpu (vendored,  (the only place a
   actionExecutor.ts       e3c2f7e, 0 B WASM)        destructive step can
                           + native MTP drafter      be approved)
                           + OPFS model cache
                                   |
                           bridge/model-server.mjs on 127.0.0.1:17891
                           (serves the weights from where they already are)
```

One step of the loop: snapshot the tab, build the prompt, generate one JSON action on the GPU, check it with `verifyAction`, pause for the human if it's destructive, run it, confirm the page changed, and record the result in the history for the next step.

## The contract

[`schema/CONTRACT.md`](../schema/CONTRACT.md) and [`schema/dom_action_contract_v1.json`](../schema/dom_action_contract_v1.json) define `xarvis.dom_action.v1`: the snapshot format (at most 800 tokens), the action grammar, the exact prompt, the verifier and the safety rule. The runtime imports the JSON, and `youxai-dom-2b` is trained against the same file.

```
[e1] input[type=email] label="Work Email" val="" req
[e2] select label="Country" val="Choose..." opts=["Choose...","US","CA","UK"]
[e5] button label="Submit Application" risk="destructive"
```

```json
{"thought":"Enter the work email first.","action":"fill","target":"e1","value":"jane@acme.io","requires_approval":false}
```

## Safety

A click, select or check on anything whose label matches submit, pay, purchase, checkout, delete, remove, send, post, confirm order, place order (with or without "your"), buy, revoke, unsubscribe, deactivate or cancel subscription always stops and waits for a person in the side panel. Code enforces this in three places, and none of them is the prompt:

1. `verifyAction` forces `requires_approval: true` on a destructive click, select or check. The model can raise the gate but can't lower it.
2. The service worker only takes an approval from the extension's own side panel page. The MCP bridge can ask but can't approve. Nobody answering counts as a no after 10 minutes.
3. The content script checks every element it's about to click again, including a listbox option or a checkbox label, and stops on a destructive one that has no approval. An approval is tied to what the person saw on the card: the element's label, the row or form it sits in, the exact option or node it will click, the page URL, and the snapshot the ids came from. If any of those changed, or the element turned destructive after a harmless approval, the step is refused or asked again. Xarvis runs one page operation at a time, and while an approval is open every new snapshot or action is refused.

Page text is untrusted. Control tokens inside it are neutralized before tokenizing, and a page that tries prompt injection still can't get past the click gate. The executor never sends an Enter key at all and never calls `form.submit()`.

## Run it

Needs Node 22.18+, Chrome or Chrome for Testing with WebGPU, and an Apple Silicon or NVIDIA GPU (the Qwen3.5 kernels need 32-lane subgroups).

```sh
npm install
npm run build                 # dist/extension
npm run serve:model           # 127.0.0.1:17891, defaults to youxai-dom-2b (override with XARVIS_MODEL_DIR / XARVIS_MTP_FILE)
```

Load `dist/extension` as an unpacked extension, open the side panel from the toolbar icon, and press "Load local model". The default checkpoint in `scripts/lib/paths.mjs` is the local `youxai-dom-2b` v3.1 build. `BASELINE_MODEL_DIR` (`youxai-apply-2b`) and `BASE_QWEN_DIR` (base Qwen3.5-2B) are there for comparison runs through `XARVIS_MODEL_DIR`. The first load caches the files in the browser profile's OPFS (keyed by the model server's ETag, so switching checkpoints re-fetches changed files and drops removed optional files), and later loads read them from there.

For agents, add the bridge as an MCP server (Claude Code), from the repo folder:

```sh
claude mcp add xarvis -- node "$PWD/bridge/cli.mjs" --mode extension
```

Both `bridge/cli.mjs --mode extension` (used by `npm run bridge`) and direct `node bridge/mcp-server.mjs` run with the Intent Firewall active by default (`--firewall balanced`). Pass `--read-only` or set `XARVIS_READ_ONLY=1` to lock the session read-only on the server side.

Tools: `xarvis_snapshot`, `xarvis_act`, `xarvis_run_local_task`, `xarvis_extract`, `xarvis_status`.

Pair the extension once. Run `node bridge/cli.mjs --print-token`, which creates `~/.xarvis/bridge-token` (mode 0600) on first use, then paste the token into "Pair the local agent bridge" in the side panel. An unpaired extension doesn't open a socket at all. Once paired, it connects within 30 seconds, and both sides prove they hold the token with an HMAC challenge before any command runs. The bridge also accepts only the pinned extension origin in `bridge/extension-id.json`, and only one bridge can listen on port 17890 at a time. `XARVIS_ALLOW_ORIGIN` adds origins to that pin, for an extension loaded under another ID.

`npx xarvis-mcp` runs the same page code without the extension, in its own Chrome for Testing, and can also drive this extension once it's paired (`--mode extension`). See the [main README](../README.md) and [`bridge/README.md`](../bridge/README.md).

## MiniWoB++

`eval/miniwob/` runs the official MiniWoB++ tasks on the same live loop. The task pages are fetched at a pinned commit and checked file by file against a manifest before each run. Each episode is scored by the task's own JavaScript reward, so no model grades anything. The list covers 92 of the 128 registry entries. 33 tasks are left out because they need content shown only as graphics (canvas, SVG or an image) or a pointer gesture other than a click. The other 3 are FlightWoB environments, which wrap a saved airline site in an iframe that Xarvis doesn't snapshot. Every one is listed in `eval/miniwob/tasks.json` with its reason, and `node eval/miniwob/build-tasks.mjs` rebuilds that file from the registry.

```sh
npm run miniwob:fetch
XARVIS_MODEL_DIR=<weights folder> npm run miniwob -- --seeds 0,1,2
node eval/miniwob/report.mjs eval/out/miniwob-<A>.json eval/out/miniwob-<B>.json
```

Results: [`eval/MINIWOB.md`](../eval/MINIWOB.md). Extension E2E results: [`eval/RESULTS.md`](../eval/RESULTS.md).

## Limits

- The default local model is `youxai-dom-2b` v3.1 (set in `scripts/lib/paths.mjs`; `XARVIS_MODEL_DIR` picks another folder). It is trained on the `xarvis.dom_action.v1` contract, but it still doesn't finish every whole task. [`eval/RESULTS.md`](../eval/RESULTS.md) and [`eval/MINIWOB.md`](../eval/MINIWOB.md) show where it stops.
- Events from a content script have `isTrusted: false`. Sites that check that flag need a debugger-based click, which v1 doesn't use.
- Iframes and closed shadow roots aren't snapshotted.
- The destructive check reads labels, and the patterns are English only. A button labeled "Continue" that actually submits isn't caught.
- Xarvis gates what it clicks, not what page code does next. A page script can still submit or delete in response to a harmless looking click.
- The bridge token sits in your home folder, so any process running as your user can read it. The bridge trusts the local user account.

## License

Apache-2.0. `extension/vendor/youxai-webgpu` is the YouxAI WebGPU engine by YouxAI Labs at commit `e3c2f7e`, unmodified, with its own LICENSE and NOTICE.
