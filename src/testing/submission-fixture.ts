import { dirname, join } from 'node:path';
import { boundedHtml, collectSelectedHtml, writeCaptureBundle, SUBMISSION_FIXTURE_FILE, type CaptureWriteOptions,
  type RenderedSnapshotSelection, type SelectedRenderedCollection } from '../doctor/capture.ts';
import { CAPTURE_STATE_ID, redactionNames } from '../doctor/capture-redaction.ts';
import { collectFormEntries, findSubmitters, parseHtmlDocument, resolveEffectiveTarget } from '../doctor/html.ts';
import { successLocation } from '../form/boundary.ts';
import { validateFormAddress } from '../form/form-options.ts';
import { createTemporaryUploadStore, type TemporaryUploadStore } from '../form/upload-storage.ts';
import { createFormRequest, type FormTestEntries, type FormTestHandler } from './request.ts';
import { SUBMISSION_FIXTURE_FORMAT, type FormSubmissionReport, type SubmissionFailure, type SubmissionPhase } from './submission-report.ts';

interface UploadCounts { opened: number; disposed: number; failed: number }
export interface FixtureUploadTracker {
  readonly store: TemporaryUploadStore;
  readonly snapshot: () => Readonly<UploadCounts>;
}

/** Wrap the same temporary upload store used by the handler under test. */
export function trackFixtureUploads(store: TemporaryUploadStore = createTemporaryUploadStore()): FixtureUploadTracker {
  const counts: UploadCounts = { opened: 0, disposed: 0, failed: 0 };
  const tracked: TemporaryUploadStore = {
    async open(metadata, signal) {
      const handle = await store.open(metadata, signal);
      counts.opened++;
      let disposal: Promise<void> | undefined;
      return {
        write: (bytes, active) => handle.write(bytes, active), finish: () => handle.finish(),
        dispose() {
          disposal ??= Promise.resolve().then(() => handle.dispose()).then(() => { counts.disposed++; }, (error: unknown) => {
            counts.failed++;
            throw error;
          });
          return disposal;
        },
      };
    },
  };
  return Object.freeze({ store: Object.freeze(tracked), snapshot: () => Object.freeze({ ...counts }) });
}

interface FixtureSubmission {
  readonly entries: FormTestEntries;
  readonly files?: readonly Readonly<{ field: string; contents: Blob; filename: string }>[];
}
type FixtureTarget = Readonly<{ id: string; path: string }>;
type FixtureState = Omit<RenderedSnapshotSelection, 'url'>;

export interface FormSubmissionFixtureOptions {
  readonly handler: FormTestHandler;
  readonly origin?: string;
  readonly headers?: HeadersInit;
  readonly formId: string;
  readonly action: FixtureTarget;
  /** Zero-based position among enabled native submit buttons for the form. */
  readonly submitter: number;
  readonly initial: FixtureState & Readonly<{ path: string }>;
  readonly invalid: FixtureState & FixtureSubmission;
  readonly corrected: FixtureSubmission & Readonly<{ location: string }>;
  readonly uploads?: FixtureUploadTracker;
  readonly redactFields?: readonly string[];
  readonly signal?: AbortSignal;
  /** Whole fixture budget, in milliseconds. */
  readonly timeoutMs?: number;
}

export interface FormSubmissionFixture {
  readonly report: FormSubmissionReport;
  readonly collection?: SelectedRenderedCollection;
}

type Step = FormSubmissionReport['steps'][number];
type SubmittedForm = { multipart: boolean; csrfToken: string; requestKey?: string; submitterEntries: readonly (readonly [string, string])[] };
type NativeSelection = Pick<FormSubmissionFixtureOptions, 'formId' | 'submitter' | 'action'>;
const ownedFixtures = new WeakSet<FormSubmissionFixture>();
const runningUploads = new WeakSet<FixtureUploadTracker>();
const MAX_HTML_BYTES = 2 * 1024 * 1024;

function captureSelection(state: FixtureState): FixtureState {
  return { id: state.id, bindings: state.bindings.map((binding) => ({ ...binding,
    additionalActionIds: binding.additionalActionIds === undefined ? undefined : [...binding.additionalActionIds],
  })) };
}

function submissionValues({ entries, files }: FixtureSubmission): FixtureSubmission {
  return { entries: [...entries].map(([name, value]) => [name, value]), files: files?.map((file) => ({ ...file })) };
}

