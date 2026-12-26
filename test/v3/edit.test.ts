import { test, expect } from 'bun:test';
import { defineForm as legacy } from '../../src/v2/graph.ts';
import { defineForm } from '../../src/v3/graph.ts';
import { migrateV2, snapshotConverter } from '../../src/v3/migration.ts';
import { createEditSession, applyPatch } from '../../src/v3/edit.ts';
import { snapshot } from '../../src/v3/protocol.ts';
test('v2 baseline migration preserves nested row order, repeated values and dependency IDs', async () => {
  const id = { type: 'string', required: true } as const;
  const old = await legacy({
    format: 'typehtml-form/3',
    id: 'orders',
    fields: {
      rows: {
        type: 'collection',
        key: 'id',
        maxItems: 4,
        fields: {
          id,
          lines: {
            type: 'collection',
            key: 'id',
            maxItems: 3,
            fields: { id, tags: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
    },
    actions: {
      save: {
        path: '/s',
        patch: true,
        input: ['rows'],
        rules: { check: ['rows[].lines[].tags', 'rows#order'] },
        output: 'opaque',
      },
    },
  });
  const migration = await migrateV2(old, '1', '1');
  const graph = await defineForm(migration.definition);
  const bridge = await snapshotConverter(old, graph, 'save');
  const data = {
    revision: 'one',
    entries: [
      { key: 'rows{Qg}.id', value: 'B' },
      { key: 'rows{QQ}.id', value: 'A' },
      { key: 'rows{QQ}.lines{WA}.id', value: 'X' },
      ...['two', 'one', 'two'].map((value) => ({ key: 'rows{QQ}.lines{WA}.tags', value })),
    ],
  };
  expect(() => bridge.importSnapshot(data, '')).toThrow();
  expect(migration.sourcePlans.save).toBe(old.plans.save!.digest);
  expect(() => bridge.importSnapshot(data, migration.sourceDigest)).toThrow('archived v2 plan digest');
  await expect(migrateV2(graph.wire, '1', '1')).rejects.toThrow('typehtml/v2');
  const initial = bridge.importSnapshot(data, old.plans.save!.digest);
  expect(bridge.exportSnapshot(initial)).toEqual(data);
  const plan = graph.plans.save!;
  const edit = createEditSession(plan, initial);
  edit.move(migration.ids['shared/rows']!, 'A', 'B');
  const prepared = edit.prepare({ csrfToken: 'test' });
  if (prepared.kind !== 'patch') throw Error(prepared.kind);
  expect(prepared.bytes).toBe(
    new URLSearchParams({ _bc_csrf: 'test', _bc_revision: 'one', _bc_patch: JSON.stringify(prepared.patch) }).toString()
      .length,
  );
  const next = applyPatch(plan, initial, prepared.patch);
  expect(bridge.exportSnapshot(next).entries[0]?.value).toBe('A');
  expect(() => applyPatch(plan, initial, { ...prepared.patch, formId: 'wrong' })).toThrow();
  expect(() => edit.commit({ ...next, actionId: 'wrong' })).toThrow();
  edit.commit(snapshot(plan, 'two', next.entries));
  expect(edit.getSnapshot().draft.revision).toBe('two');
});
