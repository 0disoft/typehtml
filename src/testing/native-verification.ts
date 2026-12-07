import { validateNativeFormActions, type NativeFormActions, type NativeFormActionTarget } from '../form/native-actions.ts';
import { validateFormAddress } from '../form/form-options.ts';
import { uniqueBrowserEvidenceId } from './browser-report.ts';
import { MAX_SUBMISSION_SCENARIOS } from './submission-report.ts';
import { fullSubmissionSteps } from './submission-steps.ts';
import type { FormSubmissionFixtureOptions, FormSubmissionScenario } from './submission-fixture.ts';

interface NativeVerificationContract {
  readonly source: string;
  readonly baseline: string;
  readonly outDir: string;
  readonly profile?: 'v2' | 'v3' | 'v4' | 'v5';
  readonly failOn?: 'breaking' | 'any-risk';
}
interface NativeVerificationScenario {
  readonly id: string;
  readonly actionId: string;
  readonly initial: Omit<FormSubmissionFixtureOptions['initial'], 'bindings'>;
  readonly invalid: Omit<FormSubmissionFixtureOptions['invalid'], 'bindings'>;
  readonly corrected: FormSubmissionFixtureOptions['corrected'];
}
export interface NativeFormVerificationOptions {
  /** Keys are the action IDs declared by the native form. */
  readonly contracts: Readonly<Record<string, NativeVerificationContract>>;
  readonly scenarios: readonly NativeVerificationScenario[];
}
export interface NativeVerificationEvidence {
  /** Paths are interpreted relative to the verify config's declared root. */
  readonly doctorConfig: string;
  readonly root?: string;
  readonly submissionReport?: string;
  readonly browserReport?: string;
}

function nonemptyPath(path: string, option: string): string {
  if (typeof path !== 'string' || path.length === 0) throw new TypeError(option + ' must be a non-empty path');
  return path;
}

/** Derive fixture selections and named CI links from the actions the application already renders. */
export function defineNativeFormVerification(primary: NativeFormActionTarget, native: NativeFormActions, options: NativeFormVerificationOptions) {
  const { binding, viewOptions: { additionalActions } } = native;
  validateFormAddress(primary);
  validateNativeFormActions(primary, additionalActions);
  if (binding.actionId !== primary.id || additionalActions.length !== (binding.additionalActionIds?.length ?? 0) ||
      additionalActions.some(({ form }, index) => form.id !== binding.additionalActionIds?.[index])) {
    throw new TypeError('verification actions do not match the native form binding');
  }
  const targets = new Map<string, { path: string; submitter: 'primary' | 'secondary'; skipValidation: boolean }>([
    [primary.id, { path: primary.path, submitter: 'primary', skipValidation: false }],
  ]);
  for (const { form, formNoValidate } of additionalActions) {
    targets.set(form.id, { path: form.path, submitter: 'secondary', skipValidation: formNoValidate ?? false });
  }
  if (Object.keys(options.contracts).length !== targets.size || [...targets.keys()].some((id) => !Object.hasOwn(options.contracts, id))) {
    throw new TypeError('verification requires one explicit contract for each native action');
  }
  const contracts = [...targets.keys()].map((actionId, index) => {
    const mapping = options.contracts[actionId]!;
    const source = nonemptyPath(mapping.source, 'contract source');
    const outDir = nonemptyPath(mapping.outDir, 'generation output');
    const before = nonemptyPath(mapping.baseline, 'baseline contract');
    const id = 'action-' + (index + 1);
    return { actionId, generation: { id, source, outDir },
      comparison: { id, before, after: source, failOn: mapping.failOn ?? 'any-risk', profile: mapping.profile ?? 'v5' } };
  });
  if (new Set(contracts.map(({ generation }) => generation.outDir)).size !== contracts.length) {
    throw new TypeError('native action contracts must have distinct generation outputs');
  }
  if (options.scenarios.length < 1 || options.scenarios.length > MAX_SUBMISSION_SCENARIOS) throw new TypeError('invalid native verification scenario count');
  const ids = new Set<string>();
  const captureIds = new Set<string>();
  const planned = options.scenarios.map(({ id, actionId, initial, invalid, corrected }) => {
    uniqueBrowserEvidenceId(id, ids, 'verification scenario ID');
    uniqueBrowserEvidenceId(initial.id, captureIds, 'verification capture state ID');
    uniqueBrowserEvidenceId(invalid.id, captureIds, 'verification capture state ID');
    const target = targets.get(actionId);
    if (target === undefined) throw new TypeError('verification scenario must select a declared native action');
    return {
      id, formId: binding.formId, action: { id: actionId, path: target.path }, submitter: target.submitter, skipValidation: target.skipValidation,
      initial: { ...initial, bindings: [binding] }, invalid: { ...invalid, bindings: [binding] }, corrected: { ...corrected },
    } satisfies FormSubmissionScenario;
  });
  const required = planned.map(({ id, formId, action, initial, invalid }) =>
    ({ id, formId, actionId: action.id, initialStateId: initial.id, invalidStateId: invalid.id }));
  const states = required.flatMap(({ initialStateId, invalidStateId }) => [initialStateId, invalidStateId]);
  const inputs = contracts.map(({ generation }) => ({ kind: 'form-projection' as const, path: generation.outDir + '/form-check.generated.json' }));
  function config({ doctorConfig, root, submissionReport, browserReport }: NativeVerificationEvidence) {
    return {
      format: 'typehtml-verify/3' as const, ...(root === undefined ? {} : { root }),
      generation: contracts.map(({ generation }) => ({ ...generation })),
      comparisons: contracts.map(({ comparison }) => ({ ...comparison })),
      doctor: { config: nonemptyPath(doctorConfig, 'Doctor config'), states: [...states] },
      contracts: contracts.map(({ actionId, generation, comparison }) => ({ generation: generation.id, comparison: comparison.id,
        actions: states.map((stateId) => ({ stateId, formId: binding.formId, actionId })),
      })),
      ...(submissionReport === undefined ? {} : { submissionSuites: [{
        path: nonemptyPath(submissionReport, 'submission report'),
        required: required.map(({ id, formId, actionId }) => ({ id, formId, actionId, statuses: fullSubmissionSteps.map(({ status }) => status) })),
      }] }),
      ...(browserReport === undefined ? {} : { browserEvidence: {
        path: nonemptyPath(browserReport, 'browser report'), required: required.map((rule) => ({ ...rule })),
      } }),
    };
  }
  const scenarios: readonly FormSubmissionScenario[] = planned;
  return { scenarios, inputs, config };
}
