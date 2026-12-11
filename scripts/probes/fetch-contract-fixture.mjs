import * as api from '@0disoft/typehtml/fetch';

export const origin = 'https://fetch-contract.test';
export const token = 'synthetic-csrf';
export const row = '소모품';
const output = { type: 'object', additionalProperties: false, required: ['receipt'], properties: { receipt: { type: 'string' } } };
export const definition = {
  format: 'typehtml-form/2', formId: 'purchase', primaryActionId: 'save',
  fields: { reason: { type: 'string' } },
  collections: { items: { maxItems: 2, rowKey: 'id', fields: {
    id: { type: 'string', required: true, minLength: 1, maxLength: 64 },
    quantity: { type: 'integer', required: true, minimum: 1 },
  } } },
  limits: { maxBytes: 512, readTimeoutMs: 250 },
  actions: {
    preview: { path: '/purchase', label: 'Preview', output, formNoValidate: true },
    save: { path: '/purchase', label: 'Send', output, validation: { requiredFields: ['reason'], minRows: { items: 1 } } },
  },
};
const contract = await api.defineFormContract(definition);
const bind = id => api.bindContractAction(contract, id, { validateDecoded: value => ({ value }) });
const save = bind('save');
const preview = bind('preview');
const { view } = api.defineContractFormView(contract, save);
const options = id => ({
  authorize: () => true,
  execute: ({ input }) => ({ receipt: id === 'preview' ? 'preview' : String(input.items[0].quantity) }),
  project: value => value, success: ({ receipt }) => ({ location: '/done/' + receipt }),
  errors: { view }, structuredSubmission: { fields: ['reason', 'items[].quantity'] },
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
    return route(request);
  },
};
