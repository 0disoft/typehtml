import type { JsonValue } from '../contract/strict-json.ts';
import { CAPTURE_STATE_ID } from '../doctor/capture-redaction.ts';
import { validateFormAddress } from '../form/form-options.ts';

export const SUBMISSION_FIXTURE_FORMAT = 'typehtml-submission-fixture/1';
export type SubmissionPhase = 'initial' | 'invalid' | 'corrected';
export type SubmissionFailure = 'handler-error' | 'unexpected-status' | 'capture-invalid' | 'wrong-secondary-action' |
  'redirect-mismatch' | 'upload-not-observed' | 'upload-cleanup-failed';

export interface FormSubmissionReport {
  readonly format: typeof SUBMISSION_FIXTURE_FORMAT;
  readonly status: 'passed' | 'failed';
  readonly formId: string;
  readonly action: Readonly<{ id: string; path: string }>;
  readonly steps: readonly Readonly<{
    phase: SubmissionPhase;
    httpStatus?: number;
    stateId?: string;
    sha256?: string;
    uploads?: number;
  }>[];
  readonly failure?: Readonly<{ phase: SubmissionPhase; reason: SubmissionFailure }>;
}

function record(value: JsonValue | undefined, keys: readonly string[]) {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !keys.includes(key))) throw new TypeError('invalid submission fixture record');
  return value;
}

/** A passed fixture contains exactly the three observations needed by verify. */
export function readPassedSubmissionReport(value: JsonValue) {
  const report = record(value, ['format', 'status', 'formId', 'action', 'steps', 'failure']);
  if (report.format !== SUBMISSION_FIXTURE_FORMAT || !Array.isArray(report.steps)
      || typeof report.formId !== 'string' || report.formId.length === 0) throw new TypeError('invalid submission fixture report');
  const action = record(report.action, ['id', 'path']);
  if (typeof action.id !== 'string' || typeof action.path !== 'string') throw new TypeError('invalid submission fixture action');
  const target = { id: action.id, path: action.path };
  validateFormAddress(target);
  if (report.status === 'failed') return undefined;
  if (report.status !== 'passed' || report.failure !== undefined || report.steps.length !== 3) throw new TypeError('invalid passed submission fixture');
  const steps = report.steps;
  const captures = (['initial', 'invalid', 'corrected'] as const).flatMap((phase, index) => {
    const row = record(steps[index], ['phase', 'httpStatus', 'stateId', 'sha256', 'uploads']);
    const status = [200, 422, 303][index]!;
    if (row.phase !== phase || row.httpStatus !== status || row.uploads !== undefined &&
        (phase === 'initial' || typeof row.uploads !== 'number' || !Number.isSafeInteger(row.uploads) || row.uploads < 0)) {
      throw new TypeError('invalid submission fixture step');
    }
    if (phase === 'corrected') {
      if (row.stateId !== undefined || row.sha256 !== undefined) throw new TypeError('redirect cannot supply capture evidence');
      return [];
    }
    if (typeof row.stateId !== 'string' || !CAPTURE_STATE_ID.test(row.stateId) ||
        typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new TypeError('invalid submission fixture capture');
    return [{ stateId: row.stateId, sha256: row.sha256, httpStatus: status }];
  });
  if (captures[0]!.stateId.toLowerCase() === captures[1]!.stateId.toLowerCase()) throw new TypeError('submission fixture captures must be distinct');
  return { formId: report.formId, action: target, captures };
}
