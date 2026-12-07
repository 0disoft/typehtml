import { expect, test } from 'bun:test';
import { z } from 'zod';
import { createSchemaFormHandler, defineNativeFormView, defineSchemaForm } from '../../src/index.ts';

const origin = 'https://forms.test';
const define = (id: string, path: string) => defineSchemaForm({
  id, path, fields: { name: { type: 'string', required: true } }, protocol: { requestKey: 'required' },
  input: z.object({ name: z.string().trim().min(1, 'Enter a name') }), output: z.string(),
});

test('shares the initial layout and preserves the primary target, focus, and request key on a secondary 422', async () => {
  const primary = define('profile.save', '/save');
  const secondary = define('profile.preview', '/preview');
  const presentation = { name: { id: 'shared-name', label: 'Display name' } };
  const view = defineNativeFormView(primary, {
    fields: presentation, submitLabel: 'Save', summaryAutofocus: true,
    additionalActions: [{ form: secondary, label: 'Preview' }],
    document: (markup, { mode }) => `<main data-mode="${mode}">${markup}</main>`,
  });
  presentation.name.label = 'Changed later';
  const requestKey = 'request-key-fixture-1';
  const hooks = {
    allowedOrigins: [origin], authenticate: () => ({ id: 'user' }), csrfToken: () => 'fixture-csrf',
    authorize: () => true, execute: () => 'updated', project: (value: string) => value, success: () => ({ location: '/done' }),
  };
  const handler = createSchemaFormHandler(secondary, { ...hooks, errors: { view } });
  const submit = (name: string) => new Request(origin + '/preview', {
    method: 'POST', headers: { origin },
    body: new URLSearchParams({ name, _bc_csrf: 'fixture-csrf', _bc_request: requestKey }),
  });
  const initial = view.render('fixture-csrf', { requestKey });
  const invalid = await handler(submit('   '));
  expect(invalid.status).toBe(422);
  const markup = await invalid.text();
  for (const screen of [initial, markup]) {
    expect(screen).toContain('action="/save"');
    expect(screen).toContain('<button type="submit">Save</button><button type="submit" formaction="/preview"');
    expect(screen).toContain('<label for="shared-name">Display name</label>');
    expect(screen).toContain(`name="_bc_request" value="${requestKey}"`);
  }
  expect(markup).toContain('data-mode="invalid"');
  expect(markup).toContain('autofocus');
  expect(markup).toContain('href="#shared-name"');
  expect(markup).toContain('value="   "');
  expect((await handler(submit('Ada'))).status).toBe(303);

  expect(() => createSchemaFormHandler(define('other', '/other'), { ...hooks, errors: { view } })).toThrow('not declared');
  const custom = createSchemaFormHandler(secondary, { ...hooks, errors: { view }, invalid: () => 'Custom response' });
  expect(await (await custom(submit('   '))).text()).toBe('Custom response');
});
