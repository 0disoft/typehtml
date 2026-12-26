import { test, expect } from 'bun:test';
import { createRouter, defineForm } from '../../src/v2/index.ts';
import { base, hooks, post } from './core.test.ts';
test('keyed actions await async receipts before responding', async () => {
  const graph = await defineForm({ ...base, actions: { save: { ...base.actions.save, requestKey: true } } });
  let calls = 0;
  const handler = createRouter(graph, {
    ...hooks,
    execute: () => {
      throw Error('non atomic execution');
    },
    receipts: {
      principalScope: () => 'p',
      async atomicAsync(ctx, id, wrap) {
        await Promise.resolve();
        calls++;
        return wrap({ ok: true });
      },
    },
  });
  const response = await handler(
    post(graph.plans.save!.url, new URLSearchParams('_bc_csrf=csrf&_bc_request=abcdefghijklmnop&qty=3')),
  );
  expect(response.status).toBe(200);
  expect(calls).toBe(1);
});
