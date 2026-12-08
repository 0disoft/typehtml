import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { bindContractAction, createIdempotencyKey, createSchemaFormHandler, defineContractFormView, defineFormContract, executeIdempotent, idempotencyDigest, InMemoryIdempotencyStore, readFormActionIdentity } from '../src/index.ts';
import { CONTRACT_SUBMISSION_MEDIA_TYPE, encodeRowKey, keyedFieldName, rowOrderName, sendStructuredSubmission, STRUCTURED_SUBMISSION_MEDIA_TYPE, SubmissionHttpError, SubmissionTransportError } from '../src/browser.ts';
import { defineContractBrowserVerification, writeBrowserSubmissionEvidence } from '../src/testing/index.ts';
import { compareFormFiles } from '../src/contract/form-diff.ts';
import { migrateFormContract } from '../src/contract/migrate-form.ts';
import { generateFiles } from '../src/generate.ts';
import { verifyProject } from '../src/verify.ts';

const origin = 'https://typehtml-v1.invalid';
const csrf = 'fixture-csrf-value';
const output = { type: 'object', additionalProperties: false, required: ['receipt'], properties: { receipt: { type: 'string' } } } as const;
const contract = defineFormContract({ format: 'typehtml-form/2', formId: 'checkout', primaryActionId: 'save',
  actions: { save: { path: '/save', label: 'Save', output }, preview: { path: '/preview', label: 'Preview', output: 'opaque', formNoValidate: true } },
  fields: { name: { type: 'string', required: true, minLength: 1 } }, limits: { maxEntries: 48 },
  collections: { items: { rowKey: 'key', minItems: 1, maxItems: 3, fields: {
    key: { type: 'string', required: true, minLength: 1, maxLength: 64 }, qty: { type: 'integer', required: true, minimum: 1 },
  } } },
});
const validator = z.object({ name: z.string().trim().min(1), items: z.array(z.object({ key: z.string(), qty: z.number() })) });
const primary = bindContractAction(contract, 'save', { input: validator });
const preview = bindContractAction(contract, 'preview', { input: validator, output: z.object({ receipt: z.string() }) });
const native = defineContractFormView(contract, primary, { collectionRows: ({ mode }) => mode === 'initial'
  ? { items: [{ key: 'first', value: { qty: '1' } }, { key: '둘째', value: { qty: '2' } }] } : {} });

function fixture() {
  const calls: { action: string; input: z.output<typeof validator> }[] = [];
  function post(form: typeof primary | typeof preview) {
    return createSchemaFormHandler(form, {
      allowedOrigins: [origin], authenticate: () => ({}), csrfToken: () => csrf, authorize: () => true,
      execute: ({ input }) => { calls.push({ action: form.id, input }); return { receipt: 'fixture' }; },
      project: value => value, success: ({ receipt }) => ({ location: `/done/${receipt}` }), errors: { view: native.view },
      structuredSubmission: { fields: ['name', 'items[].qty'], values: ['name', 'items[].qty'] },
    });
  }
  return { calls, save: post(primary), preview: post(preview) };
}

function body(action = 'save', name = 'fixture', keys = ['둘째', 'first']) {
  const values = new URLSearchParams({ _bc_csrf: csrf, _bc_action: action, name });
  for (const key of keys) {
    values.append(rowOrderName('items'), encodeRowKey(key));
    values.append(keyedFieldName('items', key, 'key'), key);
    values.append(keyedFieldName('items', key, 'qty'), key === 'first' ? '1' : '2');
  }
  return values;
}

function request(path: string, values: URLSearchParams, enhanced = false) {
  return new Request(origin + path, { method: 'POST', body: values, headers: { Origin: origin, ...(enhanced ? { Accept: CONTRACT_SUBMISSION_MEDIA_TYPE } : {}) } });
}

