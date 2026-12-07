import type { InputDigestSink } from './contract/behavior.ts';
import type { DoctorStateEvidence } from './doctor/types.ts';
import { readBrowserSubmissionReport } from './testing/browser-report.ts';
import { checkSubmissionCaptures, readSubmissionEvidence } from './verify-submission.ts';
import type { ContractLinkResult } from './verify-links.ts';

export interface RequiredBrowserScenario {
  readonly id: string;
  readonly formId: string;
  readonly actionId: string;
  readonly initialStateId: string;
  readonly invalidStateId: string;
}

export async function inspectBrowserEvidence(root: string, file: string, required: readonly RequiredBrowserScenario[],
  states: ReadonlyMap<string | null, DoctorStateEvidence['capture']>, paths: ReadonlyMap<string, string>,
  links: ReadonlyMap<string, ContractLinkResult>, onInput: InputDigestSink,
) {
  let value;
  try { value = await readSubmissionEvidence(root, file, onInput); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { exitCode: 3, result: { status: 'incomplete', reason: 'browser-evidence-missing' } } as const;
    }
    throw error;
  }
  const byId = new Map(readBrowserSubmissionReport(value).map((scenario) => [scenario.id, scenario]));
  const checks = required.map(({ id, formId, actionId, initialStateId, invalidStateId }) => {
    const scenario = byId.get(id);
    if (scenario === undefined) return { exitCode: 3, result: { status: 'incomplete', reason: 'scenario-missing', scenarioId: id } } as const;
    const conflict = (reason: string, stateId?: string) => ({ exitCode: 2, result: {
      status: 'conflict', reason, scenarioId: id, ...(stateId === undefined ? {} : { stateId }),
    } } as const);
    if (scenario.formId !== formId || scenario.action.id !== actionId ||
        scenario.steps.some(({ method, path }) => method === 'POST' && path !== scenario.action.path)) {
      return conflict('browser-action-mismatch');
    }
    if (scenario.captures[0]?.stateId !== initialStateId || scenario.captures[1]?.stateId !== invalidStateId) {
      return conflict('browser-state-selection-mismatch');
    }
    const captures = scenario.captures.map((capture) => {
      const check = checkSubmissionCaptures({ ...scenario, captures: [capture] }, states, links);
      if (check !== undefined) return { ...check, result: { ...check.result, scenarioId: id } };
      if (paths.get(capture.stateId) !== capture.path) return conflict('browser-capture-path-mismatch', capture.stateId);
    });
    return captures.find((check) => check?.exitCode === 2) ?? captures.find((check) => check !== undefined);
  });
  return checks.find((check) => check?.exitCode === 2) ?? checks.find((check) => check !== undefined) ??
    { exitCode: 0, result: { status: 'verified', scenarios: required.map(({ id }) => byId.get(id)!) } } as const;
}
