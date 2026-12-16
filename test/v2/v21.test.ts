import { test, expect } from 'bun:test';
import { submitDetailed, MEDIA } from '../../src/v2/client.ts';
test('bounded, single attempt outcomes', async () => {
  const call = (send: () => Promise<Response>, signal?: AbortSignal) =>
    submitDetailed({ formId: 'a', actionId: 's', url: '/s', digest: 'd', multipart: false }, new URLSearchParams(), {
      origin: 'https://x.test',
      send,
      signal,
    });
  expect(await call(async () => new Response(null, { status: 429, headers: { 'Retry-After': '4' } }))).toEqual({
    kind: 'rate-limited',
    retryAfter: { kind: 'delay', seconds: 4 },
  });
  expect(
    await call(async () => new Response(null, { status: 409, headers: { 'TypeHTML-Conflict': 'REVISION_CONFLICT' } })),
  ).toEqual({ kind: 'conflict', reason: 'REVISION_CONFLICT' });
  let calls = 0;
  expect(
    (
      await call(async () => {
        calls++;
        throw Error();
      })
    ).kind,
  ).toBe('transport-error');
  expect(
    (
      await call(async () => {
        calls++;
        throw Error();
      }, AbortSignal.abort())
    ).kind,
  ).toBe('cancelled');
  expect(calls).toBe(1);
  let cancelled = false;
  expect(
    (
      await call(
        async () =>
          new Response(
            new ReadableStream({
              pull(c) {
                c.enqueue(new Uint8Array(65536));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { 'Content-Type': MEDIA } },
          ),
      )
    ).kind,
  ).toBe('protocol-error');
  expect(cancelled).toBe(true);
});
