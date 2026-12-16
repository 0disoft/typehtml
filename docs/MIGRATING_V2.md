# TypeHTML v2

Use `@0disoft/typehtml/v2` or the `v2` namespace of the root or Fetch entry.
The root now exports v2 directly. Move v1 root imports to `@0disoft/typehtml/v1` before upgrading. Regenerate older TypeScript artifacts with the matching CLI. Use --profile v2 for new projects. Older starter profiles retain their v1 imports.
A v2 router only accepts versioned v2 targets. Keep old routes alive until
open pages and pending operations have drained.

## Compile and submit

```ts
import { defineForm, formProps, actionInput, createRouter } from '@0disoft/typehtml/v2';

const graph = await defineForm({
  format: 'typehtml-form/3', id: 'purchase',
  fields: { qty: { type: 'integer', minimum: 1, required: true } },
  actions: { send: { path: '/purchase', output: 'opaque' } },
});
const props = formProps(graph.plans.send!);
```

Use the returned method, action and enctype on the form. Include a hidden
`_bc_csrf` input and a control named `qty`. Map the generated path, including
its digest, to the handler. Use `submitterProps` for secondary actions.
A submitter does not disable unrelated controls. Submit only fields in that
action's projection, for example with separate native forms.

```ts
const handler = createRouter(graph, {
  allowedOrigins: ['https://app.example'],
  authenticate: request => sessions.lookup(request),
  csrfToken: ({ principal }) => sessions.csrf(principal),
  authorize: ctx => purchases.canCreate(ctx.principal),
  execute: ctx => purchases.create(ctx.principal, actionInput(graph, 'send', ctx).qty),
  success: () => ({ location: '/purchases' }),
});
```

Supply your own sessions, persistence, authorization and invalid HTML renderer.
Native success uses a 303. The browser, React and Svelte entries export
`v2.submit(target, body)` and `v2.readResult` for structured 200 and 422 results.
Pass a public `browserTarget(graph, 'send')` to the client. Send URLSearchParams
for text or FormData for multipart. Keep the original controls on errors and
map issues through `controlName`. File bytes and raw input are never echoed.
The router does not retry any operation.

## Migrate

```sh
typehtml migrate v2 --from old.json --check
typehtml migrate v2 --from old.json --plan
typehtml migrate v2 --from old.json --write --to new.json
typehtml migrate v2 --from old.json --verify --to new.json
typehtml generate v2 --contract new.json --to projection.json
typehtml generate v2 --contract new.json --to projection.json --check
typehtml doctor v2 --contract new.json --html rendered.html
```

Supported inputs are form/1, wire-form/1 and form/2 JSON. Add `--typescript`
for a single literal const declaration using defineForm, defineWireForm or
defineFormContract with an optional named package import. The converter
does not evaluate application code. Manually migrate expressions, computed
properties, external schemas and compound fixed names. Verification compares
converted definitions. Re-run submission scenarios independently. Keep a
copy of the old source, handlers, client bundle and evidence for rollback.
Set the initial target explicitly to the former primary action.

## Input and state

- An action may supply `input` (top-level names) or its own complete `fields`.
  Use `from` with an authenticated `previous` hook for steps. The host checks
  the transition again atomically with the write.
- Collections declare `type: 'collection'`, a required string `key` member,
  `maxItems`, and child fields. Use `rowProps(fields, [], 'items', key)`
  and render its hidden identity. Nest with the returned fields and address.
  The first occurrence determines row order. Row keys carry no authority.
  Maximum depth is eight row levels, with 4,096 declaration nodes per field
  set and 32,768 visited nodes per decode. Configure transport limits separately.
- Files use `type: 'file'`. Declare multipart limits and provide a temporary
  upload store. Entries expire after the handler. Group options include
  rowFiles, rowBytes, maxFiles and maxBytes. Store durable copies inside execute.
- Set `binding` to a versioned key in validators for Standard Schema v1.
  Transformed values are unknown to static analysis. Use versioned names for
  rules and bindings whenever their implementation changes.
