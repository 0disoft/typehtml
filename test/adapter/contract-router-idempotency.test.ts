import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteIdempotencyStore } from '../../src/adapter/sqlite/idempotency-store.ts';
import { bindContractAction, createContractFormRouter, defineFormContract, type FormContext } from '../../src/index.ts';

const origin = 'https://purchases.invalid';
const key = 'checkout-request-001';
const token = 'csrf-token';
const action = { path: '/purchase', label: 'Save', output: {
  type: 'object', additionalProperties: false, required: ['receipt'], properties: { receipt: { type: 'integer' } },
} } as const;
const definition = {
  format: 'typehtml-form/2', primaryActionId: 'save', formId: 'purchase',
  fields: { product: { type: 'string', required: true } },
  protocol: { requestKey: 'required' },
  actions: { save: action, preview: action },
} as const;

function postRequest(name = 'paper', actionId = 'save', user = 'buyer', requestKey: string | null = key) {
  const body = new URLSearchParams({ product: name, _bc_action: actionId, _bc_csrf: token });
  if (requestKey !== null) body.set('_bc_request', requestKey);
  return new Request(origin + action.path, { method: 'POST', body, headers: { Origin: origin, 'x-user': user } });
}

const common = {
  allowedOrigins: [origin], csrfToken: () => token,
  authenticate: (request: Request) => ({ id: request.headers.get('x-user')! }),
};
type Context = FormContext<{ product: string }, { id: string }>;

function router(store: SqliteIdempotencyStore, execute: (context: Context) => Promise<{ receipt: number }>,
  authorized: () => boolean, formId: string = definition.formId) {
  const form = defineFormContract({ ...definition, formId });
  const validators = {
    validateDecoded: ({ product }: { readonly product: string }) => ({ value: { product: product.trim() } }),
  };
  return createContractFormRouter(form, common, bind => {
    const register = (id: 'save' | 'preview') => bind(bindContractAction(form, id, validators), {
      authorize: authorized, execute, project: result => result,
      success: ({ receipt }) => ({ location: '/receipt/' + receipt }),
      idempotency: { store, principalScope: principal => principal.id },
    });
    return { save: register('save'), preview: register('preview') };
  });
}

test('SQLite router replays a dropped response across instances and prevents concurrent duplicate effects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'typehtml-router-idempotency-'));
  const file = join(directory, 'purchases.sqlite');
  const database = new Database(file, { strict: true });
  const writer = new SqliteIdempotencyStore(file);
  const peer = new SqliteIdempotencyStore(file);
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  let permitted = true;
  let first: Promise<Response> | undefined;
  let reconnected: SqliteIdempotencyStore | undefined;
  try {
    database.exec('CREATE TABLE purchases (id INTEGER PRIMARY KEY, product TEXT NOT NULL) STRICT');
    const execute = async ({ input, signal }: Context) => {
      signal?.throwIfAborted();
      started.resolve();
      await unblock.promise;
      signal?.throwIfAborted();
      const result = database.query<{ id: number }, [string]>('INSERT INTO purchases (product) VALUES (?) RETURNING id').get(input.product);
      if (result === null) throw new Error('no purchase receipt was created');
      return { receipt: result.id };
    };
    const initial = router(writer, execute, () => permitted);
    const concurrent = router(peer, execute, () => permitted);
    first = initial(postRequest(' paper '));
    await Promise.race([started.promise, first.then(response => { throw new Error('action did not start: ' + response.status); })]);
    const pending = await concurrent(postRequest());
    expect(pending.status).toBe(409);
    expect(await pending.text()).toContain('IDEMPOTENCY_BUSY');
    unblock.resolve();
    // Simulate a caller that never receives the first response.
    expect((await first).status).toBe(303);

    reconnected = new SqliteIdempotencyStore(file);
    const replay = router(reconnected, execute, () => permitted);
    const repeated = await replay(postRequest());
    expect(repeated.status).toBe(303);
    expect(repeated.headers.get('location')).toBe('/receipt/1');
    const conflict = await replay(postRequest('stapler'));
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain('IDEMPOTENCY_CONFLICT');
    permitted = false;
    expect((await replay(postRequest())).status).toBe(404);
    permitted = true;
    expect((await replay(postRequest())).headers.get('location')).toBe('/receipt/1');
    expect(database.query('SELECT product FROM purchases').all()).toEqual([{ product: 'paper' }]);

    expect((await replay(postRequest('stapler', 'preview'))).headers.get('location')).toBe('/receipt/2');
    expect((await replay(postRequest('stapler', 'save', 'another-buyer'))).headers.get('location')).toBe('/receipt/3');
    expect((await router(reconnected, execute, () => permitted, 'another.form')(postRequest('stapler'))).headers.get('location')).toBe('/receipt/4');
    expect((await replay(postRequest('stapler', 'save', 'buyer', null))).status).toBe(400);
    expect(database.query('SELECT product FROM purchases ORDER BY id').all()).toEqual([
      { product: 'paper' }, { product: 'stapler' }, { product: 'stapler' }, { product: 'stapler' },
    ]);
  } finally {
    unblock.resolve();
    await first?.catch(() => {});
    reconnected?.close();
    peer.close();
    writer.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an action with durable replay requires request keys in its canonical declaration', () => {
  const { protocol: _protocol, ...unkeyed } = definition;
  const form = defineFormContract(unkeyed);
  const bound = bindContractAction(form, 'save', { validateDecoded: input => ({ value: input }) });
  const store = new SqliteIdempotencyStore(':memory:');
  try {
    expect(() => createContractFormRouter(form, common, bind => {
      const save = bind(bound, {
        authorize: () => true, execute: () => ({ receipt: 1 }), project: result => result,
        success: () => ({ location: '/done' }), idempotency: { store, principalScope: principal => principal.id },
      });
      return { save, preview: save };
    })).toThrow('require a declared request key');
  } finally {
    store.close();
  }
});
