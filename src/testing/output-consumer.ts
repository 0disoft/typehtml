import { describeOutputChanges, type OutputChangeDetail } from '../contract/form-diff-output.ts';
import { contractAction, type DefinedFormContract } from '../form/contract.ts';
import { validateStandard, type AnyStandardSchema, type InferStandardOutput } from '../form/standard-schema.ts';
import { OutputValidationError, validateOutputObject } from '../runtime/output.ts';

export interface FormOutputConsumerFixture<Schema extends AnyStandardSchema> {
  readonly baseline: DefinedFormContract;
  readonly candidate: DefinedFormContract;
  readonly actionId: string;
  readonly samples: readonly Readonly<{ id: string; output: unknown }>[];
  readonly consumer: Readonly<{
    schema: Schema;
    consume: (value: InferStandardOutput<Schema>) => void | Promise<void>;
  }>;
}

export type FormOutputConsumerSampleStatus = 'passed' | 'candidate-invalid' | 'candidate-opaque' |
  'consumer-rejected' | 'consumer-validator-error' | 'consumer-execution-error';

type PreparedSample = Readonly<{ id: string; status: 'candidate-invalid' | 'candidate-opaque' }> |
  Readonly<{ id: string; value: Readonly<Record<string, unknown>> }>;

export interface FormOutputConsumerReport {
  readonly formId: string;
  readonly actionId: string;
  readonly baselineContractSha256: string;
  readonly candidateContractSha256: string;
  readonly declaration: 'unchanged' | 'unknown';
  readonly outputChanges: readonly OutputChangeDetail[];
  readonly evidence: 'passed' | 'failed' | 'unknown';
  readonly samples: readonly Readonly<{ id: string; status: FormOutputConsumerSampleStatus }>[];
}

/** Check synthetic public values with the old consumer without upgrading a static comparison. */
export async function runFormOutputConsumerFixture<Schema extends AnyStandardSchema>({
  baseline, candidate, actionId, samples, consumer,
}: FormOutputConsumerFixture<Schema>): Promise<FormOutputConsumerReport> {
  const before = contractAction(baseline, actionId);
  const after = contractAction(candidate, actionId);
  if (before.formId !== after.formId) throw new TypeError('consumer fixtures require the same form ID');
  if (samples.length > 128) throw new RangeError('consumer fixtures support at most 128 samples');
  const ids = new Set<string>();
  const declared = after.declaration.output;
  const prepared = samples.map(({ id, output }): PreparedSample => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) || ids.has(id)) throw new TypeError('invalid or duplicate consumer sample ID');
    ids.add(id);
    if (declared === 'opaque') return { id, status: 'candidate-opaque' };
    try {
      return { id, value: validateOutputObject(declared, output) };
    } catch (error) {
      if (!(error instanceof OutputValidationError)) throw error;
      return { id, status: 'candidate-invalid' };
    }
  });
  const { schema } = consumer;
  const consume = consumer.consume.bind(consumer);
  const observed: { id: string; status: FormOutputConsumerSampleStatus }[] = [];
  for (const sample of prepared) {
    const status = 'status' in sample ? sample.status : await checkConsumer(schema, consume, sample.value);
    observed.push({ id: sample.id, status });
  }
  const outputChanges = describeOutputChanges(before.declaration.output, declared);
  const evidence = observed.some(({ status }) => status.startsWith('consumer-')) ? 'failed' :
    observed.length > 0 && observed.every(({ status }) => status === 'passed') ? 'passed' : 'unknown';
  return {
    formId: after.formId, actionId, baselineContractSha256: before.contractSha256, candidateContractSha256: after.contractSha256,
    declaration: before.declaration.output === 'opaque' || declared === 'opaque' || outputChanges.length > 0 ? 'unknown' : 'unchanged',
    outputChanges, evidence, samples: observed,
  };
}

async function checkConsumer<Schema extends AnyStandardSchema>(schema: Schema,
  consume: (value: InferStandardOutput<Schema>) => void | Promise<void>, value: unknown,
): Promise<FormOutputConsumerSampleStatus> {
  let validated;
  try {
    validated = await validateStandard(schema, value);
  } catch {
    return 'consumer-validator-error';
  }
  if (validated.issues !== undefined) return 'consumer-rejected';
  try {
    await consume(validated.value);
    return 'passed';
  } catch {
    return 'consumer-execution-error';
  }
}
