export type SubmissionPhase = 'initial' | 'invalid' | 'corrected';
export type SubmissionRejectionStatus = 403 | 409;

export const initialSubmission = { phase: 'initial', status: 200, capture: 'required' } as const;
export const invalidSubmission = { phase: 'invalid', status: 422, capture: 'required' } as const;
export const correctedSubmission = { phase: 'corrected', status: 303, capture: 'none' } as const;

export function submissionRejection(status: unknown) {
  if (status === 403 || status === 409) return { phase: 'rejected', status, capture: 'optional' } as const;
}

export function submissionSteps(statuses: readonly unknown[], allowRejection: boolean) {
  if (statuses[0] !== initialSubmission.status) return;
  if (statuses.length === 3 && statuses[1] === invalidSubmission.status && statuses[2] === correctedSubmission.status) {
    return [initialSubmission, invalidSubmission, correctedSubmission];
  }
  if (statuses.length !== 2) return;
  if (statuses[1] === invalidSubmission.status) return [initialSubmission, invalidSubmission];
  if (statuses[1] === correctedSubmission.status) return [initialSubmission, correctedSubmission];
  const rejection = allowRejection ? submissionRejection(statuses[1]) : undefined;
  if (rejection !== undefined) return [initialSubmission, rejection];
}
