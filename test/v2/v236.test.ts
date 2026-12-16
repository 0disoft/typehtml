import { test, expect } from 'bun:test';
import { HtmlIndex, renameField } from '../../src/v2/html-index.ts';
import { defineForm } from '../../src/public.ts';
import { base } from './core.test.ts';
test('rename previews contract, rule, input projection, name and digest edits', async () => {
  const data = {
    ...base,
    actions: { save: { ...base.actions.save, input: ['qty'], rules: { count: ['qty'] } } },
  } as const;
  const graph = await defineForm(data),
    index = new HtmlIndex(graph);
  index.set('a', '<form method=post action="' + graph.plans.save!.url + '"><input name=qty></form>');
  index.set(
    'other',
    '<form method=post action="https://example.org' + graph.plans.save!.url + '"><input name=qty></form>',
  );
  const result = await renameField(graph, JSON.stringify(data), 'contract', index, index.controls('a')[0]!, 'amount');
  expect(result?.changes.other).toBeUndefined();
  expect(result?.changes.contract?.map((e) => e.newText)).toEqual(['"amount"', '"amount"', '"amount"']);
  expect(result?.changes.a?.[0]?.newText).toBe('amount');
  expect(result?.changes.a?.[1]?.newText).not.toBe(graph.plans.save!.url);
});
