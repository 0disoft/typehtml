import type { IdempotencyClaim, IdempotencyStore } from '../form/idempotency-core.ts';
import { digestIdempotencyValue } from '../form/idempotency-codec.ts';
import { createIdempotencyKey, sha256Utf8 } from '../runtime/fetch-crypto.ts';

/** Writes synthetic records. Use a disposable store that honors claim.now and never recycles keys. */
export async function verifyIdempotencyStore(store: IdempotencyStore, options: {
  readonly digest?: (input: unknown) => string | Promise<string>;
  readonly signal?: AbortSignal;
} = {}): Promise<Readonly<{ status: 'passed'; checks: readonly string[] }>> {
  const { signal } = options;
  const checks: string[] = [];
  const check = (name: string, passed: boolean) => {
    if (!passed) throw new Error('Idempotency store check failed: ' + name);
    checks.push(name);
  };
  signal?.throwIfAborted();
  const digest = options.digest ?? (input => digestIdempotencyValue(input, sha256Utf8));
  const inputDigest = await digest({ z: ['한😀', null, false, 1e-7], a: { b: '\n', a: '\ud800' } });
  check('canonical SHA-256', inputDigest === '7a175fb5e396146e0638242c2806882fb809970099e1681f932a05740daf05f6');
  const now = Date.now();
  const first: IdempotencyClaim = {
    scope: 'typehtml-store-check/' + createIdempotencyKey(), key: createIdempotencyKey(),
    inputDigest, token: createIdempotencyKey(), now, expiresAt: now + 60_000,
  };
  const second = { ...first, token: createIdempotencyKey() };
  const claim = (value: IdempotencyClaim) => store.claim(value, signal);
  const [a, b] = await Promise.all([claim(first), claim(second)]);
  check('one concurrent winner', (a.status === 'claimed' && b.status === 'busy') ||
    (b.status === 'claimed' && a.status === 'busy'));
  const [winner, loser] = a.status === 'claimed' ? [first, second] : [second, first];
  const conflict = { ...loser, inputDigest: '0'.repeat(64) };
  const json = '{"receipt":"한😀"}';
  check('pending conflict', (await claim(conflict)).status === 'conflict');
  check('stale completion', await store.complete(loser, loser.token, json, signal) === false);
  check('stale uncertainty', await store.markUnknown(loser, loser.token, signal) === false);
  check('digest fencing', await store.complete(conflict, winner.token, json, signal) === false &&
    await store.markUnknown(conflict, winner.token, signal) === false);
  check('complete', await store.complete(winner, winner.token, json, signal) === true);
  check('terminal receipt', await store.complete(winner, winner.token, 'null', signal) === false &&
    await store.markUnknown(winner, winner.token, signal) === false);
  const replay = await claim({ ...loser, now: winner.expiresAt - 1, expiresAt: winner.expiresAt + 60_000 });
  check('replay original result and expiry', replay.status === 'replay' && replay.json === json && replay.expiresAt === winner.expiresAt);
  const expired = { ...loser, now: winner.expiresAt, expiresAt: winner.expiresAt + 60_000 };
  check('expiry tombstone', (await claim(expired)).status === 'expired' && (await claim(expired)).status === 'expired');
  check('expired conflict', (await claim({ ...expired, inputDigest: conflict.inputDigest })).status === 'conflict');
  check('key isolation', (await claim({ ...first, key: createIdempotencyKey(), token: createIdempotencyKey() })).status === 'claimed');
  const uncertain = { ...first, scope: first.scope + '/other', token: createIdempotencyKey() };
  check('scope isolation', (await claim(uncertain)).status === 'claimed');
  check('mark unknown', await store.markUnknown(uncertain, uncertain.token, signal) === true);
  check('unknown blocks execution', (await claim({ ...uncertain, token: second.token })).status === 'unknown' &&
    await store.complete(uncertain, uncertain.token, json, signal) === false);
  return Object.freeze({ status: 'passed', checks: Object.freeze(checks) });
}
