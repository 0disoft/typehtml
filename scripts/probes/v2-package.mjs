import assert from 'node:assert/strict';
import { v2, v3, defineForm as rootForm } from '@0disoft/typehtml';
import { defineForm as current } from '@0disoft/typehtml/v3';
import { browserTarget as targetV3 } from '@0disoft/typehtml/v3/browser';
assert.equal(rootForm, v3.defineForm);
assert.equal(rootForm, current);
assert.equal(v2.defineForm, defineForm);
const purchase = await current({
  format: 'typehtml-form/4', id: 'purchase', retired: [],
  fields: { f17: { name: 'qty', type: 'integer', required: true } },
  actions: { save: { path: '/save', output: 'opaque', executionVersion: '1' } },
});
assert.equal(targetV3(purchase, 'save').protocol, 'typehtml-transport/3');
assert.equal(v3.decode(purchase.plans.save, [{key:'f17',value:'5'}]).value.qty, 5);
import { v2 as portable } from '@0disoft/typehtml/fetch';
import { v2 as browser } from '@0disoft/typehtml/browser';
import { v2 as react } from '@0disoft/typehtml/adapters/react';
import { v2 as svelte } from '@0disoft/typehtml/adapters/svelte';
import { defineForm, createRouter } from '@0disoft/typehtml/v2';
import { inspectV2Html } from '@0disoft/typehtml/doctor';
const definition = {
  format: 'typehtml-form/3',
  id: 'example',
  fields: { n: { type: 'integer', required: true } },
  actions: { send: { path: '/v2', output: 'opaque' } },
};
await assert.rejects(rootForm(definition));
const graph = await defineForm(definition);
assert.equal(graph.digest, (await portable.defineForm(definition)).digest);
assert.equal(graph.digest, (await v2.defineForm(definition)).digest);
const target = browser.browserTarget(graph, 'send');
const origin = 'https://app.test';
const router = createRouter(graph, {
  allowedOrigins: [origin],
  authenticate: () => ({}),
  csrfToken: () => 'token',
  authorize: () => true,
  execute: ({ input }) => input.n,
  success: (n) => ({ location: '/done/' + n }),
});
const send = (req) => {
  req.headers.set('Origin', origin);
  return router(req);
};
for (const api of [react, svelte]) {
  const result = await api.submit(target, new URLSearchParams('_bc_csrf=token&n=2'), { send, origin });
  assert.equal(result.location, '/done/2');
}
const report = await inspectV2Html(
  graph,
  '<form method="post" action="' + target.url + '"><input name="_bc_csrf"><input name="n"></form>',
);
assert.deepEqual(report.problems, []);
console.log(graph.digest);
