# ꙋ temtie

**Immediate-mode templates that remember their place in the DOM.**

You write ordinary JavaScript — loops, `if` statements, functions — and call
tagged templates. Those calls only record a draft; nothing touches the DOM until
you call `commit()`. When you do, Temtie updates existing nodes in place, moves
reordered items with minimal DOM mutations, and removes anything the new pass
left out.

There is no virtual DOM, no build-time compiler, and no reactive primitives.

```js
import { mount, capture, commit, reset } from 'temtie/core.js';
import { dom } from 'temtie/builder/dom.js';

const app = mount(document.body, { html: dom });
const list = capture();

let items = ['Write templates', 'Commit changes'];

function add(text) {
  items = [...items, text];
  render();
}

function render() {
  app.html`
    <main>
      <h1>Tasks (${items.length})</h1>
      <button onclick=${() => add(`Task ${items.length + 1}`)}>Add</button>
      <ul>${list}</ul>
    </main>
  `;

  reset(list); // clear before looping so an empty array renders zero rows
  for (const item of items) {
    list.html`<li #key${item}>${item}</li>`;
  }

  commit(app);
}

render();
```

## How It Works

Three rules explain almost everything in Temtie:

1. **Call sites keep their identity.** Calling the same tagged template literal
   again reuses the DOM nodes it created last time and updates only the slots
   that changed. Inside a loop, `#key${id}` ties a segment to an ID instead of
   its position so reordering moves existing nodes instead of rebuilding them.
2. **Staging is inert.** Calling `` target.html`...` `` only records a draft.
   It does not mutate the DOM, so you can abandon an incomplete pass with
   `discard()`, leaving the live DOM untouched.
3. **`commit(target)` settles in two phases:**
   - **Plan**: resolves target ownership, moves, and cycles without touching
     the DOM. If anything throws here, drafts stay intact and nothing on screen
     changes.
   - **Apply**: removes dropped segments, moves reordered segments minimally
     (using longest increasing subsequence), and writes changed slots.

## Mounts and Captures

`mount(container, builders)` attaches a root target to a container. Each entry
in `builders` becomes a tagged-template channel inherited by every capture
seated under that root.

```js
const app = mount(document.body, { html: dom });
app.html`<main>Hello</main>`;
commit(app);
```

`capture()` creates a standalone target you can interpolate into a slot. Once
anchored, it gains the same channels and can be committed on its own without
re-rendering its parent:

```js
const shell = mount(document.body, { html: dom });
const clock = capture();

shell.html`<header>${clock}</header><main>Dashboard</main>`;
commit(shell);

setInterval(() => {
  clock.html`<time>${new Date().toLocaleTimeString()}</time>`;
  commit(clock); // updates only the clock; shell does not re-run
}, 1000);
```

Captures you do not touch during a render pass keep their committed output.
Because a `for` loop over an empty array makes zero calls, call `reset(list)`
beforehand when empty should mean "remove all rows" — any rows the loop *does*
emit still reuse their existing DOM nodes.

## Draft Controls

Between template calls and `commit()`, Temtie gives you three explicit draft
controls:

- **`reset(target)`** starts a fresh replacement pass (staging emptiness).
  Segments you emit before `commit()` still reuse existing nodes by call site
  and `#key`; anything you omit is removed on commit.
- **`amend(target)`** updates only the segments you touch and appends any new
  ones, leaving untouched segments in place. Amending existing rows avoids
  re-emitting or scanning the rest of the list:

```js
// Reuse one call site so amend() targets the same keyed segments
const renderRow = (row) => list.html`<li #key${row.id}>${row.text}</li>`;

function renderAll(rows) {
  reset(list);
  for (const row of rows) renderRow(row);
  commit(list);
}

function updateRow(row) {
  amend(list);
  renderRow(row);
  commit(list);
}
```

- **`discard(target)`** cancels the current uncommitted draft while keeping the
  committed DOM intact — for example, during error recovery:

```js
try {
  content.html`<article>${panel}</article>`;
  renderPanel(panel); // might throw
} catch (error) {
  discard(content);
  banner.html`<pre>${error.message}</pre>`;
}

