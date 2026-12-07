import { realpath } from 'node:fs/promises';
import { sourceSha256, type InputDigestSink } from './contract/behavior.ts';
import { decodeStrictJson, readBoundedJsonBytes } from './contract/strict-json.ts';
import { withinRoot } from './doctor/config.ts';
import type { DoctorStateEvidence } from './doctor/types.ts';
import { readPassedSubmissionReport } from './testing/submission-report.ts';
import type { ContractLinkResult } from './verify-links.ts';

export async function inspectSubmissionFixture(root: string, file: string, states: readonly DoctorStateEvidence[],
  links: readonly ContractLinkResult[], onInput: InputDigestSink,
) {
  const path = withinRoot(await realpath(root), await realpath(withinRoot(root, file)));
  const bytes = await readBoundedJsonBytes(path);
  onInput(path, sourceSha256(bytes));
  const saved = readPassedSubmissionReport(decodeStrictJson(bytes, { integerOnly: true }));
  if (saved === undefined) return { exitCode: 1, result: { status: 'failed', reason: 'fixture-did-not-pass' } } as const;
  const { captures, action, formId } = saved;
  for (const { stateId, httpStatus, sha256 } of captures) {
    const evidence = states.find((state) => state.stateId === stateId)?.capture;
    const link = links.find((entry) => entry.stateId === stateId && entry.formId === formId && entry.actionId === action.id);
    if (evidence?.status !== 'verified') return { exitCode: 3, result: { status: 'incomplete', reason: 'capture-unverified', stateId } } as const;
    if (evidence.recordedStatus !== httpStatus || evidence.sha256 !== sha256) {
      return { exitCode: 2, result: { status: 'conflict', reason: 'capture-digest-or-status-mismatch', stateId } } as const;
    }
    if (link === undefined || link.comparedAfter !== undefined && link.comparedAfter.actionPath !== action.path) {
      return { exitCode: 2, result: { status: 'conflict', reason: 'fixture-action-mismatch', stateId } } as const;
    }
    if (link.status !== 'verified') return { exitCode: 3, result: { status: 'incomplete', reason: 'contract-unverified', stateId } } as const;
  }
  return { exitCode: 0, result: { status: 'verified', ...saved } } as const;
}
