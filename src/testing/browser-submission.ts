import { dirname, join } from 'node:path';
import { collectSelectedHtml, writeCaptureBundle, type CaptureWriteOptions, type CollectSelectedHtmlOptions } from '../doctor/capture.ts';
import type { DoctorBindingConfig } from '../doctor/types.ts';
import { validateFormAddress } from '../form/form-options.ts';
import {
  BROWSER_SUBMISSION_FILE, BROWSER_SUBMISSION_FORMAT, BROWSER_SUBMISSION_V2_FORMAT, uniqueBrowserEvidenceId,
  type BrowserSubmissionReport, type BrowserSubmissionReportV2, type BrowserSubmissionScenario, type BrowserSubmissionStep,
} from './browser-report.ts';
import { MAX_SUBMISSION_SCENARIOS } from './submission-report.ts';
import { fullSubmissionSteps, submissionSteps } from './submission-steps.ts';

interface BrowserResponseObservation {
  readonly request: Readonly<{ method: string; url: string }>;
  readonly response: Response;
}
interface BrowserStateObservation extends BrowserResponseObservation {
  readonly stateId: string;
}

interface BrowserSubmissionContext extends Pick<CollectSelectedHtmlOptions, 'redactFields' | 'signal' | 'timeoutMs' | 'maxBytes' | 'maxTotalBytes'> {
  readonly origin: string;
  readonly javaScriptEnabled: false;
}
interface BrowserSubmissionSelection {
  readonly id: string;
  readonly binding: DoctorBindingConfig;
  readonly action: Readonly<{ id: string; path: string }>;
}
export interface BrowserSubmissionEvidenceOptions extends BrowserSubmissionContext {
  readonly scenarios: readonly (BrowserSubmissionSelection & Readonly<{
    initial: BrowserStateObservation;
    invalid: BrowserStateObservation;
    corrected: BrowserResponseObservation;
  }>)[];
}
type BrowserObservation = BrowserResponseObservation & Readonly<{ stateId?: string }>;
export interface BrowserSubmissionEvidenceOptionsV2 extends BrowserSubmissionContext {
  readonly format: typeof BROWSER_SUBMISSION_V2_FORMAT;
  readonly scenarios: readonly (BrowserSubmissionSelection & Readonly<{
    steps: readonly [BrowserStateObservation, BrowserObservation] |
      readonly [BrowserStateObservation, BrowserStateObservation, BrowserObservation];
  }>)[];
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

type BrowserEvidenceDestination = Omit<CaptureWriteOptions, 'verifyEvidence' | 'portable'>;
type SavedBrowserEvidence<Report> = Awaited<ReturnType<typeof writeCaptureBundle>> & { reportPath: string; report: Report };
type ObservationPlan = NonNullable<ReturnType<typeof submissionSteps>>[number];
type ObservedStep = { step: ObservationPlan; path: string; stateId?: string };

function browserStep({ step, path, stateId }: ObservedStep, digests: ReadonlyMap<string, string>): BrowserSubmissionStep {
  const { method, status: httpStatus, capture } = step;
  if (capture !== 'required') return { method, httpStatus, path };
  const sha256 = stateId === undefined ? undefined : digests.get(stateId);
  if (stateId === undefined || sha256 === undefined) throw new Error('browser capture was not collected');
  const evidence = { path, stateId, sha256 };
  if (method === 'GET') return { method, httpStatus, ...evidence };
  return { method, httpStatus, ...evidence };
}

function legacyScenario(scenario: { id: string; formId: string; action: BrowserSubmissionSelection['action']; steps: readonly BrowserSubmissionStep[] }): BrowserSubmissionScenario {
  const [initial, invalid, corrected] = scenario.steps;
  if (initial?.httpStatus !== 200 || invalid?.httpStatus !== 422 || corrected?.httpStatus !== 303) {
    throw new Error('legacy browser capture requires the full submission sequence');
  }
  return { ...scenario, steps: [initial, invalid, { ...corrected, httpStatus: corrected.httpStatus }] };
}

/** Persist host-observed responses using the same redaction and portable Doctor bundle as HTTP captures. */
export function writeBrowserSubmissionEvidence(options: BrowserSubmissionEvidenceOptionsV2,
  destination: BrowserEvidenceDestination): Promise<SavedBrowserEvidence<BrowserSubmissionReportV2>>;
export function writeBrowserSubmissionEvidence(options: BrowserSubmissionEvidenceOptions,
  destination: BrowserEvidenceDestination): Promise<SavedBrowserEvidence<BrowserSubmissionReport>>;
export async function writeBrowserSubmissionEvidence(options: BrowserSubmissionEvidenceOptions | BrowserSubmissionEvidenceOptionsV2,
  destination: BrowserEvidenceDestination,
) {
  const { origin, redactFields, signal, timeoutMs, maxBytes, maxTotalBytes } = options;
  const parsedOrigin = new URL(origin);
  if (options.javaScriptEnabled !== false || parsedOrigin.origin !== origin || !['http:', 'https:'].includes(parsedOrigin.protocol) ||
      !Array.isArray(options.scenarios) || options.scenarios.length < 1 || options.scenarios.length > MAX_SUBMISSION_SCENARIOS) {
    throw new TypeError('browser evidence requires one to ' + MAX_SUBMISSION_SCENARIOS + ' no-JavaScript scenarios at one HTTP(S) origin');
  }
  const ids = new Set<string>();
  const states = new Set<string>();
  const responses = new Map<string, Response>();
  const selections: CollectSelectedHtmlOptions['selections'][number][] = [];
  const extended = 'format' in options;
  if (extended && options.format !== BROWSER_SUBMISSION_V2_FORMAT) throw new TypeError('invalid browser submission evidence profile');
  const scenarios: readonly (BrowserSubmissionSelection & { steps: readonly BrowserObservation[] })[] = extended ? options.scenarios :
    options.scenarios.map(({ id, binding, action, initial, invalid, corrected }) => ({ id, binding, action, steps: [initial, invalid, corrected] }));
  const observed = scenarios.map(({ id, binding, action, steps }) => {
    uniqueBrowserEvidenceId(id, ids, 'browser scenario ID');
    validateFormAddress(action);
    validateFormAddress({ id: binding.formId, path: '/' });
    if (action.id !== binding.actionId && !binding.additionalActionIds?.includes(action.id)) {
      throw new TypeError('browser action must belong to the selected form binding');
    }
    if (!Array.isArray(steps) || steps.length < 2 || steps.length > 3) throw new TypeError('invalid browser submission request or status sequence');
    const plan = extended ? submissionSteps(steps.map((observation: BrowserObservation) => observation?.response?.status), true) : fullSubmissionSteps;
    if (plan === undefined) throw new TypeError('invalid browser submission request or status sequence');
    const observedSteps: ObservedStep[] = plan.map((step, index) => {
      const observation: BrowserObservation = steps[index]!;
      const path = observedPath(observation, origin, step.method, step.status);
      if (step.method === 'POST' && path !== action.path) throw new TypeError('browser submitted to a different action');
      if (step.capture !== 'required') {
        if (extended && observation.stateId !== undefined) throw new TypeError('status-only browser steps cannot supply a capture');
        return { step, path };
      }
      const stateId = uniqueBrowserEvidenceId(observation.stateId, states, 'browser capture state ID');
      responses.set(stateId, observation.response);
      selections.push({ id: stateId, url: origin + path, bindings: [binding], expectedStatus: step.status });
      return { step, path, stateId };
    });
    return { id, formId: binding.formId, action: { id: action.id, path: action.path }, steps: observedSteps };
  });
  const collection = await collectSelectedHtml({
    selections, allowedOrigins: [origin], redactFields, signal, timeoutMs, maxBytes, maxTotalBytes,
    render: ({ id }) => responses.get(id)!,
  });
  const digests = new Map(collection.snapshots.map(({ id, sha256 }) => [id, sha256]));
  const savedScenarios = observed.map(({ steps, ...scenario }) => ({ ...scenario, steps: steps.map((step) => browserStep(step, digests)) }));
  const report: BrowserSubmissionReport | BrowserSubmissionReportV2 = extended
    ? { format: BROWSER_SUBMISSION_V2_FORMAT, javaScriptEnabled: false, scenarios: savedScenarios }
    : { format: BROWSER_SUBMISSION_FORMAT, javaScriptEnabled: false, scenarios: savedScenarios.map(legacyScenario) };
  const saved = await writeCaptureBundle(collection, { ...destination, portable: true, verifyEvidence: true },
    { file: BROWSER_SUBMISSION_FILE, json: JSON.stringify(report, null, 2) });
  return { ...saved, reportPath: join(dirname(saved.configPath), BROWSER_SUBMISSION_FILE), report };
}