commit(app);
```

## Slots and Template Syntax

Templates support three kinds of slots:

- **Child slots** (`<p>${text}</p>`): plain values update a single text node in
  place (never parsed as HTML, with no extra comment markers). `null`,
  `undefined`, and `false` write empty text.
- **Attribute / property slots** (`<button disabled=${locked} onclick=${save}>`):
  on `DOMBuilder`, `on*` functions bind directly as properties, standard form
  properties (`value`, `checked`, `indeterminate`, `selected`) sync directly on
  their elements, booleans toggle attributes, and other values write via
  `setAttribute`.
- **Spread slots** (`<input ...${props}>`): diffs own enumerable keys against the
  previous object and unsets omitted keys. Pass a fresh object when props change
  — mutating the same object in place looks unchanged.

Captures can be placed in both child slots and attribute/property slots. Spread
slots only accept plain prop objects.

### Property Captures

Placing a capture in an attribute or property slot delivers its rendered fragment
through the builder's `setProp()` operation instead of mounting into a child
element:

- When the capture moves away or its host is removed, Temtie preserves any
  moving nodes before clearing the slot through `unsetProp()`.
- An empty capture — including a freshly seated capture with no staged calls
  yet — still delivers an empty fragment so the receiver updates rather than
  retaining stale content.
- Temtie still owns the rendered nodes and may include internal marker nodes as
  boundaries. Receivers may adopt nodes from the delivered fragment, but should
  ignore boundary markers and must not destroy nodes that Temtie moves away.

### Syntax Rules

Template parsing belongs to the builder, not the core runtime — these rules
apply only to builders that use the built-in `temtie/parser.js` (`dom`, `svg`,
and `markup`). Custom builders can implement `compile()` with their own parser
or template syntax.

The built-in parser is deliberately small and strict — malformed templates throw
a `SyntaxError` at compile time:

- Dynamic attributes must be unquoted: `class=${name}` (not `class="${name}"`).
- Spreads use exact `...${props}` inside an opening tag.
- `#key${value}` pins segment identity in loops; it must sit on a root element
  of the template and is never written to the medium. `undefined`, `null`,
  `true`, and `false` carry no key identity (`0`, `''`, and `NaN` do).
- Tag names start with an ASCII letter; stray or mismatched closing tags throw.
  Attribute names may keep prefixes like `.value`, `@click`, or `?disabled`
  for custom builders.
- Templates compile once per call site per builder and are cached.

## Failure Semantics

### Failed Template Calls

A tagged-template call prepares one segment before accepting it into the draft.
If compilation, instantiation, or value conversion throws, that call contributes
no list entry, slot edit, position, or key. The original exception propagates
and earlier accepted calls remain intact, so you can catch and retry the same
address:

```js
const row = (id, text) => list.html`<li #key${id}>${text}</li>`;

reset(list);
for (const item of items) {
  try {
    row(item.id, item.text);
  } catch (error) {
    row(item.id, 'Unable to display this item');
  }
}
commit(list);
```

A failed first call does not start a replacement pass, though an explicit
`reset()` or `amend()` beforehand still takes effect. Segment preparation guards
only the failed segment, not interpolation expressions evaluated before entering
the tag; calling `commit()` while a template call is being prepared is rejected.

### Commit Failures

Plan errors reject without consuming drafts or touching live output. Apply
treats builder operations as infallible.

<!--
## Extending Slots with Value Contracts

Core stays small by giving userland a single extension point: any object or
function carrying `[Symbol.for('temtie.value')]` acts as a **value contract**.

The symbol points to a static descriptor `{ stage?, commit?, release? }` (or a
bare function as shorthand for `{ stage }`; TypeScript users can import
`ValueDescriptor`, `StageFn`, and `Handle` from `'temtie'`). Keep descriptor
references stable across passes — descriptor identity keeps the claim alive in
that slot — and pass fresh, immutable payload objects when values change:

- **`stage(target, prev, next)`** runs synchronously when the template is staged
  (DOM-free). Use it to stage child templates into `target` or skip work when
  inputs have not changed. `prev` starts as `undefined` and advances only once
  the target finishes applying. Discarded drafts drop staged work without
  running `commit()` or `release()`.
- **`commit(handle, prev, next)`** runs in **Effects** (post-order, after the
  DOM updates and departing `release()` calls finish). `handle` provides
  `{ kind, builder, node, marker, prop, target }` — with `handle.target` set
  when the descriptor defines `stage`, or `handle.set(value)` when it does not.
- **`release(handle, current)`** runs bottom-up when the claim leaves the slot
  or its segment is dropped, before any arriving `commit()` hooks fire.

In Effects, every departing `release()` and arriving `commit()` runs even if one
throws; multiple errors throw an `AggregateError`.

For custom DOM accessors, receivers can expose a `Symbol.for('temtie.propNames')`
`Set` so both property assignment and clearing use direct property access.

```js
/** @import { ValueDescriptor } from 'temtie' */

const VALUE = Symbol.for('temtie.value');

// Element ref (runs in Effects; no child target allocated)
/** @type {ValueDescriptor} */
const REF = {
  commit(handle, prev, next) {
    if (prev && prev.fn !== next.fn) prev.fn(null);
    next.fn(handle.node);
  },
  release(_handle, cur) {
    cur.fn(null);
  },
};
const ref = (fn) => ({ [VALUE]: REF, fn });

