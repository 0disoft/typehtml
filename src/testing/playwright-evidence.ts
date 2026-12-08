import { writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import type { DoctorBindingConfig } from '../doctor/types.ts';
import { writeBrowserSubmissionEvidence, type BrowserSubmissionEvidenceOptionsV4 } from './browser-submission.ts';
import type { defineContractBrowserVerification } from './contract-verification.ts';

interface PlaywrightRequest {
  method(): string;
}
interface PlaywrightResponse {
  request(): PlaywrightRequest;
  url(): string;
  status(): number;
  headerValue(name: string): Promise<string | null>;
  text(): Promise<string>;
}
interface PlaywrightRequests {
  on(event: 'request', listener: (request: PlaywrightRequest) => void): unknown;
  off(event: 'request', listener: (request: PlaywrightRequest) => void): unknown;
}
interface PlaywrightDocument {
  url(): string;
  content(): Promise<string>;
  locator(selector: string): { count(): Promise<number> };
}

/** Copy only headers understood by the evidence recorder. Navigation may discard a body already read by the host. */
export async function observePlaywrightResponse(response: PlaywrightResponse, body?: string | null) {
  const headers = new Headers();
  for (const name of ['content-type', 'location', 'typehtml-form', 'typehtml-action', 'typehtml-contract']) {
    const value = await response.headerValue(name);
    if (value !== null) headers.set(name, value);
  }
  const status = response.status();
  const noBody = status === 204 || status === 205 || status >= 300 && status < 400;
  return {
    request: { method: response.request().method(), url: response.url() },
    response: new Response(body === undefined ? noBody ? null : await response.text() : body, { status, headers }),
  };
}

/** Count all POSTs by the page, including accidental duplicate sends. */
export function trackPlaywrightPosts(page: PlaywrightRequests) {
  let total = 0;
  const listener = (request: PlaywrightRequest) => { if (request.method() === 'POST') total++; };
  page.on('request', listener);
  return { count: () => total, dispose: () => { page.off('request', listener); } };
}

export async function observePlaywrightInvalidDom(page: PlaywrightDocument) {
  const url = page.url();
  const html = await page.content();
  const summaryFocused = await page.locator('[data-typehtml-error-summary]:focus').count() === 1;
  if (url !== page.url()) throw new TypeError('page navigated during the invalid DOM observation');
  return { url, html, summaryFocused };
}

type Observation = Awaited<ReturnType<typeof observePlaywrightResponse>>;
type BrowserFlow = Readonly<{
  initial: Observation;
  invalid: Observation;
  success: Observation & Readonly<{ destinationUrl: string }>;
  invalidPosts: number;
  successPosts: number;
}>;
export interface ContractPlaywrightRecording {
  readonly id: string;
  readonly binding: DoctorBindingConfig;
  readonly native: BrowserFlow;
  readonly enhanced: BrowserFlow & Readonly<{ dom: Awaited<ReturnType<typeof observePlaywrightInvalidDom>> }>;
}

/** Write the paired observations and their matching verify/4 configuration in one step. */
export async function writeContractPlaywrightEvidence(
  plan: ReturnType<typeof defineContractBrowserVerification>,
  options: Omit<BrowserSubmissionEvidenceOptionsV4, 'format' | 'scenarios'> & Readonly<{ recordings: readonly ContractPlaywrightRecording[] }>,
  destination: Readonly<{ root: string; directory: string; configPath: string }>,
) {
  const { recordings, ...context } = options;
  const indexed = new Map(recordings.map(recording => [recording.id, recording]));
  if (indexed.size !== recordings.length || indexed.size !== plan.scenarios.length) throw new TypeError('expected one Playwright recording per scenario');
  const scenarios = plan.scenarios.map(({ id, action, location, captureIds }) => {
    const recording = indexed.get(id);
    if (recording === undefined) throw new TypeError(`missing Playwright recording: ${id}`);
    const { binding, native, enhanced } = recording;
    const { summaryFocused, ...dom } = enhanced.dom;
    return { id, action, binding,
      native: { initial: { ...native.initial, stateId: captureIds.nativeInitialStateId },
        invalid: { ...native.invalid, stateId: captureIds.nativeInvalidStateId }, success: native.success },
      enhanced: { initial: { ...enhanced.initial, stateId: captureIds.enhancedInitialStateId },
        invalid: { ...enhanced.invalid, dom: { ...dom, stateId: captureIds.enhancedDomStateId } },
        success: { ...enhanced.success, location } },
      hostObservations: { nativeInvalidPosts: native.invalidPosts, nativeSuccessPosts: native.successPosts,
        enhancedInvalidPosts: enhanced.invalidPosts, enhancedSuccessPosts: enhanced.successPosts, enhancedSummaryFocused: summaryFocused },
    };
  });
  const configPath = resolve(destination.configPath);
  const root = relative(dirname(configPath), resolve(destination.root)).replaceAll('\\', '/') || '.';
  const saved = await writeBrowserSubmissionEvidence({ ...context, format: 'typehtml-browser-submission/4', scenarios },
    { root: destination.root, directory: destination.directory, inputs: plan.inputs });
  const config = plan.config({ root, doctorConfig: saved.configPath, browserReport: saved.reportPath });
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
  return { config, configPath };
}
