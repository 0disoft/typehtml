import { test, expect } from 'bun:test';
import { defineForm, releaseMatrix, collectEvidence } from '../../src/public.ts';
import { base } from './core.test.ts';
import { probe } from './v28.test.ts';
test('three live builds, canary and rollback require fresh inventory', async () => {
  const graph = await defineForm(base);
  const builds = ['old', 'stable', 'new'].map((build) => ({ build, graph, routes: [graph.plans.save!.url] }));
  const fleet = {
    builds,
    environment: 'test',
    complete: true,
    clients: builds.map((x) => x.build),
    servers: ['stable', 'new'],
    rollback: ['old'],
    scenarios: { save: ['ok'] },
  };
  const opts = { fixtureDigest: 'b'.repeat(64), ttlMs: 100, now: () => 20 };
  const records = [];
  for (const baseline of builds)
    for (const candidate of builds)
      records.push(...(await collectEvidence(graph, graph, { ...fleet, baseline, candidate }, probe, opts)));
  const result = await releaseMatrix(fleet, records, opts);
  expect(result.decision).toBe('READY');
  expect(result.rollout.rows).toHaveLength(6);
  expect(result.rollback.rows).toHaveLength(3);
  expect((await releaseMatrix({ ...fleet, complete: false }, records, opts)).decision).toBe('INCOMPLETE');
  expect((await releaseMatrix(fleet, records, { ...opts, now: () => 120 })).decision).toBe('INCOMPLETE');
  builds[0]!.routes = [];
  const blocked = await releaseMatrix(fleet, records, opts);
  expect(blocked.decision).toBe('BLOCKED');
  expect(blocked.rollout.decision).toBe('READY');
  expect(blocked.rollback.decision).toBe('BLOCKED');
});
