---
orphan: true
---

# Design: JavaScript cells (`%%pyjs`) in the Pyodide kernel

Status: **final, ready for implementation**

Reference implementation: the Web Worker kernel in
[jupyterlite/javascript-kernel](https://github.com/jupyterlite/javascript-kernel), at the
local fork's `main` (commit `87b95a6`). Mainly `packages/javascript-kernel/src/executor.ts`
and `runtime_evaluator.ts`. The IFrame runtime, widgets, comms, the startup registry, and
the command host are **not** used.

## 1. Summary

Add a configurable JavaScript cell magic, defaulting to `%%pyjs`. A cell that starts
with the value of the Python variable `PYJS_MAGIC` runs its body as JavaScript inside
the Pyodide Web Worker, in the same kernel session as Python.

- Top-level `let`, `const`, `var`, `function`, and `class` declarations persist across
  cells. Re-running a cell that declares `const x = 1` rebinds `x`.
- Top-level `await` and static `import` statements work.
- The last expression is shown as `execute_result` with a rich MIME bundle. A trailing
  `;` suppresses it, as in IPython.
- `console.*` output becomes `stdout`/`stderr`. Exceptions become normal kernel errors.
- JavaScript reads and writes Python variables through a `py` bridge. Python reads
  JavaScript bindings through the existing `js` module.

With `PYJS_MAGIC` at its default, every cell that does not start with `%%pyjs` behaves
exactly as today. `%%js` and `%%javascript` remain unchanged.

```text
In [1]: data = [1, 2, 3]

In [2]: %%pyjs
        import { sum } from 'lodash-es';
        const doubled = py.get('data').map((d) => d * 2);
        console.log('total', sum(doubled));
        await new Promise((r) => setTimeout(r, 10));
        doubled
total 12
Out[2]: [ 2, 4, 6 ]

In [3]: import js
        js.doubled.to_py()
Out[3]: [2, 4, 6]
```

## 2. Decisions

| Topic | Decision |
| --- | --- |
| Magic | Configured by `PYJS_MAGIC` (default `%%pyjs`), cell form only. `%%js` and `%%javascript` are unchanged (3.2). |
| Mixing languages in one cell | Not supported. |
| State sharing | Bridged both ways (section 7). |
| `let` / `const` | Persist across cells. Re-declaring across cells is allowed. |
| Last expression | Shown as `execute_result`, except when it ends with `;` or is an assignment. This matches the reference kernel and IPython. |
| Top-level `await` | Supported. |
| Static `import` | Supported. Bare specifiers load from jsDelivr, as in the reference. |
| DOM | None. The code runs in a worker. `%%js` remains the way to run code in the page. |
| Execution engine | A trimmed **port** of the reference `JavaScriptExecutor`, not an npm dependency (5.1). |
| Compatibility | Existing capabilities must not change (section 11). |

## 3. Background and verified constraints

### 3.1 Current execution path

[worker.ts](../../packages/pyodide-kernel/src/worker.ts) `execute()` calls
`PyodideKernel.run(code)` in
[kernel.py](../../packages/pyodide-kernel/py/pyodide-kernel/pyodide_kernel/kernel.py).
`run()` applies these steps in order:

1. the `%pip` lite transform
2. `loadPackagesFromImports`
3. `interpreter.transform_cell`, which is IPython's transformer chain
4. `run_cell_async` or `run_cell`

It then builds the reply from `interpreter._last_traceback`.

`Interpreter` is an IPython `InteractiveShell` whose namespace is `user_ns`. The worker is
an ES module worker, bundled by esbuild into `comlink.worker.js` and
`coincident.worker.js`.

### 3.2 `%%js` already exists

IPython 9 defines `%%js` as an alias of `%%javascript`. It publishes
`application/javascript` output. JupyterLite enables `@jupyterlab/javascript-extension`,
so that output runs in the page, with the DOM. Reusing `%%js` would break existing
notebooks. IPython has no `pyjs` magic.

### 3.3 IPython transforms corrupt JavaScript

IPython's cleanup transforms run on the whole cell before a cell magic sees the body. A
probe against IPython 9.17 showed that lines starting with `...` or `>>>` lose that
prefix, even when indented. `const a = [\n  ...ys\n]` becomes `const a = [\nys\n]`. So a
`%%pyjs` cell must **never** go through `transform_cell`.

### 3.4 Verified IPython behavior used by this design

These were checked with probes against IPython 9.17:

- `run_cell_async(raw_cell=…, transformed_cell=…)` keeps the body byte-for-byte,
  increments the execution count, and records `In`/`Out`.
- A `transformed_cell` of `await get_ipython().run_cell_magic('pyjs_internal', '', body)` works.
  The magic returns a coroutine, IPython awaits it with top-level await, and the awaited
  value goes through the displayhook.
- A result object with `_repr_mimebundle_()` is published with its full bundle
  (`text/plain`, `text/html`, …). Returning `None` publishes nothing.
- An exception with `_render_traceback_()` uses that output as its traceback. The
  existing `Interpreter._showtraceback` then records it in `_last_traceback`, so the
  reply status is `error`.
- `%pyjs` (line form) gives IPython's standard `UsageError`, which suggests `%%pyjs`.

### 3.5 JavaScript scoping

Evaluating each cell separately loses `let`, `const`, and `class` bindings. Module workers
have no shared classic-script scope. Persistence therefore needs a source rewrite. The
reference kernel already has one, and it also supports `await` and `import`.

## 4. Architecture

```text
execute_request
      │
      ▼
PyodideKernel.run(code) ──[not configured magic]──► existing pipeline (unchanged)
      │ [configured magic, default %%pyjs]
      ▼
interpreter.run_cell_async(raw_cell=code,
    transformed_cell="await get_ipython().run_cell_magic('pyjs_internal', args, body)")
      │   IPython: execution count, In/Out/_, displayhook, tracebacks
      ▼
PyjsMagics.pyjs_internal(line, cell) -> coroutine     [Python: pyodide_kernel/pyjs.py]
      │   from _pyodide_kernel_pyjs import runtime    (JS module registered by worker)
      ▼
await runtime.execute(body, options)                  [TS: src/pyjs/runtime.ts]
      ├─ executor.makeAsyncFromCode(body)   parse (meriyah), rewrite, build async fn
      ├─ patch console → Python sys.stdout / sys.stderr (until the cell settles)
      ├─ await asyncFunction.call(globalThis)
      └─ resolve to a plain record {status, mime?, error?}; never rejects across the FFI
```

The split of responsibilities:

- **Python** owns what IPython already does: execution count, history, `Out`/`_`,
  displayhook, error status, `UsageError`.
- **TypeScript** owns parsing, rewriting, evaluation, value formatting, completion, and
  the bridge.

## 5. JavaScript engine

### 5.1 Port, don't depend

Port a trimmed copy of the reference `JavaScriptExecutor` into
`packages/pyodide-kernel/src/pyjs/executor.ts`. Keep its BSD-3-Clause header and add a
comment naming the source repository and commit. Both projects are Jupyter Development
Team, Modified BSD.

Reasons not to add `@jupyterlite/javascript-kernel` as a dependency:

- Its index re-exports the kernel, widgets, comms, and IFrame backends, which would end
  up in the worker bundle.
- It pins `@jupyterlite/services` 0.8, while this repo uses 0.10.
- The fork's `main` is not what is published on npm (0.3.0).

**Keep (port):**

- `makeAsyncFromCode`, `_handleLastStatement`, `_rewriteTopLevelStatements`,
  `_rewriteVariableDeclaration`, `_collectDeclaredIdentifiers`, `_declaredNames`, and
  `_createScopedFunction`
- import rewriting: `_transformImportSource` and its helpers, plus the
  `IMagicImportsConfig` default with `baseUrl: 'https://cdn.jsdelivr.net/'`, auto-`npm/`,
  and `+esm`
- `getMimeBundle` and its helpers, including the custom `_toHtml`, `_toSvg`, `_toPng`,
  `_toJpeg`, `_toMime`, and `inspect` hooks
- `cleanStackTrace`, and `completeRequest` / `completeLine` with their helpers

**Drop:**

- `extractImports`, `generateImportCode`, `registerCode`, and
  `generateCodeFromRegistry` (sketch support, which needs `astring`)
- DOM-element MIME output
- widgets, comms, `display.ts`, `runtime_*`, `startup.ts`, `kernel.ts`
- `inspect` and `isComplete` (out of scope, section 9)

**Parser:** `meriyah` (^4), as in the reference. It is called with `parseScript(code, {
ranges: true, module: true })`, so `import` and `await` parse at top level.

### 5.2 Rewrite semantics (inherited from the reference)

Each cell becomes `Function('return async function() { … }')()` and is called with
`this = globalThis`. Function-constructor code is sloppy-mode, so assignments to
undeclared names create `globalThis` properties.

| Source (top level) | Becomes | Effect |
| --- | --- | --- |
| `let a = 1, b;` / `const c = 2` | `a = 1, b = undefined;` / `c = 2` | Persists on `globalThis`. Re-running resets `b`. |
| `const {d, e: [f]} = o` | `;({d, e: [f]} = o)` | Destructuring persists. |
| `function g() {}` | hoisted factory: `g = __factory()` on the first line | Callable before its definition, and persists. |
| `class K {}` | `K = class K {};` | Persists and can be re-declared. |
| `import x, {y as z} from 'p'` | `const __imp = await import(url); const {default: x, y: z} = __imp;` plus `globalThis` copies | Bindings persist. |
| last `ExpressionStatement` with no `;` and not an assignment | `return <expr>;` | Becomes the result. |

Notes:

- Hoisted code goes on the first line, and edits pad to keep the columns. This keeps cell
  line numbers usable in stack traces.
- **Implementation deviation:** The reference appends the returned last expression as
  wrapper code, which moved runtime-error frames to the wrapper's end in the Pyodide/Node
  smoke test. The port inserts `return <expr>;` at the original expression offset and
  keeps generated import rewrites newline-count-neutral, preserving cell line mapping.
  Imported bindings are copied to `globalThis` immediately after each import so the
  in-place return cannot bypass persistence.
- A leading `;` neutralizes a `"use strict"` directive. Cells always run sloppy at top
  level. Functions may still opt into strict mode.
- Rename the internal identifiers from `__jsKernel*` to `__pyjs*`.

Semantic differences from a real script are inherited and **documented for users**:

1. A `const` can be reassigned.
2. There is no temporal dead zone.
3. Top-level bindings are `globalThis` properties, so Python sees them as `js.<name>`.

### 5.3 Worker-global guard (Pyodide-specific change to the port)

The reference keeps declarations of **non-writable** globals local to the cell and copies
them to `globalThis` afterward. In this kernel, a plain assignment to a writable worker
global would silently break the kernel's transport. For example, `const postMessage = …`
would replace the function comlink/coincident use. So the port changes the rule:

- On the first `%%pyjs` execution, snapshot every property name on `globalThis` and its
  prototype chain, plus `py`.
- A top-level declaration that binds a snapshotted name stays **local to the cell**: the
  declaration is left untouched, with no assignment and no copy to `globalThis`. A
  one-line warning goes to stderr: `pyjs: 'postMessage' shadows a worker global; it is
  local to this cell and not persisted.`
- Names created later by user cells are not snapshotted, so they can be re-declared
  freely.

### 5.4 Execution and output

`PyjsRuntime.execute(body, { lineOffset, executionCount })` returns a Promise that always
**resolves** to one of these records:

- `{ status: 'ok', mime?: IMimeBundle }`. There is no `mime` when there is no return
  value or the value is `undefined`. When the value is a `PyProxy`, the record is
  `{ status: 'ok', pyproxy: value }` instead, so Python can show the real object (for
  example a DataFrame's HTML).
- `{ status: 'error', name, message, traceback: string[] }`. Parse errors give only
  `Name: message (line L, column C)`. Runtime errors use `cleanStackTrace`. In frames,
  line numbers are mapped to **cell** lines using the wrapper's fixed line offset plus
  `lineOffset`. The wrapper offset is measured once, empirically, by evaluating a probe
  that throws, not hard-coded per browser. Non-`Error` throws go through the reference's
  `normalizeError` logic, ported into `executor.ts` or a small `errors.ts`.

**Console capture.** Port `_setupConsoleOverrides` and `_restoreConsoleOverrides` with
these changes:

- The overrides are installed at the start of `execute` and restored in `finally` after
  the cell's Promise settles.
- Output goes through the Python `write(name, text)` callback passed at init. It reaches
  the existing `LiteStream.publish_stream_callback`.
- `log`, `info`, `debug`, `dir`, `table`, and `trace` go to stdout. `warn` and `error` go
  to stderr. Formatting follows the reference `toText`.
- Do **not** override `onerror`.
- Output from callbacks that run after the cell settles goes to the devtools console
  only.

The console is not patched permanently. A permanent patch would capture Pyodide's own
`console.log` messages, such as package-loading notices, inside later **Python** cells.
That would be a behavior change.

### 5.5 Interrupts

A JS loop cannot be interrupted, because Pyodide checks its interrupt buffer only in
Python. The documented recovery is to restart the kernel.

## 6. Python side

### 6.1 Routing in `PyodideKernel.run()`

The only change to `run()` is an early branch. The existing code moves under `else`
unchanged. The payload and status code stay shared.

```python
pyjs_magic = self.interpreter.user_ns.get("PYJS_MAGIC", "%%pyjs")
pyjs_cell = split_pyjs_cell(code, pyjs_magic)
if pyjs_cell is not None:
    self.interpreter.pyjs_line_offset = pyjs_cell.line_offset
    await self.interpreter.run_cell_async(
        raw_cell=code,
        transformed_cell=pyjs_cell.transformed_cell,
        store_history=True,
    )
else:
    ...  # existing lite transform / package loading / transform_cell / run_cell(_async)
```

`split_pyjs_cell(code, magic)` lives in `pyjs.py` and imports nothing from Pyodide.
`Interpreter` initializes the user-namespace variable `PYJS_MAGIC` to `%%pyjs` unless
already set, and the kernel reads it on each run and completion request. Users may
change it in a Python cell; it must start with `%%`, have a name after the prefix, and
contain no whitespace. The registered internal IPython cell magic is `pyjs_internal`; the
public `pyjs` handler remains available for direct invocation with the default name.

- Skip leading blank lines.
- The first non-blank line must match the configured magic exactly, followed by
  optional arguments. This rejects longer prefixes such as `%%pyjsx`.
- The body is all following lines, **verbatim**.
- `line_offset` is the number of raw lines before the body.
- `transformed_cell` is
  `f"await get_ipython().run_cell_magic('pyjs_internal', {args!r}, {body!r})\n"`.

This route skips the `%pip` transform and `loadPackagesFromImports`, which are
Python-only. `litetransform.py` is not changed.

### 6.2 `PyjsMagics` (`pyodide_kernel/pyjs.py`)

The magics class is registered in `Interpreter.__init__` with
`self.register_magics(PyjsMagics)`.

- `pyjs_internal(line, cell)` raises a `UsageError` naming the configured magic if
  `line` is not empty. Otherwise it returns the coroutine `self._run(cell)`.
- If `PYJS_MAGIC` changes, the public `%%pyjs` handler reports the active magic instead
  of running a JavaScript cell under the old name.
- `_run` does the following:
  1. Lazily initializes the runtime on the first call. It imports
     `_pyodide_kernel_pyjs` and calls `runtime.init(user_ns_proxy, write)`. `write`
     writes to `sys.stdout` or `sys.stderr`.
  2. Consumes `shell.pyjs_line_offset`, which defaults to 1.
  3. Awaits `runtime.execute(...)`.
  4. Maps the record. A `mime` bundle is returned as a `JsResult` object whose
     `_repr_mimebundle_` returns the bundle, with `.value` holding the raw value. A
     `pyproxy` is returned as the underlying Python object (`.copy()` then
     `.unwrap()`-equivalent). An error raises a `PyjsError` subclass named after the JS
     error name (one cached class per name), whose `_render_traceback_()` returns the
     traceback lines. No mime and no proxy means it returns `None`.
- The magic is not decorated with `@output_can_be_silenced`. Suppressing with `;` is
  decided in JavaScript, because the trailing `;` belongs to the JS source.
- If the magic is invoked directly with `get_ipython().run_cell_magic('pyjs', …)`
  while using the default name, it returns an awaitable. This is documented.

### 6.3 Completion inside `%%pyjs` cells

In `PyodideKernel.complete(code, cursor_pos)`, if `split_pyjs_cell(code, current_magic)` matches and the
cursor is inside the body, return `runtime.complete(body, cursor_in_body)` with positions
shifted back to cell coordinates. The runtime is initialized lazily if needed. Otherwise,
the existing code path runs unchanged. `inspect` and `is_complete` are unchanged.

## 7. The `py` bridge

`globalThis.py` is installed by `runtime.init`, on the first `%%pyjs` run only. It is
backed by a proxy of `user_ns`, which is the namespace Python cells use.

| API | Behavior |
| --- | --- |
| `py.get(name)` | Converted copy. Primitives become JS values, and `None` becomes `undefined`. `list`, `tuple`, `dict`, and `set` are deep-converted with `toJs({ dict_converter: Object.fromEntries })`. Other objects, including callables, return as live `PyProxy` values. A missing name throws `ReferenceError: Python name 'x' is not defined`. |
| `py.proxy(name)` | Live `PyProxy`, not converted. |
| `py.set(name, value)` | `user_ns[name] = toPy(value)`. Objects, arrays, `Map`, and `Set` become `dict`, `list`, and `set`. A `PyProxy` becomes its Python object. Other values become a `JsProxy`. |
| `py.has(name)`, `py.keys()` | Membership test, and the names that do not start with `_`. |
| `py.display(value)` | Publishes `executor.getMimeBundle(value)` as `display_data`, using Python's `IPython.display.publish_display_data`. |

Python reaching JavaScript uses the existing `import js; js.<name>`, because persisted
bindings are `globalThis` properties.

Proxy lifetime: temporary proxies inside the runtime are destroyed in `finally`. Proxies
returned to user code belong to that code, and Pyodide's `FinalizationRegistry` reclaims
them.

## 8. Files

| File | Change |
| --- | --- |
| `packages/pyodide-kernel/src/pyjs/executor.ts` | **New.** Trimmed port (5.1), with the guard (5.3) and renamed internals. |
| `packages/pyodide-kernel/src/pyjs/runtime.ts` | **New.** `PyjsRuntime`: `init`, `execute`, `complete`, the console capture, the `py` bridge, and the record mapping. |
| `packages/pyodide-kernel/src/worker.ts` | In `initialize()`, after `initRuntime`: `this._pyodide.registerJsModule('_pyodide_kernel_pyjs', { runtime: new PyjsRuntime(this._pyodide) })`. Constructing it must not touch globals. |
| `packages/pyodide-kernel/package.json` | Add `meriyah` (^4) to `dependencies`. esbuild bundles it into both workers. |
| `packages/pyodide-kernel/py/pyodide-kernel/pyodide_kernel/pyjs.py` | **New.** `split_pyjs_cell`, `PyjsMagics`, `JsResult`, `PyjsError`. |
| `packages/pyodide-kernel/py/pyodide-kernel/pyodide_kernel/kernel.py` | Branches in `run()` (6.1) and `complete()` (6.3). |
| `packages/pyodide-kernel/py/pyodide-kernel/pyodide_kernel/interpreter.py` | Register `PyjsMagics`, and set `pyjs_line_offset = 1` in `__init__`. |
| `ui-tests/tests/pyjs.spec.ts` | **New.** Galata tests (section 12). |
| `README.md` | A "JavaScript cells (`%%pyjs`)" section: usage, `py` API, imports and network, and the semantic differences (5.2), limitations (section 9), and interrupts (5.5). |
| `CHANGELOG.md` | Entry. |

Unchanged: `litetransform.py`, `display.py`, `kernel.ts`, the extension package, and the
message protocol.

## 9. Out of scope

- The `%pyjs` line magic, and mixing Python and JavaScript in one cell.
- DOM access. Use `%%js`.
- JavaScript `inspect` (Shift+Tab) and `is_complete`.
- Widgets, comms, and the reference's `Jupyter` and `display` globals. `py.display`
  covers rich output.
- A setting for the import CDN. The jsDelivr default is fixed in v1.
- Routing output from callbacks that run after the cell settles.
- Lazy-loading the parser through code splitting.

## 10. Size impact

`meriyah` minified is about **137 KB, or 42 KB gzipped**. The ported executor adds a few
more KB. This goes into each of the two worker bundles, and every kernel start pays it.
Code splitting is a possible later optimization.

## 11. Compatibility guarantees

| Existing capability | Effect |
| --- | --- |
| Python cells, `%pip`, package auto-loading, other magics | None. The new predicate is false for them, and the `else` branch is today's code. |
| Python completion | None outside `%%pyjs` cells. |
| `%%js` / `%%javascript` | None. These are IPython built-ins and are not overridden. |
| Execution count, `In`/`Out`, `_`, error replies | Same mechanisms. `%%pyjs` uses IPython's own path. |
| Worker globals and console | Untouched until the first `%%pyjs` cell. After that, `globalThis.py` and the user's bindings exist. The console is patched only while a `%%pyjs` cell runs. Worker globals are never overwritten by declarations. |
| Python namespace | Changed only by `py.set`. |
| JavaScript magic header | Defaults to `%%pyjs`; changing `PYJS_MAGIC` changes the active header. The old `%%pyjs` handler advises using the configured name. |
| Bundle size | Grows (section 10). |

## 12. Testing

Galata tests go in `ui-tests/tests/pyjs.spec.ts`, following the patterns in
`general.spec.ts`:

1. `1 + 1` shows `2`. `1 + 1;` shows nothing. `x = 5` shows nothing.
2. Persistence: `const a = 1; let b; class K {}; function f() { return a }`, then in a
   later cell `new K(); f() + 1` shows `2`. Re-running the first cell succeeds.
3. Line-start spread `[\n  ...[1, 2]\n]` evaluates correctly. This is the regression test
   for 3.3.
4. Top-level `await new Promise((r) => setTimeout(() => r(7), 10))` shows `7`.
5. Bridge: a Python `data = [1, 2]`, then JS `py.get('data').length` shows `2` and
   `py.set('y', {k: 1})` runs. Then Python `y == {'k': 1}` and `js.a == 1` are both
   `True`.
6. `console.log('hi')` goes to stdout and `console.error('bad')` to stderr.
   `py.display({_toHtml: () => '<b>B</b>'})` renders HTML.
7. Errors:
   - `null.x` gives an error output with `TypeError` and a cell line number.
   - A syntax error shows its line and column.
   - `const postMessage = 1; postMessage` shows `1` with the shadow warning, and the
     kernel still runs a later Python cell.
8. Non-regression: `print('ok')`, a `%pip install` cell, and a `%%js` cell all behave as
   before.

Static `import` from the CDN is not covered by CI, because it needs network access.
Cover it manually.

During development, also smoke-test in Node with the `pyodide` devDependency, outside the
repo. Load the built wheel and run the magic flows. This gives fast feedback before the
Galata run.

## 13. Implementation order

1. Port `executor.ts` (5.1, 5.2, 5.3) and build `runtime.ts` (5.4, section 7). Register
   it in `worker.ts`. Add `meriyah`.
2. Add `pyjs.py`, the `run()` branch, and the magic registration (6.1, 6.2).
3. Add the completion branch (6.3).
4. Add the tests (section 12), README, and CHANGELOG.
