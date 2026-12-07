import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { sourceSha256, type InputDigest, type InputDigestSink } from './contract/behavior.ts';
import { ContractSnapshotCache } from './contract/json-snapshot.ts';
import { inspectFormComparison, formDiffFailsGate } from './contract/form-diff.ts';
import { decodeStrictJson, readBoundedJsonBytes, type JsonObject, type JsonValue } from './contract/strict-json.ts';
import { inspectDoctorEvidence } from './doctor/analyze.ts';
import { CAPTURE_STATE_ID } from './doctor/capture-redaction.ts';
import type { VerifiedProjection } from './doctor/config.ts';
import type { DoctorStateEvidence } from './doctor/types.ts';
import { generateFiles, type GenerationEvidence } from './generate.ts';
import { actionKey, verifyLinks, type ComparedContract, type ContractLink, type ContractLinkResult } from './verify-links.ts';
import { MAX_SUBMISSION_SCENARIOS } from './testing/submission-report.ts';
import { inspectSubmissionFixture, inspectSubmissionSuite, type RequiredSubmissionScenario } from './verify-submission.ts';

type ExitCode = 0 | 1 | 2 | 3;
type Outcome = { exitCode: ExitCode; result: unknown } | { exitCode: 2; error: string };
type Step = Outcome & { kind: 'generation' | 'comparison' | 'doctor' | 'submission' | 'submission-suite'; index?: number; inputs: InputDigest[] };

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'verification failed';
}

function object(value: JsonValue | undefined, path: string, keys: readonly string[]): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new TypeError(`unknown verify option ${path}.${key}`);
  return value;
}

function text(value: JsonValue | undefined, path: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${path} must be a non-empty string`);
  return value;
}

function list(value: JsonValue | undefined, path: string): JsonValue[] {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${path} must be a non-empty array`);
  return value;
}

function stepIndex(value: JsonValue | undefined, length: number, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= length) {
    throw new TypeError(`${path} must index an existing step`);
  }
  return value;
}

function parseLinks(value: JsonValue | undefined, states: readonly string[], generationCount: number, comparisonCount: number): ContractLink[] {
  const selected = new Set(states);
  const usedStates = new Set<string>();
  const keys = new Set<string>();
  const links = list(value, '$.contracts').flatMap((value, index) => {
    const path = `$.contracts[${index}]`;
    const entry = object(value, path, ['generation', 'comparison', 'actions']);
    const generation = stepIndex(entry.generation, generationCount, `${path}.generation`);
    const comparison = stepIndex(entry.comparison, comparisonCount, `${path}.comparison`);
    return list(entry.actions, `${path}.actions`).map((action, actionIndex) => {
      const location = `${path}.actions[${actionIndex}]`;
      const { stateId, formId, actionId } = object(action, location, ['stateId', 'formId', 'actionId']);
      const link = { generation, comparison, stateId: text(stateId, `${location}.stateId`),
        formId: text(formId, `${location}.formId`), actionId: text(actionId, `${location}.actionId`) };
      if (!selected.has(link.stateId)) throw new TypeError(`${location}.stateId must be selected in $.doctor.states`);
      const key = actionKey(link);
      if (keys.has(key)) throw new TypeError(`${location} duplicates a state, form, and action link`);
      keys.add(key);
      usedStates.add(link.stateId);
      return link;
    });
  });
  for (const state of states) if (!usedStates.has(state)) throw new TypeError(`missing contract links for selected state ${JSON.stringify(state)}`);
  return links;
}

function isVerifyV2(value: JsonValue): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && value.format === 'typehtml-verify/2';
}

