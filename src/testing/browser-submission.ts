import { dirname, join } from 'node:path';
import { collectSelectedHtml, writeCaptureBundle, type CaptureWriteOptions, type CollectSelectedHtmlOptions } from '../doctor/capture.ts';
import type { DoctorBindingConfig } from '../doctor/types.ts';
import { validateFormAddress } from '../form/form-options.ts';
import {
  BROWSER_SUBMISSION_FILE, BROWSER_SUBMISSION_FORMAT, BROWSER_SUBMISSION_STEPS, uniqueBrowserEvidenceId,
  type BrowserSubmissionReport,
} from './browser-report.ts';
import { MAX_SUBMISSION_SCENARIOS } from './submission-report.ts';

interface BrowserResponseObservation {
  readonly request: Readonly<{ method: string; url: string }>;
  readonly response: Response;
}
interface BrowserStateObservation extends BrowserResponseObservation {
  readonly stateId: string;
}

export interface BrowserSubmissionEvidenceOptions extends Pick<CollectSelectedHtmlOptions, 'redactFields' | 'signal' | 'timeoutMs' | 'maxBytes' | 'maxTotalBytes'> {
  readonly origin: string;
  readonly javaScriptEnabled: false;
  readonly scenarios: readonly Readonly<{
    id: string;
    binding: DoctorBindingConfig;
    action: Readonly<{ id: string; path: string }>;
    initial: BrowserStateObservation;
    invalid: BrowserStateObservation;
    corrected: BrowserResponseObservation;
  }>[];
}

function observedPath(observation: BrowserResponseObservation, origin: string, method: string, status: number): string {
  const url = new URL(observation.request.url);
  const response = observation.response;
  if (url.origin !== origin || url.username || url.password || url.hash || observation.request.method !== method ||
      !(response instanceof Response) || response.redirected || response.status !== status ||
      response.url !== '' && response.url !== url.href) {
    throw new TypeError('unexpected browser request or response');
  }
  validateFormAddress({ id: 'capture', path: url.pathname });
  return url.pathname;
}

/** Persist host-observed responses using the same redaction and portable Doctor bundle as HTTP captures. */
export async function writeBrowserSubmissionEvidence(options: BrowserSubmissionEvidenceOptions,
  destination: Omit<CaptureWriteOptions, 'verifyEvidence' | 'portable'>,
) {
  const { origin, scenarios, redactFields, signal, timeoutMs, maxBytes, maxTotalBytes } = options;
  const parsedOrigin = new URL(origin);
  if (options.javaScriptEnabled !== false || parsedOrigin.origin !== origin || !['http:', 'https:'].includes(parsedOrigin.protocol) ||
      !Array.isArray(scenarios) || scenarios.length < 1 || scenarios.length > MAX_SUBMISSION_SCENARIOS) {
    throw new TypeError('browser evidence requires one to ' + MAX_SUBMISSION_SCENARIOS + ' no-JavaScript scenarios at one HTTP(S) origin');
  }
  const ids = new Set<string>();
  const states = new Set<string>();
  const responses = new Map<string, Response>();
  const selections: CollectSelectedHtmlOptions['selections'][number][] = [];
  const observed = scenarios.map(({ id, binding, action, initial, invalid, corrected }: BrowserSubmissionEvidenceOptions['scenarios'][number]) => {
    uniqueBrowserEvidenceId(id, ids, 'browser scenario ID');
    validateFormAddress(action);
    validateFormAddress({ id: binding.formId, path: '/' });
    if (action.id !== binding.actionId && !binding.additionalActionIds?.includes(action.id)) {
      throw new TypeError('browser action must belong to the selected form binding');
    }
    const pathFor = (observation: BrowserResponseObservation, step: number) => {
      const { method, status } = BROWSER_SUBMISSION_STEPS[step]!;
      const path = observedPath(observation, origin, method, status);
      if (method === 'POST' && path !== action.path) throw new TypeError('browser submitted to a different action');
      return path;
    };
    const initialPath = pathFor(initial, 0);
    const invalidPath = pathFor(invalid, 1);
    const correctedPath = pathFor(corrected, 2);
    for (const [state, path, expectedStatus] of [[initial, initialPath, 200], [invalid, invalidPath, 422]] as const) {
      const stateId = uniqueBrowserEvidenceId(state.stateId, states, 'browser capture state ID');
      responses.set(stateId, state.response);
      selections.push({ id: stateId, url: origin + path, bindings: [binding], expectedStatus });
    }
    return { id, formId: binding.formId, action: { id: action.id, path: action.path },
      initial: { path: initialPath, stateId: initial.stateId }, invalid: { path: invalidPath, stateId: invalid.stateId }, correctedPath };
  });
  const collection = await collectSelectedHtml({
    selections, allowedOrigins: [origin], redactFields, signal, timeoutMs, maxBytes, maxTotalBytes,
    render: ({ id }) => responses.get(id)!,
  });
  const digests = new Map(collection.snapshots.map(({ id, sha256 }) => [id, sha256]));
  const report: BrowserSubmissionReport = {
    format: BROWSER_SUBMISSION_FORMAT, javaScriptEnabled: false,
    scenarios: observed.map(({ id, formId, action, initial, invalid, correctedPath }) => ({
      id, formId, action, steps: [
        { method: 'GET', httpStatus: 200, ...initial, sha256: digests.get(initial.stateId)! },
        { method: 'POST', httpStatus: 422, ...invalid, sha256: digests.get(invalid.stateId)! },
        { method: 'POST', httpStatus: 303, path: correctedPath },
      ],
    })),
  };
  const saved = await writeCaptureBundle(collection, { ...destination, portable: true, verifyEvidence: true },
    { file: BROWSER_SUBMISSION_FILE, json: JSON.stringify(report, null, 2) });
  return { ...saved, reportPath: join(dirname(saved.configPath), BROWSER_SUBMISSION_FILE), report };
}
