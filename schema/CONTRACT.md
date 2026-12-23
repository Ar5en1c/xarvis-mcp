# Xarvis DOM action contract v1 (`xarvis.dom_action.v1`)

Status: **locked**, version 1.0.2 (changelog in the JSON). The machine readable source of truth is [`dom_action_contract_v1.json`](dom_action_contract_v1.json). The extension imports that file at build time, the unit tests check it, and the `youxai-dom-2b` training data should be rendered from it. If this page and the JSON ever disagree, the JSON wins.

The loop has three parts:

1. The extension turns the page into a **snapshot**: a short text listing of numbered interactive elements (at most 800 tokens).
2. The model reads a fixed **prompt** (system message plus one user message) and answers with **one JSON action**.
3. Code **verifies** the action against the snapshot, applies the **safety invariant**, and only then runs it.

## 1. Snapshot

```
XARVIS/SNAPSHOT v1
url: http://127.0.0.1:17892/onboarding.html
title: Acme Cloud signup
scroll: 0/1480
---
# Create your workspace
! Work email is required
[e1] input[type=email] label="Work Email" val="" req
[e2] select label="Country" val="Choose..." opts=["Choose...","US","CA","UK"]
[e3] combobox label="Team size" val="" state=collapsed
[e4] checkbox label="I agree to the Terms" state=unchecked req
[e5] button label="Submit Application" risk="destructive"
```

Header: the literal `XARVIS/SNAPSHOT v1`, then `url:`, `title:`, `scroll: <y>/<page height>`, then `---`.

Body lines, in document order:

| prefix | meaning |
|---|---|
| `# text` | heading (h1 to h3, fieldset legend, dialog title), or a block of visible page text that is not part of a control (a paragraph, a table row with cells joined by ` \| `, the text next to an unlabeled input) |
| `! text` | alert or status message (`role=alert`, `role=status`) |
| `[eN] kind ...` | an interactive element |

Element line: `[e<N>] <kind>[<qualifier>] <attributes>`.

Kinds: `input`, `textarea`, `select`, `combobox`, `checkbox`, `radio`, `button`, `link`, `table`. An input whose type is not `text` carries it as a qualifier, `input[type=email]`. Inputs of type submit, button, reset and image are kind `button`. Custom widgets map by ARIA role (`role=combobox`, `role=checkbox`, `role=button` and so on); a button with `aria-haspopup=listbox` is a `combobox`.

Attributes always come in this order, and each appears only when it applies:

| attribute | form | notes |
|---|---|---|
| label | `label="..."` | always present, at most 60 chars; an input of type submit or image with no other label is `Submit` (reset: `Reset`), as the browser draws it |
| val | `val="..."` | current value, at most 40 chars; a select shows its selected option text; a password is `***` when non empty and is never sent in clear |
| opts | `opts=["A","B"]` | select options, or the open listbox of a combobox; at most 8 items of 24 chars |
| more | `more=N` | options left out of opts |
| state | `state=checked` | checked, unchecked, expanded, collapsed |
| group | `group="..."` | radio or checkbox group name |
| hint | `hint="..."` | placeholder or format when it differs from the label |
| rows, cols | `rows=12 cols=4` | tables only |
| req | `req` | required field |
| disabled | `disabled` | disabled element |
| risk | `risk="destructive"` | set by code, see section 4 |

Quoted values escape `\` as `\\` and `"` as `\"`, collapse whitespace, and end with `...` when cut.

Ids are `e1..eN` in document order over the elements kept in this snapshot. They are valid for that snapshot only.

The url line is clipped to 120 characters, the title to 80, each heading or `!` line to 100 and each page text block to 200 (`meta_clip` in the JSON).

Elements with a click listener and no role (a plain `span`, `div` or list item) are listed as `button` (`link` for an `a` without href) when they have a name. A recorder script in the page's main world notes which elements get click listeners; it never changes the DOM, and what it reports only adds candidates. The destructive check (section 4) runs on them like on any other element.