function parseConfig(value: JsonValue, configPath: string, version2: boolean) {
  const keys = ['format', 'root', 'generation', 'comparisons', 'doctor'];
  const config = object(value, '$', version2 ? [...keys, 'contracts', 'submissionFixtures', 'submissionSuites'] : keys);
  if (!version2 && config.format !== 'typehtml-verify/1') throw new TypeError('unsupported verify config format');
  const root = resolve(dirname(configPath), config.root === undefined ? '.' : text(config.root, '$.root'));
  const toPath = (value: JsonValue | undefined, location: string) => resolve(root, text(value, location));
  const generation = list(config.generation, '$.generation').map((value, index) => {
    const path = `$.generation[${index}]`;
    const step = object(value, path, ['source', 'outDir']);
    return { contractPath: toPath(step.source, `${path}.source`), outDir: toPath(step.outDir, `${path}.outDir`), rootDir: root };
  });
  const comparisons = list(config.comparisons, '$.comparisons').map((value, index) => {
    const path = `$.comparisons[${index}]`;
    const keys = ['before', 'after', 'failOn'];
    const step = object(value, path, version2 ? [...keys, 'profile'] : keys);
    const failOn = step.failOn === undefined ? 'breaking' : step.failOn;
    if (failOn !== 'breaking' && failOn !== 'any-risk') throw new TypeError(`${path}.failOn must be breaking or any-risk`);
    const profile = step.profile === undefined ? 'v2' : step.profile;
    if (profile !== 'v2' && profile !== 'v3' && profile !== 'v4') throw new TypeError(`${path}.profile must be v2, v3 or v4`);
    return { before: toPath(step.before, `${path}.before`), after: toPath(step.after, `${path}.after`), failOn, profile } as const;
  });
  const doctor = object(config.doctor, '$.doctor', ['config', 'states']);
  const states = list(doctor.states, '$.doctor.states').map((value, index) => text(value, `$.doctor.states[${index}]`));
  if (new Set(states).size !== states.length || states.some((state) => !CAPTURE_STATE_ID.test(state))) {
    throw new TypeError('$.doctor.states must contain unique capture state IDs');
  }
  const links = version2 ? parseLinks(config.contracts, states, generation.length, comparisons.length) : undefined;
  const fixtures = config.submissionFixtures === undefined ? [] : list(config.submissionFixtures, '$.submissionFixtures')
    .map((file, index) => toPath(file, `$.submissionFixtures[${index}]`));
  if (new Set(fixtures).size !== fixtures.length) throw new TypeError('submission fixture paths must be unique');
  const suites = config.submissionSuites === undefined ? [] : list(config.submissionSuites, '$.submissionSuites').map((value, index) => {
    const path = '$.submissionSuites[' + index + ']';
    const suite = object(value, path, ['path', 'required']);
    const ids = new Set<string>();
    const required = list(suite.required, path + '.required');
    if (required.length > MAX_SUBMISSION_SCENARIOS) throw new TypeError(path + '.required has too many scenarios');
    return { path: toPath(suite.path, path + '.path'), required: required.map((value, index): RequiredSubmissionScenario => {
      const location = path + '.required[' + index + ']';
      const spec = object(value, location, ['id', 'formId', 'actionId', 'statuses', 'requireUploadCleanup']);
      const id = text(spec.id, location + '.id');
      if (!CAPTURE_STATE_ID.test(id) || ids.has(id.toLowerCase())) throw new TypeError(location + '.id must be a unique scenario ID');
      ids.add(id.toLowerCase());
      const statuses = spec.statuses === undefined ? undefined : list(spec.statuses, location + '.statuses');
      if (statuses !== undefined && (statuses[0] !== 200 || !(
        statuses.length === 2 && (statuses[1] === 422 || statuses[1] === 303) ||
        statuses.length === 3 && statuses[1] === 422 && statuses[2] === 303
      ))) throw new TypeError(location + '.statuses must declare a supported HTTP sequence');
      const requireUploadCleanup = spec.requireUploadCleanup;
      if (requireUploadCleanup !== undefined && typeof requireUploadCleanup !== 'boolean') throw new TypeError(location + '.requireUploadCleanup must be a boolean');
      return { id, formId: text(spec.formId, location + '.formId'), actionId: text(spec.actionId, location + '.actionId'),
        statuses: statuses as number[] | undefined, requireUploadCleanup };
    }) };
  });
  if (new Set([...fixtures, ...suites.map(({ path }) => path)]).size !== fixtures.length + suites.length) {
    throw new TypeError('submission evidence paths must be unique');
  }
  return { root, generation, comparisons, doctor: { config: toPath(doctor.config, '$.doctor.config'), states }, links, fixtures, suites };
}

function report(
  exitCode: ExitCode, config: { path: string; sha256?: string }, steps: Step[], error?: string, links?: ContractLinkResult[],
) {
  return {
    format: links === undefined ? 'typehtml-verify-report/1' as const : 'typehtml-verify-report/2' as const,
    status: ({ 0: 'passed', 1: 'failed', 2: 'error', 3: 'incomplete' } as const)[exitCode],
    exitCode, config, steps, ...(links === undefined ? {} : { links }), ...(error === undefined ? {} : { error }),
  };
}

export function verifyUsageError() {
  return report(2, { path: '<cli>' }, [], 'usage: typehtml verify --config <file>');
}

