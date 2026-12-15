# TypeHTML v2

Use `@0disoft/typehtml/v2` or the `v2` namespace of the root or Fetch entry.
The root now exports v2 directly. Move v1 root imports to `@0disoft/typehtml/v1` before upgrading. Regenerate older TypeScript artifacts with the matching CLI. Existing starters still use v1.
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
