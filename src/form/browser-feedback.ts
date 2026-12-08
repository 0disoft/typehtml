import { captureFormRecovery, recoveryControls, type FormRecoveryOptions, type RecoveryControl } from './browser-recovery.ts';
import { submitNativeForm, type BrowserSubmissionOptions } from './browser-submission.ts';
import type { StructuredSubmissionResult } from './submission-response.ts';
import type { SubmissionTask } from './submission.ts';
import type { FormState } from './state.ts';

export interface NativeFormFeedbackOptions extends FormRecoveryOptions {
  readonly title?: string;
  readonly fieldErrorClass?: string;
}

const feedbackSelector = '[data-typehtml-field-error]';
const describedBy = (control: RecoveryControl) => control.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];

/** Connect native enhancement and safe recovery to a dedicated mount owned by the application. */
export function createNativeFormFeedback(form: HTMLFormElement, mount: HTMLElement, options: NativeFormFeedbackOptions = {}) {
  const doc = mount.ownerDocument;
  const prior = new Map<RecoveryControl, { id: string; invalid: string | null }>();
  const rendered = new Set<HTMLElement>();

  function clear() {
    mount.replaceChildren();
    const initial = Element.prototype.querySelectorAll.call(form, feedbackSelector);
    const messages = new Set([...initial, ...rendered]);
    const ids = new Set(Array.from(messages, message => message.id).filter(Boolean));
    for (const control of new Set([...recoveryControls(form), ...prior.keys()])) {
      const saved = prior.get(control);
      const current = describedBy(control);
      const remaining = current.filter(id => !ids.has(id) && id !== saved?.id);
      if (remaining.length !== current.length) {
        if (remaining.length > 0) control.setAttribute('aria-describedby', remaining.join(' '));
        else control.removeAttribute('aria-describedby');
      }
      if (control.getAttribute('aria-invalid') === 'true' && (saved !== undefined || remaining.length !== current.length)) {
        if (saved?.invalid == null) control.removeAttribute('aria-invalid');
        else control.setAttribute('aria-invalid', saved.invalid);
      }
    }
    for (const message of messages) message.remove();
    prior.clear();
    rendered.clear();
  }

  function uniqueId(base: string) {
    let id = base;
    for (let index = 2; doc.getElementById(id) !== null; index++) id = `${base}-${index}`;
    return id;
  }

  function show(title: string, state?: FormState) {
    clear();
    const byName = new Map<string, RecoveryControl[]>();
    for (const control of recoveryControls(form)) {
      const group = byName.get(control.name) ?? [];
      group.push(control);
      byName.set(control.name, group);
    }
    const box = doc.createElement('section');
    box.tabIndex = -1;
    box.setAttribute('data-typehtml-error-summary', '');
    box.setAttribute('role', 'alert');
    const heading = doc.createElement('h2');
    heading.id = uniqueId('typehtml-errors-title');
    heading.textContent = title;
    box.setAttribute('aria-labelledby', heading.id);
    box.append(heading);

    if (state !== undefined) {
      // Choice groups and repeated controls have host-specific value semantics.
      for (const [name, value] of Object.entries(state.rawValues)) {
        const group = byName.get(name);
        const field = group?.[0];
        if (group?.length !== 1 || typeof value !== 'string' || field === undefined) continue;
        if (field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type)) continue;
        if (field instanceof HTMLSelectElement && (field.multiple || !Array.from(field.options).some(option => option.value === value))) continue;
        field.value = value;
      }
      if (state.issues.length > 0) {
        const list = doc.createElement('ul');
        for (const issue of state.issues) {
          const item = doc.createElement('li');
          const field = issue.field === null ? undefined : byName.get(issue.field)?.[0];
          if (field?.id) {
            const link = doc.createElement('a');
            link.href = '#' + encodeURIComponent(field.id);
            link.textContent = issue.message;
            item.append(link);
          } else item.textContent = issue.message;
          list.append(item);
        }
        box.append(list);
      }
      for (const [name, messages] of Object.entries(state.fieldErrors)) {
        const group = byName.get(name);
        const last = group?.at(-1);
        if (group === undefined || last === undefined) continue;
        const feedback = doc.createElement('span');
        feedback.id = uniqueId((group[0]?.id || 'typehtml-field') + '-error');
        feedback.setAttribute('data-typehtml-field-error', '');
        if (options.fieldErrorClass !== undefined) feedback.className = options.fieldErrorClass;
        feedback.textContent = messages.join(' ');
        for (const control of group) {
          prior.set(control, { id: feedback.id, invalid: control.getAttribute('aria-invalid') });
          control.setAttribute('aria-invalid', 'true');
          control.setAttribute('aria-describedby', [...describedBy(control), feedback.id].join(' '));
        }
        last.after(feedback);
        rendered.add(feedback);
      }
    }
    mount.append(box);
    box.focus();
  }

  return {
    clear,
    showMessage(title: string) { if (form.isConnected && mount.isConnected) show(title); },
    submit(event: SubmitEvent, task: Pick<SubmissionTask<StructuredSubmissionResult>, 'run'>,
      submission: BrowserSubmissionOptions = {}): Promise<StructuredSubmissionResult> | undefined {
      if (event.target !== form || event.defaultPrevented) return;
      const recovery = captureFormRecovery(form, options);
      return submitNativeForm(event, task, submission)?.then(result => {
        if (result.status === 'invalid' && form.isConnected && mount.isConnected) show(options.title ?? 'Check your entries', recovery.plan(result.state));
        return result;
      });
    },
  };
}
