import * as api from '@0disoft/typehtml/fetch';
import { formContract } from './generated/form-definition.fetch.ts';
import { formContract as multipartContract } from './generated-multipart/form-definition.fetch.ts';
import { createMultipartProbe } from './fetch-multipart-fixture.mjs';

export const origin = 'https://fetch-contract.test';
export const token = 'synthetic-csrf';
export const row = '소모품';
const contract = await formContract;
const multipart = createMultipartProbe(api, await multipartContract, origin, token);
export const { definition } = contract;
const bind = id => api.bindContractAction(contract, id, { validateDecoded: value => ({ value }) });
const save = bind('save');
const preview = bind('preview');
const { view } = api.defineContractFormView(contract, save);
const options = id => ({
  authorize: () => true,
  execute: ({ input }) => ({ receipt: id === 'preview' ? 'preview' : String(input.items[0].quantity) }),
  project: value => value, success: ({ receipt }) => ({ location: '/done/' + receipt }),
  errors: { view }, structuredSubmission: { fields: ['reason', 'items[].quantity', 'items[].description'] },
});
const route = api.createContractFormRouter(contract, {
  allowedOrigins: [origin], authenticate: () => ({ session: 'fixture' }), csrfToken: () => token,
}, prepare => ({ save: prepare(save, options('save')), preview: prepare(preview, options('preview')) }));

async function streamCase(mode) {
  const controller = new AbortController();
  let cancelled = false;
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  const stream = new ReadableStream({
    pull(streamController) {
      started();
      if (mode === 'overflow') {
        streamController.enqueue(new Uint8Array(definition.limits.maxBytes + 1));
        streamController.close();
      }
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const request = new Request(origin + '/purchase', {
    method: 'POST', duplex: 'half', body: stream, signal: controller.signal,
    headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const pending = route(request);
  if (mode === 'cancel') {
    await Promise.race([reading, pending]);
    controller.abort();
  }
  const response = await pending;
  response.headers.set('X-Stream-Released', String(!request.body.locked));
  if (mode === 'cancel') response.headers.set('X-Stream-Cancelled', String(cancelled));
  return response;
}

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/probe/globals') return Response.json({ node: typeof process, buffer: typeof Buffer });
    if (path === '/probe/digests') return Response.json({
      form: contract.behaviorSha256,
      actions: Object.fromEntries(Object.entries(contract.actions).map(([id, action]) => [id, [action.contractSha256, action.wire.behaviorSha256]])),
    }, { headers: { 'Content-Type': 'application/json' } });
    if (path.startsWith('/probe/stream/')) return streamCase(path.split('/').at(-1));
    if (path.startsWith('/probe/multipart/')) return multipart(path.split('/').at(-1));
    return route(request);
  },
};