test('canonical actions keep ordered decoded values and return stable 422 addresses', async () => {
  const { save, preview, calls } = fixture();
  const html = native.view.render(csrf);
  expect(html).toContain('id="checkout"');
  expect(html).toContain(`name="${keyedFieldName('items', '둘째', 'qty')}"`);
  expect(html).toContain('name="_bc_action" value="preview"');
  const success = await save(request('/save', body()));
  expect(success.status).toBe(303);
  expect(readFormActionIdentity(success.headers).contractSha256).toBe(contract.actions.save.contractSha256);
  expect(calls).toEqual([{ action: 'save', input: { name: 'fixture', items: [{ key: '둘째', qty: 2 }, { key: 'first', qty: 1 }] } }]);

  const wrong = body('preview');
  expect((await save(request('/save', wrong))).status).toBe(400);
  const address = keyedFieldName('items', '둘째', 'qty');
  wrong.set(address, '0');
  const errorPage = await preview(request('/preview', wrong));
  expect(errorPage.status).toBe(422);
  expect(await errorPage.text()).toContain(`name="${address}"`);
  const result = await sendStructuredSubmission(request('/preview', wrong, true), { action: contract.actions.preview, fetch: preview });
  expect(result.status).toBe('invalid');
  if (result.status !== 'invalid') throw new Error('expected 422 result');
  expect(result.state.fieldErrors[address]).toEqual(['Check this field.']);
  expect(result.state.rawValues[address]).toBe('0');
  expect(result.state.rawValues[keyedFieldName('items', '둘째', 'key')]).toBeUndefined();
  expect(calls).toHaveLength(1);
  await expect(sendStructuredSubmission(request('/preview', wrong, true), { action: contract.actions.save, fetch: preview })).rejects.toThrow('does not match');
});

test('rejects index addresses and inconsistent row order before executing a v1 handler', async () => {
  const { save, calls } = fixture();
  const cases = [
    (data: URLSearchParams) => data.append('items[0].qty', '1'),
    (data: URLSearchParams) => data.append(rowOrderName('items'), encodeRowKey('둘째')),
    (data: URLSearchParams) => data.set(keyedFieldName('items', 'first', 'key'), 'different'),
    (data: URLSearchParams) => data.delete(rowOrderName('items')),
  ];
  for (const edit of cases) {
    const data = body();
    edit(data);
    expect((await save(request('/save', data))).status).toBe(400);
  }
  expect(calls).toHaveLength(0);
});

test('recovers a lost v1 response with the original scope and rejects a v0 enhanced request', async () => {
  const keyed = defineFormContract({ ...contract.definition, protocol: { requestKey: 'required' } });
  const form = bindContractAction(keyed, 'save', { input: validator });
  const store = new InMemoryIdempotencyStore();
  let writes = 0;
  const submit = createSchemaFormHandler(form, {
    allowedOrigins: [origin], authenticate: () => ({ id: 'fixture' }), csrfToken: () => csrf, authorize: () => true,
    async execute({ input, principal, requestKey, request: { signal } }) {
      if (requestKey === undefined) throw new Error('missing request key');
      return (await executeIdempotent({ store, scope: principal.id + ':save', key: requestKey, inputDigest: idempotencyDigest(input), signal,
        authorize: () => true, execute: () => ({ receipt: String(++writes) }),
      })).value;
    },
    project: value => value, success: ({ receipt }) => ({ location: '/receipt/' + receipt }), structuredSubmission: {},
  });
  const input = body();
  input.set('_bc_request', createIdempotencyKey());
  const rejected = request('/save', input);
  rejected.headers.set('Accept', STRUCTURED_SUBMISSION_MEDIA_TYPE);
  expect((await submit(rejected)).status).toBe(406);
  expect(writes).toBe(0);
  await expect(sendStructuredSubmission(request('/save', input, true), { action: keyed.actions.save, failureDetails: true, async fetch(value) {
    const saved = await submit(value);
    expect(saved.status).toBe(200);
    await saved.body?.cancel();
    throw new Error('synthetic disconnect after commit');
  } })).rejects.toBeInstanceOf(SubmissionTransportError);
  expect(writes).toBe(1);
  const recovered = await sendStructuredSubmission(request('/save', input, true), { action: keyed.actions.save, fetch: submit });
  expect(recovered).toMatchObject({ status: 'success', location: '/receipt/1' });
  input.set('name', 'changed');
  await expect(sendStructuredSubmission(request('/save', input, true), { action: keyed.actions.save, fetch: submit, failureDetails: true })).rejects.toBeInstanceOf(SubmissionHttpError);
  const changed = await submit(request('/save', input, true));
  expect(changed.status).toBe(409);
  expect(writes).toBe(1);
});