function selectedForm(html: string, url: string, { formId, submitter, action }: NativeSelection): SubmittedForm | undefined {
  const document = parseHtmlDocument(html, url);
  const matches = document.formIds.get(formId);
  if (matches?.length !== 1 || document.duplicateIds.has(formId)) return;
  const form = matches[0]!;
  const button = findSubmitters(form)[submitter];
  if (button === undefined || button.type === 'image') return;
  const { target } = resolveEffectiveTarget(form, button);
  const primary = resolveEffectiveTarget(form, null).target;
  if (target === null || !target.hasSubmitterOverride || primary === null || target.url.href === primary.url.href ||
      target.method !== 'post' || target.url.href !== new URL(action.path, url).href ||
      !['application/x-www-form-urlencoded', 'multipart/form-data'].includes(target.encoding)) return;
  const { entries } = collectFormEntries(form, button);
  const hidden = (name: string) => entries.filter((entry) => entry.name === name && entry.control.type === 'hidden');
  const csrf = hidden('_bc_csrf');
  const request = hidden('_bc_request');
  if (csrf.length !== 1 || request.length > 1) return;
  return {
    multipart: target.encoding === 'multipart/form-data', csrfToken: csrf[0]!.value, requestKey: request[0]?.value,
    submitterEntries: entries.filter((entry) => entry.via === 'submitter').map(({ name, value }) => [name, value]),
  };
}

function submit(action: FixtureTarget, origin: string, step: FixtureSubmission, form: SubmittedForm, headers: Headers, signal: AbortSignal) {
  const entries = [...step.entries, ...form.submitterEntries];
  const common = { origin, headers, signal, csrfToken: form.csrfToken, requestKey: form.requestKey };
  if (!form.multipart) {
    if ((step.files?.length ?? 0) > 0) return;
    return createFormRequest(action, { ...common, entries });
  }
  const multipart = new FormData();
  for (const [name, value] of entries) multipart.append(name, value);
  for (const { field, contents, filename } of step.files ?? []) multipart.append(field, contents, filename);
  return createFormRequest(action, { ...common, multipart });
}

