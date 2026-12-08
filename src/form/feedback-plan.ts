import { captureFormRecovery, recoveryControls, type FormRecovery, type FormRecoveryOptions, type RecoveryControl } from './browser-recovery.ts';
import type { FormState } from './state.ts';

export interface FormFeedbackField {
  readonly name: string;
  readonly messages: readonly string[];
  readonly controlIds: readonly string[];
}

export interface FormFeedbackSummaryItem {
  readonly field: string | null;
  readonly code: string;
  readonly message: string;
  readonly targetId: string | null;
}

/** Data a host can apply to its own markup and controlled inputs. */
export interface FormFeedbackPlan {
  readonly values: Readonly<Record<string, string>>;
  readonly fields: readonly FormFeedbackField[];
  readonly summary: Readonly<{ items: readonly FormFeedbackSummaryItem[]; focus: 'summary' }>;
}

export interface FormFeedbackRecovery {
  /** Resolve against current controls immediately before applying the result. */
  plan(state: FormState): FormFeedbackPlan;
  /** Call after the application commits its summary. */
  focusSummary: FormRecovery['focusSummary'];
}

export interface ResolvedFormFeedback {
  readonly controls: ReadonlyMap<string, readonly RecoveryControl[]>;
  readonly plan: FormFeedbackPlan;
}

function makePlan(state: FormState, controls: ReadonlyMap<string, readonly RecoveryControl[]>): FormFeedbackPlan {
  const values: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(state.rawValues)) {
    const group = controls.get(name);
    const field = group?.[0];
    // Choice groups and repeated inputs retain their host-defined semantics.
    if (group?.length !== 1 || typeof value !== 'string' || field === undefined) continue;
    if (field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type)) continue;
    if (field instanceof HTMLSelectElement && (field.multiple || !Array.from(field.options).some(option => option.value === value))) continue;
    values[name] = value;
  }
  const fields: FormFeedbackField[] = [];
  for (const [name, messages] of Object.entries(state.fieldErrors)) {
    const group = controls.get(name);
    if (group === undefined) continue;
    fields.push(Object.freeze({ name, messages, controlIds: Object.freeze(group.map(control => control.id).filter(Boolean)) }));
  }
  const items = state.issues.map(issue => Object.freeze({
    ...issue, targetId: issue.field === null ? null : controls.get(issue.field)?.[0]?.id || null,
  }));
  return Object.freeze({ values: Object.freeze(values), fields: Object.freeze(fields),
    summary: Object.freeze({ items: Object.freeze(items), focus: 'summary' as const }) });
}

export function captureResolvedFormFeedback(form: HTMLFormElement, options: FormRecoveryOptions) {
  const recovery = captureFormRecovery(form, options);
  return {
    resolve(state: FormState): ResolvedFormFeedback {
      const recovered = recovery.plan(state);
      const controls = new Map<string, RecoveryControl[]>();
      for (const control of recoveryControls(form)) {
        const group = controls.get(control.name) ?? [];
        group.push(control);
        controls.set(control.name, group);
      }
      return { controls, plan: makePlan(recovered, controls) };
    },
    focusSummary: recovery.focusSummary,
  };
}

/** Snapshot a form at submit time without installing listeners or changing its DOM. */
export function captureFormFeedback(form: HTMLFormElement, options: FormRecoveryOptions = {}): FormFeedbackRecovery {
  const { resolve, focusSummary } = captureResolvedFormFeedback(form, options);
  return Object.freeze({ plan: (state: FormState) => resolve(state).plan, focusSummary });
}
