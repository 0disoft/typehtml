# TypeHTML 3.0 migration and rollback

The package root, /v3 and the v3 namespace compile typehtml-form/4. Use /v3/browser for the browser subset. Existing v2 applications must import their form APIs from @0disoft/typehtml/v2. Keep shared utilities such as escapeHtml and createTemporaryUploadStore at the root. The /v1 entry and root defineWireForm remain available. The v2 starter still generates v2 forms.

## Freeze the source

Keep the exact v2 JSON, package lock, routers, operation store and draft metadata. Run once against that trusted declaration.

```sh
typehtml migrate v3 --from old.json --execution-version 1 --validation-version 1 --to form.json
typehtml impact v3 --from form.json --to next.json
typehtml doctor v3 --contract form.json --html rendered.html
typehtml manifest v3 --contract form.json --build app-1 --to expected.json
typehtml manifest v3 --contract form.json --build app-1 --inventory observed.json --enforce
```

Save the migration stdout, including the source digest and ID map. The first command allocates IDs for this baseline only. Review past name reuse and versions manually. Commit the mapping and declaration together. Do not regenerate IDs after changes. Use a new ID when a field changes meaning. Retire deleted IDs including descendants in retired. Pass the previous compiled graph to defineForm(next, previous) or run impact against the last release in CI. A single declaration cannot prove history.

## Bind and submit

```ts
import { defineForm, bindFields, formProps } from '@0disoft/typehtml';
const graph = await defineForm({
  format: 'typehtml-form/4', id: 'purchase', retired: [],
  fields: { f17: { name: 'qty', type: 'integer', required: true } },
  actions: { save: { path: '/save', executionVersion: '1', output: 'opaque' } },
});
const form = formProps(graph.plans.save!);
const control = bindFields(graph, 'save').qty.props();
```

Use form.action and the generated name f17. Keep normal CSRF, revision and request key controls as required by the action. Standard POST uses 303 or 422. For enhanced requests use browserTarget and submit with application/vnd.typehtml.submission-v4+json responses. Never route v2 HTML to a v3 plan. Keep the original endpoints until existing pages drain.

Use IDs for input projections, collection key references, rules and addresses such as fItems{QQ}.f17. IDs are unique throughout a form, with separate owners for shared fields and action-local fields. Application names are unique among siblings. Handlers defined with defineActions see ctx.input.qty. External validators consume application names and must be updated with the application. Bump validationVersion for changed validator or rule behavior and executionVersion for changed business semantics. A pure alias rename preserves the plan digest. The definition digest includes aliases.

## Drafts and rollback

```ts
import { snapshotConverter } from '@0disoft/typehtml';
// oldGraph and graph describe the frozen baseline and its generated v3 form.
const bridge = await snapshotConverter(oldGraph, graph, 'save');
const current = bridge.importSnapshot(savedDraft, storedSourcePlanDigest);
const original = bridge.exportSnapshot(current);
```

Require trusted source metadata matching oldGraph.plans.save.digest. Never guess the origin from field names. The bridge supports matching generated text plans, including nested rows. Preserve unknown, manually remapped or irreversible data and uploaded files separately. Use snapshot(plan, revision, entries) for new drafts. Send JSON.stringify(result.patch) in _bc_patch when inspectPatch or session.prepare returns kind patch. Keep _bc_revision equal to the base revision. Only trusted server snapshots validated under the current plan may carry validatedVersion equal to plan.validationDigest.

## Release and recovery

Compare a live typehtml-manifest/2 inventory with buildManifest. Require all features, action metadata and routes. Collect new typehtml-evidence/2 records and typehtml-verify-checkpoint/3 checks. Retain older evidence for audit. Never relabel it.

Keep form ID, action ID, principalScope, legacyNamespace setting and durable receipt store identical across versions. A v2 key can conflict on v3 and must be resolved through the original handler. Do not generate replacement keys on conflict. If the versions cannot share reservations, drain and direct keyed operations to one version only. For rollback restore the locked v2 application and original routes, export only reversible drafts, and retain v3 IDs, receipts, pending operations and unmatched drafts until reconciled.

