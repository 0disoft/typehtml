import type { SubmissionTask } from './submission.ts';
import { readStructuredSubmission, STRUCTURED_SUBMISSION_MEDIA_TYPE, type StructuredSubmissionResult } from './submission-response.ts';
import { SubmissionTransportError } from './submission-failure.ts';

export interface BrowserSubmissionOptions {
  /** Called before interception so the host can restrict enhancement to opted-in routes. */
  readonly allowAction?: (url: string) => boolean;
  readonly fetch?: typeof fetch;
  /** Expose typed HTTP and uncertain transport failures. Each call still sends at most once. */
  readonly failureDetails?: boolean;
}

export interface StructuredSubmissionSendOptions {
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly failureDetails?: boolean;
}

/** Send one host-prepared request and decode its structured result. The host owns the destination and request body. */
export async function sendStructuredSubmission(request: Request, options: StructuredSubmissionSendOptions = {}): Promise<StructuredSubmissionResult> {
  let response: Response;
  try { response = options.fetch === undefined ? await globalThis.fetch(request) : await options.fetch(request); }
  catch (cause) {
    if (options.failureDetails !== true) throw cause;
    request.signal.throwIfAborted();
    throw new SubmissionTransportError(cause);
  }
  return readStructuredSubmission(response, new URL(request.url).origin, { failureDetails: options.failureDetails, signal: request.signal });
}

const pendingForms = new WeakSet<HTMLFormElement>();
const submitterSupport = new WeakMap<typeof FormData, boolean>();

function attribute(element: Element, name: string): string | null {
  // Named form controls can mask properties on the form element.
  return Element.prototype.getAttribute.call(element, name);
}

function nativeTarget(form: HTMLFormElement, submitter: HTMLElement | null) {
  if (submitter instanceof HTMLInputElement && submitter.type === 'image') return;
  const option = (name: string) => (submitter === null ? null : attribute(submitter, 'form' + name)) ?? attribute(form, name);
  if (option('method')?.toLowerCase() !== 'post') return;
  const target = option('target') || document.querySelector('base[target]')?.getAttribute('target');
  if (target && target.toLowerCase() !== '_self') return;
  const encoding = option('enctype')?.toLowerCase();
  if (encoding === 'text/plain' || document.characterSet.toLowerCase() !== 'utf-8') return;
  const action = option('action');
  try {
    const url = new URL(action || document.URL, document.baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin || url.username || url.password || url.search || url.hash) return;
    return { url, multipart: encoding === 'multipart/form-data' };
  } catch { return; }
}

function urlEncoded(data: FormData): URLSearchParams {
  const params = new URLSearchParams();
  const normalize = (value: string) => value.replace(/\r\n|[\r\n]/g, '\r\n');
  for (const [name, value] of data) params.append(normalize(name), normalize(typeof value === 'string' ? value : value.name));
  return params;
}

function supportsSubmitter(FormDataConstructor: typeof FormData): boolean {
  const cached = submitterSupport.get(FormDataConstructor);
  if (cached !== undefined) return cached;
  const form = document.createElement('form');
  const button = document.createElement('button');
  button.name = 'typehtml-submitter';
  button.value = 'included';
  form.append(button);
  let supported = false;
  try {
    // Some constructors accept an extra argument without including the button.
    supported = new FormDataConstructor(form, button).get(button.name) === button.value;
  } catch { /* Leave the submission to the browser. */ }
  submitterSupport.set(FormDataConstructor, supported);
  return supported;
}

/** Call synchronously in a submit listener. A started POST is attempted once, with no native replay. */
export function submitNativeForm(event: SubmitEvent, task: Pick<SubmissionTask<StructuredSubmissionResult>, 'run'>,
  options: BrowserSubmissionOptions = {},
): Promise<StructuredSubmissionResult> | undefined {
  const form = event.target;
  if (event.defaultPrevented || !event.cancelable || !(form instanceof HTMLFormElement)) return;
  if (pendingForms.has(form)) { event.preventDefault(); return; }
  const submitter = event.submitter;
  if (submitter === undefined) return;
  const target = nativeTarget(form, submitter);
  if (target === undefined || options.allowAction?.(target.url.href) === false || typeof (options.fetch ?? globalThis.fetch) !== 'function') return;
  const FormDataConstructor = globalThis.FormData;
  if (typeof FormDataConstructor !== 'function' || (submitter !== null && !supportsSubmitter(FormDataConstructor))) return;

  pendingForms.add(form);
  let body: FormData | URLSearchParams;
  try {
    const data = submitter === null ? new FormDataConstructor(form) : new FormDataConstructor(form, submitter);
    body = target.multipart ? data : urlEncoded(data);
  } catch {
    pendingForms.delete(form);
    return;
  }
  event.preventDefault();
  return (async () => {
    try {
      return await task.run(async ({ signal }) => {
        const request = new Request(target.url, { method: 'POST', body, signal, credentials: 'same-origin', mode: 'same-origin',
          redirect: 'error', headers: { Accept: STRUCTURED_SUBMISSION_MEDIA_TYPE } });
        return sendStructuredSubmission(request, options);
      });
    } finally { pendingForms.delete(form); }
  })();
}
