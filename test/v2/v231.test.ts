import { test, expect } from 'bun:test';
import { mergeEdits, reconcileDetailed, rowProps } from '../../src/public.ts';
import { rowsPlan } from './v24.test.ts';
test('order decisions are shared while defaults differ', async () => {
  const p = await rowsPlan();
  const state = (s: string) => ({
    revision: '1',
    entries: [...s].map((value) => ({ key: rowProps(p.fields, [], 'items', value).identity.name, value })),
  });
  const a = state('ABC'),
    b = state('BAC'),
    c = state('BCA');
  expect(mergeEdits(a, b, c).entries).toEqual(b.entries);
  const r = reconcileDetailed(p, a, b, c);
  if (r.kind !== 'conflict') throw Error(r.kind);
  expect(r.preview.entries).toEqual(c.entries);
  expect(r.details).toEqual([
    { key: 'items#order', address: [{ field: 'items' }], kind: 'row-order', choices: ['local', 'remote'] },
  ]);
});