## Rename application properties in 3.1

Prepare changes.json as a list of reviewed IDs and aliases. For example, swap two siblings in one step.

```json
[
  {"id":"f17","from":"qty","to":"count"},
  {"id":"f18","from":"count","to":"qty"}
]
```

```sh
typehtml rename v3 --contract purchase.v3.json --changes changes.json --to history.json
typehtml rename v3 --contract purchase.v3.json --apply history.json --to next.v3.json
typehtml impact v3 --from purchase.v3.json --to next.v3.json
typehtml rename v3 --contract next.v3.json --reverse history.json --to restored.v3.json
```

The first command prints a preview and optionally saves only the typehtml-rename/1 mapping with its form ID and definition digests. Review and version it alongside the contract. Output files must be new. Apply checks both digests. Reverse requires the exact resulting definition. Review intervening edits separately.

In code use const { history } = await previewRename(graph, changes), then await applyRename(graph, history). Pass true as the third argument for rollback. The compiler checks the final set of sibling names together, including action fields and nested collections. The ID-based wire definition, dependencies, row keys, validation digests and URLs must remain equal. A retired ID replaced by a new ID of the same name in the same scope appears under replaced in compareForms. Such replacements require a separate contract change.

Update handlers, externally bound validators and generated application types together. Dynamic references remain unverified. Swapping two same-typed names can still typecheck with the wrong application semantics. Test the resulting values and revert application changes together with the mapping if needed.

## Merge drafts across definitions in 3.2

Keep a trusted archive of the original compiled declarations or their source JSON. At save time call captureDraft(graph, snapshot). Store the returned typehtml-draft/1 separately from the declaration. It records the definition digest as well as the snapshot's action, transport digest and revision. Recompile archived declarations with defineForm when loading. For v3.0 snapshots use the known original graph. Never infer provenance from a field name or an unchanged action URL.

```ts
import { captureDraft, reconcileVersions, resumeDraft } from '@0disoft/typehtml';

// original and edited share a data revision. Each snapshot belongs to its own graph.
const base = { graph: originalGraph, draft: captureDraft(originalGraph, original) };
const local = { graph: editGraph, draft: captureDraft(editGraph, edited) };
const remote = { graph: currentGraph, draft: captureDraft(currentGraph, latest) };
const result = reconcileVersions(base, local, remote);
if (result.kind === 'resolved') {
  const session = resumeDraft(currentGraph, result);
  const submission = session.prepare({ csrfToken });
  // Send only a patch result. Keep the server revision and normal CSRF and request key controls.
} else if (result.kind === 'conflict') {
  console.log(result.details.map(detail => [detail.key, detail.kind, detail.choices]));
} else {
  console.log(result.reason);
}
```

For a reviewed alias change, await renameDraft(local, history) to produce a new source. Pass true as a third argument to undo that rename. If qty moves from f17 to the alias amount and a new f18 takes the label qty, past edits stay with f17. The current value of f18 is independent.

- Sources must be valid, text-only patch snapshots. A wrong definition, foreign form or action, invalid source data or mismatched base revision throws. Preserve incomplete form text separately. A submitted edit still in flight must use its submitted snapshot as the ancestor when merging edits made during the request.
- Rerun reconcileVersions with the same inputs and a fourth argument mapping conflict keys to choices. Accumulate choices across rounds. A normal value or order conflict accepts local or remote. A schema conflict such as schema:f17 accepts only remote to explicitly set aside the incompatible edit. Alternatively review the original entries and manually re-enter the intended values in the new contract. A collection identity change covers its entire subtree.
- Keep originals, converted snapshots when available, omittedIds, decisions and conflict details separately. The library performs no storage writes. Keep choices tied to the exact three inputs. Never submit a conflict preview. The result may be invalid under tighter constraints or patch limits. Only a resolved result has a draft ready for the current graph.
- The browser checks field constraints and patch structure. The server remains responsible for application validators, rules, authorization and current revision. Validation stamps are not copied. On a stale response, fetch fresh data and reconcile again. For rollback reopen the originals with the archived graphs and keep any new draft as a separate export. Reverting code does not undo writes.
