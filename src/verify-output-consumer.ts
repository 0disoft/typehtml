import { realpath } from 'node:fs/promises';
import type { InputDigestSink } from './contract/behavior.ts';
import { decodeStrictJson } from './contract/strict-json.ts';
import { sameAction, type FormActionIdentity } from './form/action-identity.ts';
import { MAX_OUTPUT_CONSUMER_EVIDENCE_BYTES, parseOutputConsumerEvidence, readOutputConsumerFile } from './testing/output-consumer-evidence.ts';
import { readVerificationBytes, recordVerificationParse } from './verify-metrics.ts';

export interface RequiredOutputConsumer {
  readonly comparison: string;
  readonly path: string;
  readonly samples: readonly string[];
  readonly sources: readonly string[];
}

export async function inspectOutputConsumer(root: string, required: RequiredOutputConsumer,
  actions: Readonly<{ baseline: FormActionIdentity; candidate: FormActionIdentity }> | undefined, onInput: InputDigestSink,
) {
  const incomplete = (reason: string, missing?: readonly string[]) =>
    ({ exitCode: 3, result: { status: 'incomplete', reason, ...(missing === undefined ? {} : { missing }) } } as const);
  if (actions === undefined) return incomplete('canonical-comparison-unavailable');
  const directory = await realpath(root);
  async function read(file: string, limit?: number) {
    try {
      const input = await readOutputConsumerFile(directory, file, readVerificationBytes, limit);
      onInput(input.path, input.sha256);
      return input;
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return;
      throw error;
    }
  }
  const evidence = await read(required.path, MAX_OUTPUT_CONSUMER_EVIDENCE_BYTES);
  if (evidence === undefined) return incomplete('evidence-missing');
  recordVerificationParse();
  const saved = parseOutputConsumerEvidence(decodeStrictJson(evidence.bytes, { maxBytes: MAX_OUTPUT_CONSUMER_EVIDENCE_BYTES }));
  if (saved.comparisonId !== required.comparison) return incomplete('comparison-id-mismatch');
  const { formId, actionId, baselineContractSha256, candidateContractSha256 } = saved;
  if (!sameAction(actions.baseline, { formId, actionId, contractSha256: baselineContractSha256 }) ||
      !sameAction(actions.candidate, { formId, actionId, contractSha256: candidateContractSha256 })) {
    return incomplete('action-contract-mismatch');
  }
  const sources = new Map(saved.sources.map(({ path, sha256 }) => [path, sha256]));
  if (sources.size !== required.sources.length || required.sources.some(path => !sources.has(path))) {
    return incomplete('tracked-sources-mismatch');
  }
  for (const path of required.sources) {
    const input = await read(path);
    if (input === undefined) return incomplete('tracked-source-missing', [path]);
    if (input.sha256 !== sources.get(path)) return incomplete('tracked-source-changed', [path]);
    if (input.path === evidence.path) return incomplete('tracked-sources-mismatch');
  }
  const samples = saved.samples.filter(({ status }) => status !== 'passed');
  if (samples.some(({ status }) => status.startsWith('consumer-'))) {
    return { exitCode: 1, result: { status: 'failed', reason: 'consumer-failed', samples } } as const;
  }
  const observed = new Set(saved.samples.map(({ id }) => id));
  const missing = required.samples.filter(id => !observed.has(id));
  if (missing.length > 0) return incomplete('required-samples-missing', missing);
  if (samples.length > 0) return { exitCode: 3, result: { status: 'incomplete', reason: 'samples-unverified', samples } } as const;
  return { exitCode: 0, result: { status: 'verified', samples: saved.samples } } as const;
}
