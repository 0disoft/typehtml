import { test, expect } from 'bun:test';
import { sourceIndex, indexControls, definitionPath } from '../../src/v2/editor-index.ts';
import { defineForm } from '../../src/public.ts';
import { base } from './core.test.ts';
test('same spelling, distinct action field origins', async () => {
  const d = {
    ...base,
    actions: { ...base.actions, other: { ...base.actions.save, path: '/other', fields: base.fields } },
  };
  const g = await defineForm(d);
  const source = JSON.stringify(d);
  const [a, b] = indexControls(
    g,
    [g.plans.save!,g.plans.other!]
      .map((p) => '<form method="post" action="' + p.url + '"><input name="qty"></form>')
      .join(''),
  );
  const at = (c: NonNullable<typeof a>) =>
    sourceIndex(source).get(definitionPath(source, c.plans[0]!, c.key))?.start.character;
  expect(at(a!)).toBe(source.indexOf('"qty"'));
  expect(at(b!)).toBe(source.lastIndexOf('"qty"'));
});
