import type { JsonValue } from '../contract/strict-json.ts';
import { CAPTURE_STATE_ID } from '../doctor/capture-redaction.ts';
import { validateFormAddress } from '../form/form-options.ts';
import { MAX_SUBMISSION_SCENARIOS } from './submission-report.ts';
import { correctedSubmission, initialSubmission, invalidSubmission } from './submission-steps.ts';

export const BROWSER_SUBMISSION_FORMAT = 'typehtml-browser-submission/1';
export const BROWSER_SUBMISSION_FILE = 'browser-submissions.json';
export const BROWSER_SUBMISSION_STEPS = [
  { ...initialSubmission, method: 'GET' },
  { ...invalidSubmission, method: 'POST' },
  { ...correctedSubmission, method: 'POST' },
] as const;

type BrowserCapture = Readonly<{ path: string; stateId: string; sha256: string }>;
export interface BrowserSubmissionScenario {
  readonly id: string;
  readonly formId: string;
  readonly action: Readonly<{ id: string; path: string }>;
  readonly steps: readonly [
    BrowserCapture & Readonly<{ method: 'GET'; httpStatus: 200 }>,
    BrowserCapture & Readonly<{ method: 'POST'; httpStatus: 422 }>,
    Readonly<{ method: 'POST'; path: string; httpStatus: 303 }>,
  ];
}

export interface BrowserSubmissionReport {
  readonly format: typeof BROWSER_SUBMISSION_FORMAT;
  readonly javaScriptEnabled: false;
  readonly scenarios: readonly BrowserSubmissionScenario[];
}

function record(value: JsonValue | undefined, keys: readonly string[]) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError('invalid browser submission evidence record');
  }
  return value;
}

export function uniqueBrowserEvidenceId(value: unknown, ids: Set<string>, label: string): string {
  if (typeof value !== 'string' || !CAPTURE_STATE_ID.test(value) || ids.has(value.toLowerCase())) {
    throw new TypeError(label + ' must be a unique evidence ID');
  }
  ids.add(value.toLowerCase());
  return value;
}

export function readBrowserSubmissionReport(value: JsonValue) {
  const report = record(value, ['format', 'javaScriptEnabled', 'scenarios']);
  if (report.format !== BROWSER_SUBMISSION_FORMAT || report.javaScriptEnabled !== false ||
      !Array.isArray(report.scenarios) || report.scenarios.length < 1 || report.scenarios.length > MAX_SUBMISSION_SCENARIOS) {
    throw new TypeError('invalid browser submission evidence profile');
  }
  const ids = new Set<string>();
  const states = new Set<string>();
  return report.scenarios.map((value) => {
    const row = record(value, ['id', 'formId', 'action', 'steps']);
    const id = uniqueBrowserEvidenceId(row.id, ids, 'browser scenario ID');
    const action = record(row.action, ['id', 'path']);
    const { formId, steps: observations } = row;
    if (typeof formId !== 'string' || typeof action.id !== 'string' || typeof action.path !== 'string' ||
        !Array.isArray(observations) || observations.length !== BROWSER_SUBMISSION_STEPS.length) {
      throw new TypeError('invalid browser submission scenario');
    }
    const target = { id: action.id, path: action.path };
    validateFormAddress(target);
    validateFormAddress({ id: formId, path: '/' });
    const captures: { path: string; stateId: string; sha256: string; httpStatus: number }[] = [];
    const steps = BROWSER_SUBMISSION_STEPS.map(({ method, status, capture }, index) => {
      const step = record(observations[index], capture === 'required'
        ? ['method', 'path', 'httpStatus', 'stateId', 'sha256'] : ['method', 'path', 'httpStatus']);
      if (step.method !== method || step.httpStatus !== status || typeof step.path !== 'string') {
        throw new TypeError('invalid browser submission request or status sequence');
      }
      validateFormAddress({ id: formId, path: step.path });
      if (capture === 'required') {
        const stateId = uniqueBrowserEvidenceId(step.stateId, states, 'browser capture state ID');
        if (typeof step.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(step.sha256)) throw new TypeError('invalid browser capture digest');
        captures.push({ path: step.path, stateId, sha256: step.sha256, httpStatus: status });
      }
      return { method, httpStatus: status, path: step.path };
    });
    return { id, formId, action: target, steps, captures };
  });
}