- For text patches send `_bc_revision` and `_bc_patch` containing an ordered JSON
  array, plus the protocol controls. Example patch
  `[{"op":"set","name":"qty","values":["2"]}]`. Also supported are unset,
  insert (collection name, row, values map, optional before), remove and move.
  The host snapshot returns the current authorized revision and business entries.
  Enforce compare-and-swap inside execute. Use `mergeEdits` on text snapshots
  and resolve conflicts before another save. Never treat a client revision as proof.
- Only set snapshot.validatedDigest for a previously validated snapshot under
  the exact plan digest. Rule dependency lists name top-level fields. An empty
  list runs every time. Full wire decoding still runs. External validators
  disable selective rule reuse.
- With requestKey enabled supply `_bc_request`, a durable atomic receipt store
  and principalScope. Multipart additionally requires a deterministic identify
  hook. Use the same scope and store with legacyNamespace for migrated v1
  contract actions. Unrecognized receipts require review. Do not switch
  namespaces while pending keys remain. Keep old tombstones through rollback.
  Cross-contract replay requires a reviewed compatibility entry keyed by the
  prior action digest. Reuse requires the same output digest. Converters must
  be pure. A stale snapshot may return 409 before receipt lookup.

## Verify and release

```sh
typehtml contract impact --from old-v2.json --to new-v2.json --consumers consumers.json
typehtml verify v2 --config checks.json --environment local --checkpoint first.json
typehtml verify v2 --config checks.json --environment local --previous first.json --checkpoint second.json
typehtml verify release --baseline old-v2.json --candidate new-v2.json --evidence observations.json --enforce
```

Consumer records have id, action, kind (template, scenario, evidence, output
or receipt) and optional node paths such as `items[].qty`. Review route
changes even for compatible edits. Verify/6 uses inline projects.

```json
{
  "format": "typehtml-verify/6",
  "projects": [{
    "id": "purchase",
    "definition": {
      "format": "typehtml-form/3",
      "id": "purchase",
      "fields": {"qty":{"type":"integer","required":true}},
      "actions": {"save":{"path":"/save","output":"opaque"}}
    },
    "checks": [
      {"kind":"scenario","action":"save","id":"required","entries":[],"issues":["REQUIRED"]},
      {"kind":"evidence","action":"save","id":"qty","node":"qty","expected":{"type":"integer","required":true}}
    ]
  }]
}
```

Template fixtures use html for one action. Output fixtures use value with a
declared object schema. Scenario fixtures test decoded text entries only.
Cache files are trusted local data. Omit --previous for a cold check.
The v2 Doctor reports native control coverage. It does not run scripts,
authenticate requests, or prove that a transaction committed.

Use `observe` with isolated fixtures for each client/server/action combination.
Store the resulting array for --evidence. Include receipt checks for keyed
actions. The release command compares the declared versioned routes and
trusted observations. It does not contact a deployment. Without --enforce
the report is advisory. Enforced exit codes are 0 ready, 3 insufficient
evidence, 2 blocked or restricted. Review forward and rollback separately.
Serve both handlers for staged rollout and preserve both receipt histories.
See examples/purchase-v2.ts in the repository for an in-process replay.

## Typed action handlers and progressive enhancement

Use `defineActions(graph, guards, handlers)` for per-action authorize,
execute and success callbacks. The keys follow the declared actions.
Pass Standard Schema validators by binding ID in guards.validators for
transformed input inference. Keep the original createRouter API for shared
handlers. Example for a form with a send action and a required integer qty:

```ts
const handle = defineActions(graph, guards, {
  send: {
    authorize: ctx => canBuy(ctx.principal),
    execute: ctx => saveQuantity(ctx.input.qty),
    success: () => ({ location: '/received' }),
  },
});
```

From the browser, React or Svelte entry use the shared `v2` namespace.
Pass the public target made on the server using browserTarget(graph, 'send').

