import { test, expect } from 'bun:test';
import { defineForm, collectEvidence, freshObservations, MEDIA, type ProbeFactory } from '../../src/public.ts';
import { base } from './core.test.ts';
export const probe: ProbeFactory = ({ client, action }) => ({
  origin: 'https://a.test',
  send: async () =>
    new Response(
      JSON.stringify({
        format: 'typehtml-submission-result/3',
        formId: client.definition.id,
        actionId: action,
        contractDigest: client.plans[action]!.digest,
        status: 'success',
        revision: 'r',
        location: '/done',
      }),
      { headers: { 'content-type': MEDIA } },
    ),
  check: () => true,
});
test('partial results survive faults, resume only missing and reject expired evidence', async () => {
  const g = await defineForm(base);
  const build = { build: 'a', routes: [g.plans.save!.url] };
  const dep = {
    environment: 'test',
    baseline: build,
    candidate: build,
    scenarios: { save: Array.from({ length: 10 }, (_, i) => String(i)) },
  };
  const opts = { fixtureDigest: 'a'.repeat(64), ttlMs: 20, now: () => 100 };
  let count = 0;
  const prior = await collectEvidence(
    g,
    g,
    dep,
    (c) => {
      if (c.scenario === '2') throw Error('secret');
      return probe(c);
    },
    {
      ...opts,
      save: async () => {
        count++;
      },
    },
  );
  expect(count).toBe(10);
  expect(JSON.stringify(prior)).not.toContain('secret');
  expect(freshObservations(prior, opts)).toHaveLength(9);
  const next = await collectEvidence(
    g,
    g,
    dep,
    (c) => {
      count++;
      return probe(c);
    },
    { ...opts, prior },
  );
  expect(count).toBe(11);
  expect(freshObservations(next, opts)).toHaveLength(10);
  expect(freshObservations(next, { ...opts, now: () => 120 })).toHaveLength(0);
});
