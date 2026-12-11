import { expect, expectTypeOf, test } from 'bun:test';
import * as portable from '../../src/fetch.ts';
import { defineFormContract, FormHttpError } from '../../src/index.ts';

const origin = 'https://fetch-form.test';
const action = { path: '/send', label: 'Send', output: {
  type: 'object', additionalProperties: false, required: ['receipt'], properties: { receipt: { type: 'string' } },
}, validation: { requiredFields: ['reason'] } } as const;
const definition = {
  format: 'typehtml-form/2', formId: 'purchase', primaryActionId: 'send',
  fields: { reason: { type: 'string', maxLength: 80 } }, actions: { send: action },
} as const;

test('Fetch compilation retains action types and matches the Node contract and wire digests', async () => {
  const form = await portable.defineFormContract(definition);
  const node = defineFormContract(definition);
  expect(form).toEqual(node);
  const bytes = new TextEncoder().encode(JSON.stringify(definition));
  expect(await portable.parseFormContract(bytes)).toEqual(form);
  await expect(portable.parseFormContract('{"format":"typehtml-form/2","format":"typehtml-form/2"}')).rejects.toThrow();
  const bound = portable.bindContractAction(form, 'send', { validateDecoded(input) {
    expectTypeOf(input.reason).toBeString();
    return { value: input };
  } });
  expect(await portable.validateSchemaFormInput(bound, [{ key: 'reason', value: '사무용품' }]))
    .toEqual({ ok: true, value: { reason: '사무용품' } });
});

test('Fetch compiles multipart contracts and checks storage capabilities at registration', async () => {
  const multipart = { ...definition, multipart: {}, uploads: { invoice: { required: true } } } as const;
  const form = await portable.defineFormContract(multipart);
  expect(await portable.parseFormContract(JSON.stringify(multipart))).toEqual(defineFormContract(multipart));
  expect(form).toEqual(defineFormContract(multipart));
  portable.bindContractAction(form, 'send', { validateDecoded(input) {
    expectTypeOf(input).toBeUnknown();
    return { value: input };
  } });
  const common = { allowedOrigins: [origin], authenticate: () => ({}), csrfToken: () => 'fixture' };
  const configure = () => { throw new Error('invalid storage reached action binding'); };
  expect(() => portable.createContractFormRouter(form, common, configure)).toThrow('require an uploadStore');
  expect(() => Reflect.apply(portable.createContractFormRouter, undefined, [form, { ...common, uploadStore: {} }, configure]))
    .toThrow('uploadStore must implement open');
  const contract = await portable.defineFormContract(definition);
  expect(() => Reflect.apply(portable.createContractFormRouter, undefined, [contract, { ...common, uploadStore: {} }, configure]))
    .toThrow('upload storage is unavailable');
  const keyed = await portable.defineFormContract({ ...definition, protocol: { requestKey: 'required' } });
  const bound = portable.bindContractAction(keyed, 'send', { validateDecoded: value => ({ value }) });
  expect(() => portable.createContractFormRouter(keyed, common, prepare =>
    ({ send: Reflect.apply(prepare, undefined, [bound, { idempotency: {} }]) })))
    .toThrow('built-in idempotency is unavailable');
});

test('Fetch keeps custom CSRF hooks, shared error identity and authorization cancellation', async () => {
  const form = await portable.defineFormContract(definition);
  const bound = portable.bindContractAction(form, 'send', { validateDecoded: value => ({ value }) });
  let effects = 0;
  const controller = new AbortController();
  const route = portable.createContractFormRouter(form, {
    allowedOrigins: [origin], authenticate: () => ({ session: 'fixture-session' }), csrfToken: () => 'issued-token',
    verifyCsrf({ token, principal }) { return token === 'signed-' + principal.session; },
  }, prepare => ({ send: prepare(bound, {
    authorize: ({ input }) => {
      if (input.reason === 'cancel') controller.abort();
      if (input.reason === 'conflict') throw new FormHttpError(409, 'CONFLICT');
      return true;
    },
    execute: () => { effects++; return { receipt: 'ok' }; },
    project: value => value, success: () => ({ location: '/receipt' }),
  }) }));
  const request = (reason: string, csrf: string, signal?: AbortSignal) => new Request(origin + '/send', {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ reason, _bc_csrf: csrf }), signal,
  });
  expect((await route(request('success', 'issued-token'))).status).toBe(403);
  expect((await route(request('conflict', 'signed-fixture-session'))).status).toBe(409);
  expect((await route(request('cancel', 'signed-fixture-session', controller.signal))).ok).toBe(false);
  expect(effects).toBe(0);
  expect((await route(request('success', 'signed-fixture-session'))).status).toBe(303);
  expect(effects).toBe(1);
});
