import type { InputDigestSink } from './contract/behavior.ts';
import type { DoctorStateEvidence } from './doctor/types.ts';
import { readBrowserSubmissionReport } from './testing/browser-report.ts';
import { readBrowserSubmissionPairs, type BrowserSubmissionPair } from './testing/browser-pair-report.ts';
import { checkSubmissionCapture, readSubmissionEvidence } from './verify-submission.ts';
import { actionKey, type ContractLinkResult } from './verify-links.ts';
import { sameAction } from './form/action-identity.ts';
import { fingerprint, type VerificationCheckpoint } from './verify-checkpoint.ts';

export type RequiredBrowserScenario = Readonly<{
  readonly id: string;
  readonly formId: string;
  readonly actionId: string;
  readonly captureStateIds: readonly string[];
}> & (Readonly<{ statuses: readonly number[] }> | Readonly<{ location: string }>);

export interface RequiredBrowserEvidence {
  readonly path: string;
  readonly profile: 'v1' | 'v2' | 'v3' | 'v4';
  readonly required: readonly RequiredBrowserScenario[];
}

export async function inspectBrowserEvidence(root: string, { path, profile, required }: RequiredBrowserEvidence,
  states: ReadonlyMap<string | null, DoctorStateEvidence['capture']>, paths: ReadonlyMap<string, string>,
  links: ReadonlyMap<string, ContractLinkResult>, onInput: InputDigestSink, checkpoint?: VerificationCheckpoint,
) {
  let value;
  try { value = await readSubmissionEvidence(root, path, onInput); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { exitCode: 3, result: { status: 'incomplete', reason: 'browser-evidence-missing' } } as const;
    }
    throw error;
  }
  const scenarios = profile === 'v3' || profile === 'v4' ? readBrowserSubmissionPairs(value, profile) : readBrowserSubmissionReport(value, profile);
  const byId = new Map<string, BrowserSubmissionPair | ReturnType<typeof readBrowserSubmissionReport>[number]>(
    scenarios.map((scenario) => [scenario.id, scenario]));
  const checks = required.map((rule) => {
    const { id, formId, actionId, captureStateIds } = rule;
    const scenario = byId.get(id);
    if (scenario === undefined) return { exitCode: 3, result: { status: 'incomplete', reason: 'scenario-missing', scenarioId: id } } as const;
    const digest = profile !== 'v4' || checkpoint === undefined ? undefined :
      fingerprint([rule, scenario, captureStateIds.map(stateId => {
        const link = links.get(actionKey({ stateId, formId, actionId }));
        const state = states.get(stateId);
        return [paths.get(stateId), state?.status, state?.sha256, state?.recordedStatus, link?.status,
          link?.comparedAfter?.actionPath, link?.doctor?.formId, link?.doctor?.source.behaviorSha256];
      })]);
    if (digest !== undefined && checkpoint?.checkScenario(id, digest)) return;
    const conflict = (reason: string, stateId?: string) => ({ exitCode: 2, result: {
      status: 'conflict', reason, scenarioId: id, ...(stateId === undefined ? {} : { stateId }),
    } } as const);
    const posts = 'native' in scenario ? [scenario.native.invalid, scenario.native.success, scenario.enhanced.invalid, scenario.enhanced.success]
      : scenario.steps.filter(({ method }) => method === 'POST');
    if (scenario.formId !== formId || scenario.action.id !== actionId || posts.some(({ path }) => path !== scenario.action.path)) {
      return conflict('browser-action-mismatch');
    }
    let selectedCaptures;
    if ('native' in scenario && 'location' in rule) {
      const { native, enhanced, hostObservations } = scenario;
      if (native.success.location !== rule.location || enhanced.success.location !== rule.location) return conflict('browser-destination-mismatch');
      if (native.initial.path !== enhanced.initial.path || enhanced.initial.path !== enhanced.invalid.dom.path) return conflict('browser-document-path-mismatch');
      const { enhancedSummaryFocused, ...counts } = hostObservations;
      if (Object.values(counts).some((count) => count !== 1)) return conflict('browser-post-count-mismatch');
      if (!enhancedSummaryFocused) return conflict('browser-summary-focus-missing');
      if (profile === 'v4') {
        const identity = links.get(actionKey({ stateId: captureStateIds[0]!, formId, actionId }))?.doctor;
        if (identity?.formId !== formId || scenario.observedActions === undefined ||
          Object.values(scenario.observedActions).some(observed => !sameAction({ formId, actionId, contractSha256: identity.source.behaviorSha256 }, observed))) {
          return conflict('browser-contract-action-mismatch');
        }
      }
      selectedCaptures = [native.initial, native.invalid, enhanced.initial, enhanced.invalid.dom];
    } else if ('steps' in scenario && 'statuses' in rule) {
      if (scenario.steps.length !== rule.statuses.length || scenario.steps.some(({ httpStatus }, index) => httpStatus !== rule.statuses[index])) {
        return conflict('browser-status-sequence-mismatch');
      }
      selectedCaptures = scenario.captures;
    } else {
      return conflict('browser-profile-mismatch');
    }
    if (selectedCaptures.length !== captureStateIds.length || selectedCaptures.some(({ stateId }, index) => stateId !== captureStateIds[index])) {
      return conflict('browser-state-selection-mismatch');
    }
    const captures = selectedCaptures.map((capture) => {
      const check = checkSubmissionCapture(scenario, capture, states, links);
      if (check !== undefined) return { ...check, result: { ...check.result, scenarioId: id } };
      if (paths.get(capture.stateId) !== capture.path) return conflict('browser-capture-path-mismatch', capture.stateId);
    });
    const problem = captures.find((check) => check?.exitCode === 2) ?? captures.find((check) => check !== undefined);
    if (problem === undefined && digest !== undefined) checkpoint?.recordScenario(id, digest);
    return problem;
  });
  return checks.find((check) => check?.exitCode === 2) ?? checks.find((check) => check !== undefined) ??
    { exitCode: 0, result: { status: 'verified', scenarios: required.map(({ id }) => byId.get(id)!) } } as const;
}
