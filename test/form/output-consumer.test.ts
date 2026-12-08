import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineFormContract } from '../../src/form/contract.ts';
import { runFormOutputConsumerFixture } from '../../src/testing/index.ts';

function form(maximum: number, opaque = false, formId = 'purchase') {
  return defineFormContract({
    format: 'typehtml-form/2', formId, primaryActionId: 'submit', fields: { name: { type: 'string' } },
    actions: { submit: { path: '/purchase', label: 'Submit', output: opaque ? 'opaque' : {
      type: 'object', additionalProperties: false, required: ['amount'],
      properties: { amount: { type: 'integer', minimum: 1, maximum } },
    } } },
  });
}

test('reports declaration changes next to validation, execution and candidate failures', async () => {
  const baseline = form(400);
  const candidate = form(401);
  const seen: string[] = [];
  const report = await runFormOutputConsumerFixture({
    baseline, candidate, actionId: 'submit',
    samples: [
      { id: 'upper-bound', output: { amount: 401 } },
      { id: 'legacy-renderer', output: { amount: 400 } },
      { id: 'regular', output: { amount: 300 } },
      { id: 'outside-candidate', output: { amount: 402 } },
      { id: 'extra-field', output: { amount: 300, private: 'internal-value' } },
    ],
    consumer: {
      schema: z.object({ amount: z.number().int().max(400).transform(value => String(value)) }),
      async consume({ amount }) {
        seen.push(amount);
        if (amount === '400') throw new Error('private consumer details');
      },
    },
  });
  expect(report).toEqual({
    formId: 'purchase', actionId: 'submit', baselineContractSha256: baseline.actions.submit.contractSha256,
    candidateContractSha256: candidate.actions.submit.contractSha256, declaration: 'unknown', evidence: 'failed',
    outputChanges: [{ path: '/output/properties/amount/maximum', before: 400, after: 401, constraint: 'widened' }],
    samples: [
      { id: 'upper-bound', status: 'consumer-rejected' }, { id: 'legacy-renderer', status: 'consumer-execution-error' },
      { id: 'regular', status: 'passed' }, { id: 'outside-candidate', status: 'candidate-invalid' },
      { id: 'extra-field', status: 'candidate-invalid' },
    ],
  });
  expect(seen).toEqual(['400', '300']);
});

test('passing examples preserve an unknown declaration and absent or opaque evidence remains unknown', async () => {
  let calls = 0;
  const fixture = {
    baseline: form(400), candidate: form(401), actionId: 'submit',
    samples: [{ id: 'typical', output: { amount: 200 } }],
    consumer: { schema: z.object({ amount: z.number() }), consume() { calls++; } },
  };
  expect(await runFormOutputConsumerFixture(fixture)).toMatchObject({ declaration: 'unknown', evidence: 'passed' });
  expect(await runFormOutputConsumerFixture({ ...fixture, samples: [] })).toMatchObject({ declaration: 'unknown', evidence: 'unknown' });
  expect(await runFormOutputConsumerFixture({ ...fixture, candidate: form(401, true) })).toMatchObject({
    declaration: 'unknown', evidence: 'unknown', samples: [{ id: 'typical', status: 'candidate-opaque' }],
  });
  expect(calls).toBe(1);
});

test('labels a failing validator separately and rejects ambiguous fixture identities before running the consumer', async () => {
  const fixture = {
    baseline: form(400), candidate: form(400), actionId: 'submit',
    samples: [{ id: 'case', output: { amount: 300 } }],
    consumer: {
      schema: z.object({ amount: z.number().refine(() => { throw new Error('validator fault'); }) }),
      consume() { throw new Error('must not run'); },
    },
  };
  expect(await runFormOutputConsumerFixture(fixture)).toMatchObject({
    declaration: 'unchanged', evidence: 'failed', samples: [{ id: 'case', status: 'consumer-validator-error' }],
  });
  await expect(runFormOutputConsumerFixture({ ...fixture, samples: [...fixture.samples, ...fixture.samples] })).rejects.toThrow('duplicate');
  await expect(runFormOutputConsumerFixture({ ...fixture, candidate: form(400, false, 'unrelated') })).rejects.toThrow('same form ID');
  await expect(runFormOutputConsumerFixture({ ...fixture, actionId: 'other' })).rejects.toThrow('unknown form contract action');
});