test('migrates an explicit flat action with its public output and refuses ambiguous groups', async () => {
  const root = await mkdtemp(join(tmpdir(), 'typehtml-v1-migrate-'));
  try {
    const flat = { format: 'typehtml-form/1', id: 'save', path: '/save', input: output, output };
    await writeFile(join(root, 'flat.json'), JSON.stringify(flat));
    await writeFile(join(root, 'wire.json'), JSON.stringify({ format: 'typehtml-wire-form/1', id: 'preview', path: '/preview', fields: { name: { type: 'string' } } }));
    const plan = join(root, 'plan.json');
    const base = { format: 'typehtml-form-migration/1', formId: 'checkout', primaryActionId: 'save' };
    const first = { source: 'flat.json', label: 'Save' };
    await writeFile(plan, JSON.stringify({ ...base, actions: [first] }));
    const migrated = await migrateFormContract(plan);
    expect(migrated.actions.save?.output).toEqual(output);
    expect(migrated.fields.receipt).toEqual({ type: 'string', required: true });
    await writeFile(plan, JSON.stringify({ ...base, actions: [first, { source: 'wire.json', label: 'Preview' }] }));
    await expect(migrateFormContract(plan)).rejects.toThrow('different transport declarations');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('verify/4 links generated output and actual POST identities for every action', async () => {
  const root = await mkdtemp(join(tmpdir(), 'typehtml-v1-verify-'));
  try {
    const contractPath = join(root, 'form.json');
    const baseline = join(root, 'baseline.json');
    await writeFile(contractPath, JSON.stringify(contract.definition));
    await writeFile(baseline, JSON.stringify(contract.definition));
    const generation = { contractPath, outDir: join(root, 'generated'), rootDir: root };
    expect((await generateFiles(generation)).status).toBe('written');
    expect((await generateFiles({ ...generation, check: true })).status).toBe('current');
    expect((await compareFormFiles(baseline, contractPath, 'v3', 'preview')).status).toBe('compatible');
    const paired = defineContractBrowserVerification(contract, { source: 'form.json', baseline: 'baseline.json', outDir: 'generated', scenarios: [
      { id: 'save-check', actionId: 'save', location: '/done/fixture' }, { id: 'preview-check', actionId: 'preview', location: '/done/fixture' },
    ] });
    const app = fixture();
    const scenarios = await Promise.all(paired.scenarios.map(async ({ id, action, captureIds, location }) => {
      const submit = action.id === 'save' ? app.save : app.preview;
      const initial = (stateId: string) => ({ stateId, request: { method: 'GET', url: origin + '/' },
        response: new Response(native.view.render(csrf), { headers: { 'content-type': 'text/html' } }),
      });
      const post = async (name: string, enhanced: boolean) => ({ request: { method: 'POST', url: origin + action.path }, response: await submit(request(action.path, body(action.id, name), enhanced)) });
      const invalid = await post(' ', false);
      const destinationUrl = origin + location;
      return { id, binding: native.binding, action,
        native: { initial: initial(captureIds.nativeInitialStateId), invalid: { ...invalid, stateId: captureIds.nativeInvalidStateId }, success: { ...await post('fixture', false), destinationUrl } },
        enhanced: { initial: initial(captureIds.enhancedInitialStateId), invalid: { ...await post(' ', true), dom: { stateId: captureIds.enhancedDomStateId, url: origin + '/', html: (await invalid.response.clone().text()) } },
          success: { ...await post('fixture', true), destinationUrl, location },
        }, hostObservations: { nativeInvalidPosts: 1, nativeSuccessPosts: 1, enhancedInvalidPosts: 1, enhancedSuccessPosts: 1, enhancedSummaryFocused: true },
      };
    }));
    const evidence = await writeBrowserSubmissionEvidence({ format: 'typehtml-browser-submission/4', origin, scenarios, redactFields: ['name', 'items[].qty'] }, {
      root, directory: join(root, 'captures'), inputs: paired.inputs,
    });
    const verify = join(root, 'verify.json');
    await writeFile(verify, JSON.stringify(paired.config({ doctorConfig: evidence.configPath, browserReport: evidence.reportPath })));
    const checked = await verifyProject(verify);
    if (checked.exitCode !== 0) throw new Error(JSON.stringify({ error: checked.error, links: checked.links?.filter(link => link.status !== 'verified').map(({ actionId, stateId, reason }) => ({ actionId, stateId, reason })),
      steps: checked.steps.map(step => ({ kind: step.kind, exit: step.exitCode,
        detail: 'error' in step ? step.error : step.exitCode === 0 ? undefined : step.kind === 'doctor' ? step.result.report : step.result,
      })),
    }));
    expect(checked.links?.every(link => link.status === 'verified')).toBe(true);
    expect(checked.links).toHaveLength(16);
    const report = await readFile(evidence.reportPath, 'utf8');
    expect(report).not.toContain(csrf);
    await writeFile(evidence.reportPath, report.replace(contract.actions.save.contractSha256, 'a'.repeat(64)));
    const tampered = await verifyProject(verify);
    expect(tampered.exitCode).toBe(2);
    expect(JSON.stringify(tampered)).toContain('browser-contract-action-mismatch');
    await writeFile(evidence.reportPath, report.replace('typehtml-browser-submission/4', 'typehtml-browser-submission/3'));
    expect((await verifyProject(verify)).exitCode).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});
