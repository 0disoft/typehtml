import { createSubmissionTask, type SubmissionTaskOptions } from '../form/submission.ts';
import { submit, controlName, type Target, type Result } from './client.ts';
import type { Issue } from './decode.ts';

export interface Enhancement extends SubmissionTaskOptions<Result> {
  actions: readonly Target[];
  send?: (request: Request) => Promise<Response>;
  onInvalid?: (issues: readonly Issue[], result: Extract<Result, { status: 'invalid' }>) => void;
  onSuccess?: (result: Extract<Result, { status: 'success' }>) => void;
  onError?: (error: unknown) => void;
}
export function feedback(submitted: FormData, current: FormData, issues: readonly Issue[]) {
  return issues.filter((issue) => {
    const name = controlName(issue.address);
    if (!name) return true;
    const a = submitted.getAll(name),
      b = current.getAll(name);
    return a.length === b.length && a.every((value, i) => value === b[i]);
  });
}
const attached = new WeakSet<HTMLFormElement>();
export function enhanceForm(form: HTMLFormElement, options: Enhancement) {
  if (attached.has(form)) throw new TypeError('form already enhanced');
  const task = createSubmissionTask<Result>(options);
  const byPath = new Map(options.actions.map((target) => [target.url, target]));
  const marked = new Map<Element, string | null>();
  let disposed = false;
  const clear = () => {
    for (const [element, old] of marked)
      if (element.getAttribute('aria-invalid') === 'true') {
        if (old === null) element.removeAttribute('aria-invalid');
        else element.setAttribute('aria-invalid', old);
      }
    marked.clear();
  };
  const attr = (name: string) => Element.prototype.getAttribute.call(form, name);
  const controls = () =>
    Array.from(
      Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements')!.get!.call(
        form,
      ) as HTMLFormControlsCollection,
    );
  function onSubmit(event: SubmitEvent) {
    if (disposed || event.defaultPrevented || !event.cancelable) return;
    const button = event.submitter;
    const option = (k: string) => button?.getAttribute('form' + k) ?? attr(k);
    if (
      option('method')?.toLowerCase() !== 'post' ||
      !['', '_self'].includes(option('target') ?? '') ||
      button?.getAttribute('type') === 'image'
    )
      return;
    const url = new URL(option('action') || location.href, document.baseURI);
    const target = byPath.get(url.pathname);
    if (
      !target ||
      url.origin !== location.origin ||
      url.search ||
      url.hash ||
      (option('enctype') ?? 'application/x-www-form-urlencoded').toLowerCase() !==
        (target.multipart ? 'multipart/form-data' : 'application/x-www-form-urlencoded')
    )
      return;
    if (task.getSnapshot().pending) {
      event.preventDefault();
      return;
    }
    const data = new FormData(form, button);
    const text = new URLSearchParams();
    if (!target.multipart)
      for (const [key, value] of data) {
        if (typeof value !== 'string') return;
        text.append(key, value.replace(/\r\n?|\n/g, '\r\n'));
      }
    event.preventDefault();
    clear();
    const names = new Set(controls().map((el) => el.getAttribute('name')));
    void task
      .run(({ signal }) => submit(target, target.multipart ? data : text, { signal, send: options.send }))
      .then((result) => {
        if (disposed) return;
        if (result.status === 'success') {
          if (options.onSuccess) options.onSuccess(result);
          else location.assign(result.location);
          return;
        }
        const current = new FormData(form);
        const issues = feedback(data, current, result.issues);
        const invalid = new Set(issues.map((i) => controlName(i.address)).filter((name) => name && names.has(name)));
        for (const el of controls())
          if (invalid.has(el.getAttribute('name') ?? '')) {
            marked.set(el, el.getAttribute('aria-invalid'));
            el.setAttribute('aria-invalid', 'true');
          }
        options.onInvalid?.(issues, result);
      })
      .catch((error) => {
        if (!disposed && task.getSnapshot().status !== 'cancelled') {
          if (options.onError) options.onError(error);
          else EventTarget.prototype.dispatchEvent.call(form, new CustomEvent('typehtml:error', { detail: error }));
        }
      });
  }
  attached.add(form);
  EventTarget.prototype.addEventListener.call(form, 'submit', onSubmit as EventListener);
  return {
    cancel: task.cancel,
    getSnapshot: task.getSnapshot,
    dispose() {
      if (disposed) return;
      disposed = true;
      attached.delete(form);
      task.dispose();
      clear();
      EventTarget.prototype.removeEventListener.call(form, 'submit', onSubmit as EventListener);
    },
  };
}
