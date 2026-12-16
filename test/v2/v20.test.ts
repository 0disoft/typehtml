import { test, expect } from 'bun:test';
import { inspectWorkspace, type Workspace } from '../../src/v2/workspace.ts';
import { base } from './core.test.ts';
import { defineForm, hash, verify } from '../../src/v2/index.ts';

test('request replay distinguishes null from omitted output even with an old passing checkpoint', async () => {
  const definition = {
    ...base,
    actions: {
      save: {
        ...base.actions.save,
        output: { type: 'object', properties: { qty: { type: 'integer' } }, required: [], additionalProperties: false },
      },
    },
  } as const;
  const graph = await defineForm(definition);
  const omitted = {
    id: 'omitted', action: 'save', kind: 'request' as const,
    entries: [{ key: 'qty', value: '1' }], expect: { status: 200 },
  };
  const explicit = { ...omitted, id: 'nil', output: null };
  const workspace: Workspace = {
    format: 'typehtml-verify/6',
    projects: [{ id: 'p', definition, checks: [explicit, omitted] }],
  };
  const old = await verify(graph, [
    { id: explicit.id, action: 'save', kind: 'scenario', source: await hash(explicit) },
  ], 'local', async () => true);
  expect(old.checkpoint.passed.nil).toBeDefined();
  for (const previous of [undefined, { p: old.checkpoint }]) {
    const result = await inspectWorkspace(workspace, 'local', previous);
    expect(result.passed).toBe(false);
    expect(result.projects[0]?.statuses).toEqual({ nil: 'error', omitted: 'passed' });
    expect(result.projects[0]?.diagnostics.nil?.actual).toBe(500);
    expect(result.checkpoints.p?.passed.nil).toBeUndefined();
  }
});

test('warm and cold replay agree despite unrelated bindings', async () => {
  const config = (extra: boolean): Workspace => ({
    format: 'typehtml-verify/6',
    projects: [
      {
        id: 'p',
        definition: {
          ...base,
          actions: {
            ...base.actions,
            ...(extra ? { extra: { ...base.actions.save, path: '/extra', binding: 'other' } } : {}),
          },
        },
        checks: [
          { id: 'q', kind: 'request', action: 'save', entries: [{ key: 'qty', value: '1' }], expect: { status: 200 } },
        ],
      },
    ],
  });
  const original = await inspectWorkspace(config(false), 'env');
  const cold = await inspectWorkspace(config(true), 'env');
  const warm = await inspectWorkspace(config(true), 'env', original.checkpoints);
  expect(warm.projects[0]?.reused).toEqual(['q']);
  expect(warm.projects[0]?.statuses).toEqual(cold.projects[0]?.statuses);
  expect(cold.passed).toBe(true);
  expect(cold.projects[0]?.missingBindings).toEqual(['validator:other']);
});

test('a deterministic version cannot substitute for a missing action rule', async () => {
  const workspace: Workspace = {
    format: 'typehtml-verify/6',
    projects: [
      {
        id: 'purchase',
        definition: { ...base, actions: { save: { ...base.actions.save, rules: { limit: ['qty'] } } } },
        checks: [
          {
            id: 'valid',
            action: 'save',
            kind: 'request',
            entries: [{ key: 'qty', value: '2' }],
            expect: { status: 200 },
          },
        ],
      },
    ],
  };
  const policy = { deterministic: { limit: '1' } };
  const first = await inspectWorkspace(workspace, 'dev', {}, { rules: { limit: () => [] } }, policy);
  expect(first.passed).toBe(true);
  const retry = await inspectWorkspace(workspace, 'dev', first.checkpoints, {}, policy);
  expect(retry.projects[0]?.statuses.valid).toBe('incomplete');
  expect(retry.projects[0]?.diagnostics.valid?.missing).toEqual(['rule:limit']);
  expect(retry.projects[0]?.reused).toEqual([]);
});
