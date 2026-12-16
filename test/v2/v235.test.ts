import { test, expect } from 'bun:test';
import { bindIssues, issueMessages, selectEdit, defineForm, createEditSession } from '../../src/public.ts';
import { base } from './core.test.ts';
test('localized row and field bindings include descendants only on request', () => {
  const row = [{ field: 'items' }, { row: 'A' }];
  const errors = bindIssues(
    [{ address: [...row, { field: 'qty' }], code: 'MIN' }],
    issueMessages({ MIN: '최소' }),
    'f',
  );
  expect(errors.at(row).errors).toEqual([]);
  expect(errors.at(row, true).props['aria-describedby']).toBe('f-0');
  expect(errors.list[0]?.message).toBe('최소');
});
test('dirty selector skips unrelated updates', async () => {
  const p = (await defineForm({ ...base, actions: { save: { ...base.actions.save, patch: true } } })).plans.save!;
  const s = createEditSession(p, { revision: '1', entries: [] });
  let calls = 0;
  const stop = selectEdit(s, (state) => state.dirty).subscribe(() => calls++);
  s.set('qty', '1');
  s.set('qty', '2');
  expect(calls).toBe(1);
  stop();
  s.undo();
  s.undo();
  expect(calls).toBe(1);
});