/** Execute two native submissions against an app-owned handler and save the selected redacted states. */
export async function runFormSubmissionFixture(options: FormSubmissionFixtureOptions): Promise<FormSubmissionFixture> {
  const { handler, formId, submitter, uploads } = options;
  const action = Object.freeze({ id: options.action.id, path: options.action.path });
  validateFormAddress(action);
  const selection = { formId, action, submitter };
  const initial = { ...captureSelection(options.initial), path: options.initial.path };
  const invalid = { ...captureSelection(options.invalid), ...submissionValues(options.invalid) };
  const corrected = { ...submissionValues(options.corrected), location: options.corrected.location };
  for (const state of [initial, invalid]) {
    if (!CAPTURE_STATE_ID.test(state.id) || !state.bindings.some((binding) => binding.formId === formId &&
      binding.actionId !== action.id && binding.additionalActionIds?.includes(action.id))) throw new TypeError('fixture capture must bind the form and its secondary action');
  }
  if (initial.id.toLowerCase() === invalid.id.toLowerCase()) throw new TypeError('fixture capture IDs must be distinct');
  if (!Number.isSafeInteger(submitter) || submitter < 0) throw new TypeError('fixture submitter must index a native button');
  for (const step of [invalid, corrected]) {
    if ((step.files?.length ?? 0) > 0 && uploads === undefined) throw new TypeError('fixture files require a tracked upload store');
    if (step.files?.some(({ filename }) => filename === '')) throw new TypeError('fixture files require nonempty filenames');
    for (const [name] of step.entries) {
      if (name === '_bc_csrf' || name === '_bc_request') throw new TypeError('fixture protocol values come from rendered controls');
    }
  }
  const fields = redactionNames(options.redactFields ?? []).filter((name) => name !== '_bc_csrf' && name !== '_bc_request');
  const headers = new Headers(options.headers);
  headers.set('accept', 'text/html');
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal]);
  const initialRequest = createFormRequest(initial, { method: 'GET', origin: options.origin, headers, signal });
  const origin = new URL(initialRequest.url).origin;
  const expectedLocation = successLocation({ location: corrected.location }, origin);
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new RangeError('invalid fixture time limit');
  if (uploads !== undefined && runningUploads.has(uploads)) throw new TypeError('fixture upload tracker already in use');
  if (uploads !== undefined) runningUploads.add(uploads);
  const steps: Step[] = [];
  let phase: SubmissionPhase = 'initial';
  function finish(failure?: SubmissionFailure, collection?: SelectedRenderedCollection): FormSubmissionFixture {
    const report: FormSubmissionReport = Object.freeze({
      format: SUBMISSION_FIXTURE_FORMAT, status: failure === undefined ? 'passed' : 'failed', formId, action,
      steps: Object.freeze(steps.map((step) => Object.freeze({ ...step }))),
      ...(failure === undefined ? {} : { failure: Object.freeze({ phase, reason: failure }) }),
    });
    const fixture = Object.freeze({ report, ...(collection === undefined ? {} : { collection }) });
    ownedFixtures.add(fixture);
    return fixture;
  }

  async function send(request: Request, expectedStatus: number, expectedFiles?: number) {
    const before = uploads?.snapshot();
    let response: Response | undefined;
    try { response = await handler(request); }
    catch { /* Handler failures are recorded without exposing raw exception messages. */ }
    if (signal.aborted) {
      void response?.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
    }
    const after = uploads?.snapshot();
    const observed = expectedFiles === undefined || before === undefined || after === undefined ? undefined : after.opened - before.opened;
    steps.push({ phase, ...(response === undefined ? {} : { httpStatus: response.status }), ...(observed === undefined ? {} : { uploads: observed }) });
    let error: SubmissionFailure | undefined;
    if (observed !== undefined && (after!.failed !== before!.failed || after!.disposed - before!.disposed !== observed)) error = 'upload-cleanup-failed';
    else if (response === undefined) error = 'handler-error';
    else if (response.redirected || response.status !== expectedStatus) error = 'unexpected-status';
    else if (observed !== undefined && observed !== expectedFiles) error = 'upload-not-observed';
    if (error !== undefined) {
      void response?.body?.cancel().catch(() => undefined);
      return { error };
    }
    return { response: response! };
  }

  async function capture(response: Response, expected: number) {
    try { return { html: await boundedHtml(response, MAX_HTML_BYTES, signal, () => signal.throwIfAborted(), expected) }; }
    catch { return { error: 'capture-invalid' as const }; }
  }

  async function run() {
    const first = await send(initialRequest, 200);
    if (first.error !== undefined) return finish(first.error);
    const entry = await capture(first.response!, 200);
    if (entry.error !== undefined) return finish(entry.error);
    phase = 'invalid';
    const initialForm = selectedForm(entry.html!, initialRequest.url, selection);
    const invalidRequest = initialForm === undefined ? undefined : submit(action, origin, invalid, initialForm, headers, signal);
    if (invalidRequest === undefined) return finish('wrong-secondary-action');
    const rejected = await send(invalidRequest, 422, invalid.files?.length ?? 0);
    if (rejected.error !== undefined) return finish(rejected.error);
    const invalidPage = await capture(rejected.response!, 422);
    if (invalidPage.error !== undefined) return finish(invalidPage.error);
    phase = 'corrected';
    const retryForm = selectedForm(invalidPage.html!, invalidRequest.url, selection);
    const retry = retryForm === undefined || retryForm.multipart !== initialForm?.multipart
      ? undefined : submit(action, origin, corrected, retryForm, headers, signal);
    if (retry === undefined) return finish('wrong-secondary-action');
    const accepted = await send(retry, 303, corrected.files?.length ?? 0);
    if (accepted.error !== undefined) return finish(accepted.error);
    void accepted.response!.body?.cancel().catch(() => undefined);
    if (accepted.response!.headers.get('location') !== expectedLocation) return finish('redirect-mismatch');
    const collection = await collectSelectedHtml({ signal, allowedOrigins: [origin], redactFields: fields,
      selections: [
        { id: initial.id, url: initialRequest.url, expectedStatus: 200, bindings: initial.bindings },
        { id: invalid.id, url: invalidRequest.url, expectedStatus: 422, bindings: invalid.bindings },
      ],
      render: ({ id }) => new Response(id === initial.id ? entry.html : invalidPage.html, {
        status: id === initial.id ? 200 : 422, headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    });
    for (const [index, snapshot] of collection.snapshots.entries()) steps[index] = { ...steps[index]!, stateId: snapshot.id, sha256: snapshot.sha256 };
    return finish(undefined, collection);
  }

  const timer = setTimeout(() => controller.abort(new DOMException('form submission fixture timed out', 'TimeoutError')), timeout);
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
  const work = Promise.resolve().then(() => { signal.throwIfAborted(); return run(); });
  const releaseUploads = () => { if (uploads !== undefined) runningUploads.delete(uploads); };
  void work.then(releaseUploads, releaseUploads);
  try { return await Promise.race([work, stopped]); }
  finally { clearTimeout(timer); signal.removeEventListener('abort', abort!); }
}

/** Atomically write the report beside its redacted HTML and Doctor configuration. */
export async function writeFormSubmissionFixture(fixture: FormSubmissionFixture, options: Omit<CaptureWriteOptions, 'verifyEvidence'>) {
  if (!ownedFixtures.has(fixture) || fixture.report.status !== 'passed' || fixture.collection === undefined) throw new TypeError('only a passed submission fixture can be written with capture evidence');
  const result = await writeCaptureBundle(fixture.collection, { ...options, verifyEvidence: true }, JSON.stringify(fixture.report, null, 2));
  return Object.freeze({ ...result, reportPath: join(dirname(result.configPath), SUBMISSION_FIXTURE_FILE) });
}
