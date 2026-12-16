import { test, expect } from 'bun:test';
import { defineForm, diffSnapshots, reconcileSnapshots, applyPatch, rowProps } from '../../src/public.ts';
import { base } from './core.test.ts';
export const rowsPlan = async () =>
  (
    await defineForm({
      ...base,
      fields: {
        items: {
          type: 'collection',
          key: 'id',
          maxItems: 5000,
          fields: { id: { type: 'string', required: true }, ...base.fields },
        },
      },
      actions: { save: { ...base.actions.save, patch: true, limits: { maxEntries: 11000 } } },
    })
  ).plans.save!;
test('row deltas round trip and delete/edit conflicts require resolution', async () => {
  const p = await rowsPlan();
  const state = (ids: string, qty = '2', revision = '1') => ({
    revision,
    entries: [...ids].flatMap((id) => {
      const f = rowProps(p.fields, [], 'items', id);
      return [
        { key: f.identity.name, value: id },
        { key: f.name('qty'), value: qty },
      ];
    }),
  });
  const a = state('abc');
  for (const ids of ['', 'acb', 'bacd', 'dab', 'ade', 'cab', 'cbax']) {
    const b = state(ids, '3');
    const patch = diffSnapshots(p, a, b);
    if (patch.kind !== 'patch') throw Error(patch.kind);
    expect(applyPatch(p, a, '1', patch.changes)).toEqual(b.entries);
  }
  const server = state('bc', '2', '2');
  const conflict = reconcileSnapshots(p, a, state('abc', '3'), server);
  if (conflict.kind !== 'conflict') throw Error(conflict.kind);
  expect(conflict.conflicts).toEqual(['items{YQ}']);
  const done = reconcileSnapshots(p, a, state('abc', '3'), server, { 'items{YQ}': 'remote' });
  if (done.kind !== 'resolved') throw Error(done.kind);
  expect(done.preview).toEqual(state('bc', '3', '2'));
});