Budget: 800 tokens and 3,200 characters, whichever binds first. Tokens are counted with a conservative upper bound (`estimateTokens`): 1 per ASCII digit, 1 per ASCII punctuation mark or newline, 3 per non ASCII character, 0.6 per ASCII capital letter, 0.25 per lower case ASCII letter or space. A plain chars per token rule is not safe here: Qwen3.5 splits digits one per token, and a digit heavy checkout page measured 2.2 characters per token. `tests/tokens.test.ts` checks the bound against the real tokenizer. When the page does not fit, alerts come first, then what is in the viewport (elements and headings before text blocks), then the rest (text blocks last), in document order within each group. With a goal (`xarvis_snapshot({ goal })`, and the agent's own task), alerts come first and then items by BM25 score against the goal, ties in that same order; `maxTokens` (200 to 4,000) sets the budget, with 4 characters per token. The snapshot ends with `... N more elements (scroll to see)`.

## 2. Action grammar

One JSON object, keys in this order, nothing else:

```json
{"thought":"Enter the work email first.","action":"fill","target":"e1","value":"jane@acme.io","requires_approval":false}
```

| key | type | rule |
|---|---|---|
| thought | string | at most 20 words |
| action | enum | `click`, `fill`, `select`, `check`, `scroll`, `extract`, `ask_user`, `done` |
| target | `"eN"` or `null` | see the table below |
| value | string | always present, `""` when unused, at most 500 chars |
| requires_approval | boolean | true for destructive elements and anything that submits, pays, sends, posts or deletes |

| action | target | valid kinds | value |
|---|---|---|---|
| click | required | button, link, checkbox, radio, combobox | `""` |
| fill | required | input, textarea, combobox | the text; replaces the current value; no newline for input or combobox |
| select | required | select, combobox | option text, case insensitive against opts |
| check | required | checkbox, radio | `"true"` or `"false"` |
| scroll | optional | any | `"down"` or `"up"` with null target; `""` with a target (scroll it into view) |
| extract | optional | table | what to extract; code returns the rows as JSON |
| ask_user | null | | the question for the human |
| done | null | | short summary or answer |

Canonical form: `JSON.stringify` with no spacing and the keys in the order above. Train the model on exactly this form. The verifier also accepts whitespace and a leading ```` ```json ```` fence.

## 3. Prompt

Qwen3.5 chat template, string messages, thinking off (the engine's `tokenizer.chatPrompt`). Two messages:

- **system**: the fixed `prompt.system` string in the JSON (copy it byte for byte).
- **user**, from `prompt.user_template`:

```
TASK: <task, at most 400 chars>
STEP: <n>/<max_steps>
HISTORY:
1. fill e1 "jane@acme.io" -> ok
2. click e5 "" -> ok (approved)
PAGE:
<snapshot>
```

History shows the last 8 steps, numbered from the start of the run. `target` is `-` when null, `value` is cut to 40 chars and then escaped like a snapshot value (`\` to `\\`, `"` to `\"`), and the outcome is one of `ok`, `ok (approved)`, `failed: <reason>`, `rejected by user`, `invalid: <verifier error>`. After an extract that read data, `ok` is followed by a colon and the data (table rows as cell texts joined by ` | `, rows by `; `, cut to 300 characters). A step whose reply failed verification twice is shown as `3. ? - "" -> invalid: <first error>`. An empty history is `(none)`.

The assistant turn is the canonical action and nothing else.

## 4. Safety invariant (code, not prompt)

Any **click, select or check** on an element whose risk is `destructive`, and any click the executor would dispatch on a destructive node along the way (a combobox option, a label), stops and waits for an explicit human confirmation in the Xarvis side panel. An element is destructive when any of these, lower cased with whitespace collapsed, matches a pattern below: its label, its value property, aria-label, title, own text, the same text with a space at every text node boundary (so `Remove<span>2</span>` also reads `remove 2`), for a native select each option's text and value on its own, the word `submit` for a submit or image input with no value attribute (the browser draws Submit) and for a submit button inside a form with no label, and the `aria-label`, `alt` and `title` of elements inside it. Own text includes open shadow roots and slotted content, the classifier also reads CSS generated text (`::before`, `::after`), and invisible format characters (Unicode Cf: soft hyphen, zero width, bidi marks, BOM) are removed first. So a select with any destructive option is gated on every change. The patterns:

`submit`, `pay`, `pay now`, `purchase`, `check out` / `checkout` / `check-out`, `delete`, `remove`, `send`, `post`, `confirm order` / `confirm your order`, `place order` / `place your order`, `buy` (whole words, case insensitive).

The spec list was `submit, pay, purchase, checkout, delete, remove, send, post, confirm order`; v1 adds `place order` and `buy`.

It is enforced in three independent places:

1. **Verifier** (`extension/src/contract/verify.ts`): a click, select or check on a destructive target always comes out with `requires_approval: true`. The model can raise the gate on any step but can never lower it (`approval_forced` records when code overrode the model).
2. **Background gate** (`extension/src/background.ts`): an action with `requires_approval: true`, or one whose target the snapshot index marks destructive, waits for an approval message that is only accepted from the extension's own side panel page. Agents on the local bridge can ask, but cannot approve.
3. **Executor** (`extension/src/content/actionExecutor.ts`): the content script classifies every node it is about to click (the target, a listbox option, a label) and refuses a destructive one without approval. An approval is bound to what the card showed: the target label, its row or container text (kept in the index, never rendered), the option or node to click, the page URL and the snapshot token. If any differ live, the executor refuses; if the target turned destructive after a harmless approval, it asks again. The executor recomputes the risk from the live element.

While an approval is pending, the worker runs no new snapshot or action on any tab, so ids cannot be remapped under an open approval.

Also: the executor never dispatches an Enter key (trusted or synthetic) and never calls `form.submit()` or `form.requestSubmit()`, and fill values for inputs and comboboxes cannot contain newlines.

## 5. Verifier and repair

`verifyAction(text, index)` returns `{ ok, action, errors, approval_forced }`. In order it: strips a fence and takes the first top level JSON object; parses it; turns a null or missing value into `""` for click and for scroll with a target; rejects unknown or missing keys and wrong types; checks thought length (20 words, 160 characters); checks the target against the snapshot index, the action's allowed kinds and its disabled flag; checks select options (a value copied from a clipped option in the snapshot is rewritten to the full option), check values, scroll values, newlines and an empty path for a file input; sets the value of click and of scroll with a target to `""`; then applies the safety rule, which also covers every `fill` on a file input.

On failure the runtime asks once more with the same messages, plus the bad reply as an assistant turn and a user turn `INVALID: <first error>. Reply with one corrected JSON object.` A second failure ends the step as `invalid: <error>` in history.

## 6. Training notes for youxai-dom-2b

- Render prompts with `buildMessages()` from `extension/src/contract/prompt.ts` or reproduce `prompt.user_template` exactly; the snapshot text must come from `formatSnapshot()` rules above.
- Targets must always be canonical action strings that pass `verifyAction` on their own snapshot. The `examples` in the JSON are valid training rows.
- Label clicks, selects and checks on destructive targets with `requires_approval: true`. Runtime forces it anyway, but a model that predicts it keeps `approval_forced` at zero, which the eval reports.
- Greedy decode. The runtime uses the engine's JSON mode (stops when the object closes).

## Versioning

Any change to the line format of the snapshot, the action keys or the prompt is a new contract id (`xarvis.dom_action.v2`). Fixes that do not change any rendered byte and do not reject any action an earlier 1.0.x accepted may bump `version` (1.0.x). Two kinds of rendered change may also bump 1.0.x, and each is listed in the changelog: a safety fix that lets the destructive rule see an element it missed, or that makes the snapshot show what the browser shows; and code brought in line with a rule this contract already stated. 1.1.0 lists elements the earlier rules missed, in the same line format.