// Memoized subtree (stages synchronously when inputs change; discarded if unused)
/** @type {ValueDescriptor} */
const MEMO = {
  stage(target, prev, next) {
    if (prev && prev.key === next.key) return;
    reset(target);
    next.render(target);
  },
};
const memo = (key, render) => ({ [VALUE]: MEMO, key, render });

function render(count) {
  app.html`
    <div ref=${ref((el) => console.log(el))}>
      ${memo(count, (t) => t.html`<b>${count}</b>`)}
    </div>
  `;
  commit(app);
}

render(1);
```

Contract guardrails:

- A contract with `stage` renders into `handle.target` (no `handle.set()`); a
  contract without `stage` writes through `handle.set()` (`handle.target` is
  `null`).
- Calling `commit()` while staging, applying, or running effects is rejected.
- Mutating a target while staging its own template is rejected.
- Neither `commit()` nor `handle.set()` may run while a template call is being
  prepared.
-->

## Builders: DOM, SVG, and Markup

Temtie never touches browser globals directly — all node creation, movement, and
property writes go through a builder (`import type { Builder } from 'temtie'`).
Keep Temtie-owned node order under Temtie's control: placement checks track
Temtie's structural operations rather than arbitrary external DOM reordering
(property-fragment receivers are always re-checked because they may adopt
delivered nodes).

### DOM & SVG

`dom` and `svg` are ready-to-use instances of `DOMBuilder` and `SVGBuilder`
bound to `globalThis.document`. Instantiate the classes directly to target a
different `document` (such as an `iframe` or test DOM):

```js
import { mount, commit } from 'temtie/core.js';
import { DOMBuilder, SVGBuilder, dom, svg } from 'temtie/builder/dom.js';

const app = mount(document.body, { html: dom, svg });
app.html`<button>Click</button>`;
app.svg`<svg viewBox="0 0 10 10"><circle r=${4}></circle></svg>`;
commit(app);

// Isolated document (e.g. iframe)
const frameDoc = document.querySelector('iframe').contentDocument;
const frameApp = mount(frameDoc.body, {
  html: new DOMBuilder(frameDoc),
  svg: new SVGBuilder(frameDoc),
});
```

Inside `DOMBuilder`, `<svg>` automatically switches descendants to the SVG
namespace and `<foreignObject>` returns to HTML. `DOMBuilder.voidElements` and
`SVGBuilder.voidElements` are `Set`s you can copy and customize on a subclass.

### Markup (SSR / Headless)

`temtie/builder/markup.js` renders into a lightweight plain-JS tree and
serializes to HTML strings on demand:

```js
import { mount, commit } from 'temtie/core.js';
import { markup, serialize } from 'temtie/builder/markup.js';

const root = markup.createRoot();
const page = mount(root, { html: markup });

page.html`<article><h1>${'Hello <world>'}</h1></article>`;
commit(page);

serialize(root); // '<article><h1>Hello &lt;world&gt;</h1></article>'
```

## Debugging

`temtie/debug.js` is a lightweight event hub emitting structured lifecycle
events (`mount`, `call`, `stage`, `claim`, `write`, `deliver`, `move`, `drop`,
`commit`, `flush`, `place`, `settled`, `end`, `dispose`, `compile`, `compiled`,
`assert-failed`). When no listener is attached, event objects are not allocated.

```js
import debug from 'temtie/debug.js';

const off = debug.on((ev) => console.log(ev.seq, ev.cause, ev.type));

// Measure commit duration via performance.measure()
const stopMeter = debug.meter({ 'temtie:commit': ['commit', 'settled'] });

// Optional: permanently detach listeners in production builds
debug.disable();
```

Set `debug.stacks = true` to include captured call stacks on `stage` and
`commit` events.

## API Reference

- **`temtie/core.js`** — `mount(container, builders)`, `capture()`,
  `commit(target)`, `reset(target)`, `amend(target)`, `discard(target)`, and
  `TEMPLATE_HOLE_TYPES` (`{ CHILD, ATTR, SPREAD }`).
- **`temtie/builder/dom.js`** — `DOMBuilder`, `SVGBuilder`, `dom`, and `svg`.
- **`temtie/builder/markup.js`** — `MarkupBuilder`, `markup`, and
  `serialize(node)`.
- **`temtie/parser.js`** — `compileTemplate(strings, builder)` and
  `TEMPLATE_HOLE_TYPES` for custom template builders.
- **`temtie/debug.js`** — default-exported `debug` event hub.
- **`types.d.ts`** — TypeScript module declarations (`Builder`,
  `TemplateBuilder`, `Template`, `Instance`, `DebugEvent`, and more).

## License

MIT