```ts
const controller = v2.enhanceForm(form, {
  actions: [target],
  onInvalid: issues => renderSummary(issues),
  onError: error => showFailure(error),
});
```

The first argument to onInvalid contains issues for unchanged values plus
form errors. The second argument carries the original result. Native controls
retain their current values. The helper marks affected controls aria-invalid,
handles cancellation via controller.cancel(), and follows success unless
onSuccess is provided. Call controller.dispose() at unmount. Keep native
method, action, encoding and submitters for fallback.

## Editor and isolated verification

Use `typehtml lsp --config purchase.v2.json` with a form/3 declaration or
generated form-check/3 projection. The .v2.json suffix selects the v2
server. For VS Code set typehtml.doctorConfig to that file and enable
typehtml.liveHtml in a trusted workspace. The server analyzes open HTML
buffers. Nested completion names describe the declaration. Use concrete
row keys for submission. Doctor findings are advisory and separate from
blocking problems.

Use verify v2 with --jobs 4 for independent checks. The default is one.
Check statuses are passed, failed, incomplete, unsupported and error.
Unsuccessful checks still appear in failed for older consumers.
Keep scenario for plain wire checks. Use request to exercise an isolated
handler with a synthetic principal, CSRF token, upload store and execution
counter. Example checks for an action with output opaque:

```json
{"id":"valid","action":"save","kind":"request","entries":[{"key":"qty","value":"2"}],"expect":{"status":200,"kind":"json","executions":1,"cleanup":true}}
```

Supply output for object schemas, files as field/name/text records, or
snapshot, revision and changes for a patch. Compare structured issues by
address and code. Use inspectV2Workspace from the doctor entry with a
fourth argument containing trusted validators and rules where needed.
Only provide the fifth argument's deterministic map for pure implementations
whose version IDs change with every relevant behavior or dependency.
Keep stateful checks serial. Imported application code never runs from a
JSON fixture. Runtime probes are isolated tests, not production assertions.

## Receipt inspection and deployment

Call verifyReceiptStore only on a disposable adapter. It writes synthetic
claims and exercises a real keyed handler. Node and Fetch can supply any
atomic IdempotencyStore implementation. Bun can use SqliteIdempotencyStore.
For a read-only inventory use:

```sh
typehtml receipts inspect --contract purchase.json --metadata redacted.json
typehtml receipts inspect --contract purchase.json --adapter ./trusted-reader.mjs
typehtml contract impact --from old.json --to new.json --workspace checks.json --directional
```

Metadata is an array of ReceiptMetadata records. A trusted module may
instead export readReceiptMetadata(formId) returning an iterable or async
iterable. For Bun, wrap readReceiptMetadata(databaseFilename) from the
sqlite/idempotency entry. The inspector never runs result converters.
Treat conversion counts as review candidates. Keep old keys blocked until
their state is resolved. Directional input compatibility and live route
availability are independent.

Supply a deployment inventory with environment, baseline and candidate
(each with build and routes containing the exact generated paths served),
and scenarios mapping every action ID to a nonempty array of fixture IDs.
Use a separate inventory per deployment environment. Example commands:

```sh
typehtml verify release --baseline old.json --candidate new.json --deployment routes.json --probe ./trusted-fixtures.mjs --save observations.json
typehtml verify release --baseline old.json --candidate new.json --deployment routes.json --evidence observations.json --format html --enforce
```

Adapter and probe modules run as trusted local code. Use isolated targets
and synthetic data only. The fixture(context) export receives client and
server graphs, clientBuild, serverBuild, environment, action and scenario.
It returns origin, send(target) yielding a structured Response, check(result)
and, for keyed actions, receipts() validating the replay. The host may use
an in-process handler or capture responses from a browser. Receipts and
evidence must be freshly checked for every required build pair. The CLI
does not discover deployed routes, contact a production service by itself,
or execute a deployment. Advisory JSON is the default. Text and HTML
include remediation for restricted or missing observations.