/** Orchestrate the existing read-only checks and report the exact file digests each used. */
export async function verifyProject(configPath: string) {
  const config: { path: string; sha256?: string } = { path: resolve(configPath) };
  const steps: Step[] = [];
  let links: ContractLinkResult[] | undefined;
  const inputs = new Map<string, string>();
  const changed = new Set<string>();
  const observeInput: InputDigestSink = (path, sha256) => {
    const previous = inputs.get(path);
    if (previous !== undefined && previous !== sha256) changed.add(path);
    inputs.set(path, sha256);
  };
  async function step(kind: Step['kind'], run: (record: InputDigestSink) => Promise<Outcome>, index?: number) {
    const seen = new Map<string, InputDigest>();
    let outcome: Outcome;
    try {
      outcome = await run((path, sha256) => {
        observeInput(path, sha256);
        seen.set(JSON.stringify([path, sha256]), { path, sha256 });
      });
    } catch (error) { outcome = { exitCode: 2, error: message(error) }; }
    const evidence = [...seen.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.sha256.localeCompare(b.sha256));
    steps.push({ kind, ...(index === undefined ? {} : { index }), ...outcome, inputs: evidence });
  }
  try {
    config.path = await realpath(config.path);
    const bytes = await readBoundedJsonBytes(config.path);
    config.sha256 = sourceSha256(bytes);
    observeInput(config.path, config.sha256);
    const value = decodeStrictJson(bytes);
    const version2 = isVerifyV2(value);
    if (version2) links = [];
    const selected = parseConfig(value, config.path, version2);
    const snapshots = new ContractSnapshotCache();
    const generations = new Map<number, GenerationEvidence>();
    const comparisons = new Map<number, ComparedContract>();
    for (const [index, spec] of selected.generation.entries()) {
      await step('generation', async (input) => {
        const result = await generateFiles({ ...spec, check: true }, input, version2 ? (value) => generations.set(index, value) : undefined, snapshots);
        return { exitCode: result.status === 'current' ? 0 : 1, result };
      }, index);
    }
    for (const [index, { before, after, failOn, profile }] of selected.comparisons.entries()) {
      await step('comparison', async (input) => {
        const { report: result, after: current } = await inspectFormComparison(before, after, input, profile, snapshots);
        if (version2) comparisons.set(index, current);
        return { exitCode: formDiffFailsGate(result, failOn) ? 1 : 0, result };
      }, index);
    }
    let captures = new Map<string | null, DoctorStateEvidence['capture']>();
    await step('doctor', async (onInput) => {
      const projections = new Map<string, VerifiedProjection>();
      const result = await inspectDoctorEvidence(selected.doctor.config, {}, {
        onInput, rootBase: selected.root, snapshots, onVerifiedProjection: version2 ? (value) => projections.set(value.actionId, value) : undefined,
      });
      captures = new Map(result.states.map(({ stateId, capture }) => [stateId, capture]));
      const selectedStates = selected.doctor.states.map((stateId) => {
        const evidence = captures.get(stateId);
        return { stateId, status: evidence?.status ?? 'state-missing' };
      });
      const exitCode = result.exitCode !== 0 ? result.exitCode : selectedStates.every(({ status }) => status === 'verified') ? 0 : 3;
      if (selected.links !== undefined) links = verifyLinks(selected.links, selected.doctor.states, result, generations, comparisons, projections);
      return { exitCode, result: { report: result, selectedStates } };
    });
    if (selected.fixtures.length > 0 || selected.suites.length > 0) {
      const actions = new Map(links?.map((link) => [actionKey(link), link]));
      for (const [index, path] of selected.fixtures.entries()) {
        await step('submission', (input) => inspectSubmissionFixture(selected.root, path, captures, actions, input), index);
      }
      for (const [index, { path, required }] of selected.suites.entries()) {
        await step('submission-suite', (input) => inspectSubmissionSuite(selected.root, path, required, captures, actions, input), index);
      }
    }
    if (changed.size > 0) return report(2, config, steps, `Inputs changed during verification: ${JSON.stringify([...changed].sort())}`, links);
    const linkExit = links?.some(({ status }) => status === 'conflict') ? 2 : links?.some(({ status }) => status === 'incomplete') ? 3 : 0;
    const exitCode = ([2, 1, 3] as const).find((code) => linkExit === code || steps.some((step) => step.exitCode === code)) ?? 0;
    return report(exitCode, config, steps, undefined, links);
  } catch (error) { return report(2, config, steps, message(error), links); }
}
