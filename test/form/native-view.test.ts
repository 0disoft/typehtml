import { expect, test } from 'bun:test';
import { z } from 'zod';
import { createSchemaFormHandler, defineNativeFormView, defineSchemaForm } from '../../src/index.ts';
import { findSubmitters, parseHtmlDocument, resolveEffectiveTarget } from '../../src/doctor/html.ts';

const origin = 'https://forms.test';
const define = (id: string, path: string) => defineSchemaForm({
  id, path, fields: { name: { type: 'string', required: true } }, protocol: { requestKey: 'required' },
  input: z.object({ name: z.string().trim().min(1, 'Enter a name') }), output: z.string(),
});

test('only the opted-in secondary button skips browser validation and the server still validates', async () => {
  const primary = define('profile.save', '/save');
  const draft = define('profile.draft', '/draft');
  const preview = define('profile.preview', '/preview');
  const option = { form: draft, label: 'Draft', formNoValidate: true };
  const view = defineNativeFormView(primary, { additionalActions: [option, { form: preview, label: 'Preview', formNoValidate: false }] });
  option.formNoValidate = false;
  const requestKey = 'request-key-fixture-1';
  const assertTargets = (markup: string) => {
    const [form] = parseHtmlDocument(markup, origin + '/edit').forms;
    const targets = findSubmitters(form!).map((button) => resolveEffectiveTarget(form!, button).target);
    expect(targets.map((target) => [target?.url.pathname, target?.skipValidation]))
      .toEqual([['/save', false], ['/draft', true], ['/preview', false]]);
    expect(markup.match(/formnovalidate/g)).toHaveLength(1);
  };
  assertTargets(view.render('test', { requestKey }));
  let executed = false;
  const handler = createSchemaFormHandler(draft, {
    allowedOrigins: [origin], authenticate: () => ({}), csrfToken: () => 'test', authorize: () => true,
    execute: () => { executed = true; return 'done'; }, project: (value: string) => value,
    success: () => ({ location: '/done' }), errors: { view },
  });
  const rejected = await handler(new Request(origin + '/draft', { method: 'POST', headers: { origin, accept: 'text/html' },
    body: new URLSearchParams({ name: '', _bc_csrf: 'test', _bc_request: requestKey }),
  }));
  expect(rejected.status).toBe(422);
  expect(executed).toBe(false);
  assertTargets(await rejected.text());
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
