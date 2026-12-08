import type { StarterRuntime } from './init.ts';
import { NAMED_ACTIONS } from './init-verify.ts';

export function starterBrowserFiles(runtime: StarterRuntime) {
  return { 'client.ts': CLIENT, 'verify-browser.ts': browserVerify(runtime) };
}

export function starterBrowserReadme(run: string): string {
  return `\n## Verify both browser paths\n\nRun \`${run} install:browser\` once, then \`${run} verify:browser\` to test native and enhanced submissions for both buttons. The command starts a loopback fixture, saves redacted evidence in a new \`.typehtml-browser-*\` directory, and uses the installed TypeHTML CLI to check it. Each run prints its evidence path. Use synthetic values in this verification.\n\nThe browser module is built locally and served at \`/client.js\`. It uses the rendered form's actions and keeps value updates and error rendering in the application. With JavaScript disabled, the same buttons submit native HTML.\n`;
}

const CLIENT = String.raw`import { captureFormRecovery, createSubmissionTask, submitNativeForm,
  type StructuredSubmissionResult } from '@0disoft/typehtml/browser';

const scope = document.querySelector<HTMLElement>('[data-submission-scope]');
const form = scope?.querySelector('form');
if (scope && form) {
  const actions = new Set([form.action, ...Array.from(form.querySelectorAll<HTMLButtonElement>('button[formaction]'), button => button.formAction)]);
  const task = createSubmissionTask<StructuredSubmissionResult>();
  const described = new Map<HTMLInputElement, string | null>();
  const clear = () => {
    scope.querySelector('[data-typehtml-error-summary]')?.remove();
    for (const [field, previous] of described) {
      field.removeAttribute('aria-invalid');
      if (previous === null) field.removeAttribute('aria-describedby');
      else field.setAttribute('aria-describedby', previous);
    }
    described.clear();
  };
  const summaryFor = (title: string) => {
    const summary = document.createElement('section');
    summary.tabIndex = -1;
    summary.setAttribute('role', 'alert');
    summary.setAttribute('data-typehtml-error-summary', '');
    const heading = document.createElement('h2');
    heading.textContent = title;
    summary.append(heading);
    return summary;
  };
  form.addEventListener('submit', event => {
    const recovery = captureFormRecovery(form);
    const sent = submitNativeForm(event, task, { allowAction: url => actions.has(url), failureDetails: true });
    if (sent === undefined) return;
    void sent.then(result => {
      if (result.status === 'success') { location.assign(result.location); return; }
      const state = recovery.plan(result.state);
      clear();
      for (const [name, value] of Object.entries(state.rawValues)) {
        const field = form.elements.namedItem(name);
        if (typeof value === 'string' && field instanceof HTMLInputElement) field.value = value;
      }
      const summary = summaryFor('Check the submitted form');
      const list = document.createElement('ul');
      for (const [index, issue] of state.issues.entries()) {
        const item = document.createElement('li');
        item.textContent = issue.message;
        const field = issue.field === null ? null : form.elements.namedItem(issue.field);
        if (field instanceof HTMLInputElement && field.id) {
          const link = document.createElement('a');
          link.href = '#' + encodeURIComponent(field.id);
          link.textContent = issue.message;
          item.replaceChildren(link);
          item.id = form.id + '-browser-error-' + index;
          if (!described.has(field)) described.set(field, field.getAttribute('aria-describedby'));
          const existing = field.getAttribute('aria-describedby');
          field.setAttribute('aria-describedby', existing ? existing + ' ' + item.id : item.id);
          field.setAttribute('aria-invalid', 'true');
        }
        list.append(item);
      }
      summary.append(list);
      scope.prepend(summary);
      recovery.focusSummary(scope);
    }).catch(() => {
      clear();
      scope.prepend(summaryFor('Submission interrupted. Review the form before trying again.'));
      recovery.focusSummary(scope);
    });
  });
  form.dataset.enhanced = 'ready';
}
`;

function browserVerify(runtime: StarterRuntime): string {
  return `import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Response as BrowserResponse } from 'playwright';
import { STRUCTURED_SUBMISSION_MEDIA_TYPE } from '@0disoft/typehtml/browser';
import { toNodeListener } from '@0disoft/typehtml/adapters/node';
import { defineNativeFormVerification, definePairedBrowserVerification, writeBrowserSubmissionEvidence } from '@0disoft/typehtml/testing';
import { createApp, nativeActions } from './app.ts';
import { wireForm } from './generated/form-definition.ts';
import { wireForm as preview } from './generated-preview/form-definition.ts';

const root = fileURLToPath(new URL('${runtime === 'node' ? '../' : './'}', import.meta.url));
${NAMED_ACTIONS}
const paired = definePairedBrowserVerification(plan);
type Scenario = (typeof paired.scenarios)[number];

async function observe(response: BrowserResponse, keepHtml = false) {
  const headers = new Headers();
  for (const name of ['content-type', 'location']) {
    const value = await response.headerValue(name);
    if (value !== null) headers.set(name, value);
  }
  return { request: { method: response.request().method(), url: response.url() },
    response: new Response(keepHtml ? await response.text() : null, { status: response.status(), headers }) };
}

async function exercise(browser: Browser, origin: string, scenario: Scenario, javascript: boolean) {
  const page = await browser.newPage({ javaScriptEnabled: javascript });
  const { captureIds } = scenario;
  let posts = 0;
  page.on('request', request => { if (request.method() === 'POST') posts++; });
  try {
    if (javascript) await page.addInitScript(media => {
      window.fetch = new Proxy(window.fetch, {
        async apply(fetch, receiver: Window, args: Parameters<Window['fetch']>) {
          const response = await fetch.apply(receiver, args);
          if (response.status === 200 && response.headers.get('content-type')?.split(';')[0] === media) {
            const { format, status, location } = await response.clone().json();
            sessionStorage.setItem('typehtml-fixture-success', JSON.stringify({ format, status, location }));
          }
          return response;
        },
      });
    }, STRUCTURED_SUBMISSION_MEDIA_TYPE);

    const opened = await page.goto(new URL(scenario.initial.path, origin).href);
    assert.ok(opened);
    const initial = { ...await observe(opened, true), stateId: javascript ? captureIds.enhancedInitialStateId : captureIds.nativeInitialStateId };
    if (javascript) await page.locator('form[data-enhanced="ready"]').waitFor();
    const name = page.getByRole('textbox', { name: 'Name', exact: true });
    const button = page.getByRole('button', { name: scenario.submitter === 'primary' ? 'Send greeting' : 'Preview greeting', exact: true });
    const responseForAction = () => page.waitForResponse(response => response.url() === origin + scenario.action.path && response.request().method() === 'POST');
    await name.fill('   ');
    const invalidReply = responseForAction();
    await button.click();
    const invalidResponse = await invalidReply;
    assert.equal(invalidResponse.status(), 422);
    if (javascript) await page.locator('[data-typehtml-error-summary]:focus').waitFor();
    else await page.waitForURL(origin + scenario.action.path);
    assert.equal(await name.inputValue(), '   ');
    assert.equal(await name.getAttribute('aria-invalid'), 'true');
    const invalid = await observe(invalidResponse, !javascript);
    const enhancedSummaryFocused = javascript && await page.locator('[data-typehtml-error-summary]:focus').count() === 1;
    const dom = { stateId: captureIds.enhancedDomStateId, url: page.url(), html: javascript ? await page.content() : '' };
    const invalidPosts = posts;

    await name.fill('Fixture');
    const successReply = responseForAction();
    await button.click();
    const successResponse = await successReply;
    assert.equal(successResponse.status(), javascript ? 200 : 303);
    await page.waitForURL(origin + scenario.location);
    const success = { ...await observe(successResponse), destinationUrl: page.url() };
    let location = scenario.location;
    if (javascript) {
      const declared = await page.evaluate(() => JSON.parse(sessionStorage.getItem('typehtml-fixture-success') ?? 'null'));
      assert.equal(declared?.format, 'typehtml-submission-result/1');
      assert.equal(declared?.status, 'success');
      assert.equal(typeof declared?.location, 'string');
      location = declared.location;
    }
    return { initial, invalid, success, location, dom, invalidPosts, successPosts: posts - invalidPosts, enhancedSummaryFocused };
  } finally { await page.close(); }
}

async function verifyBrowser(): Promise<number> {
  const [template, client] = await Promise.all([readFile(join(root, 'index.html'), 'utf8'), readFile(join(root, 'public/client.js'), 'utf8')]);
  const server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  let browser: Browser | undefined;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = 'http://127.0.0.1:' + address.port;
    server.on('request', toNodeListener(createApp(template, client, origin), { origin }));
    browser = await chromium.launch({ headless: true, channel: process.env.TYPEHTML_BROWSER_CHANNEL || undefined });
    const scenarios = [];
    for (const scenario of paired.scenarios) {
      const native = await exercise(browser, origin, scenario, false);
      const enhanced = await exercise(browser, origin, scenario, true);
      scenarios.push({ id: scenario.id, binding: nativeActions.binding, action: scenario.action,
        native: { initial: native.initial, invalid: { ...native.invalid, stateId: scenario.captureIds.nativeInvalidStateId }, success: native.success },
        enhanced: { initial: enhanced.initial, invalid: { ...enhanced.invalid, dom: enhanced.dom },
          success: { ...enhanced.success, location: enhanced.location } },
        hostObservations: { nativeInvalidPosts: native.invalidPosts, nativeSuccessPosts: native.successPosts,
          enhancedInvalidPosts: enhanced.invalidPosts, enhancedSuccessPosts: enhanced.successPosts, enhancedSummaryFocused: enhanced.enhancedSummaryFocused },
      });
    }
    const workspace = await mkdtemp(join(root, '.typehtml-browser-'));
    const saved = await writeBrowserSubmissionEvidence({ format: 'typehtml-browser-submission/3', origin,
      redactFields: ['contact.name', 'quantity'], scenarios,
    }, { root, directory: join(workspace, 'capture'), inputs: paired.inputs });
    const config = join(workspace, 'verify.json');
    await writeFile(config, JSON.stringify(paired.config({ root: '..', doctorConfig: saved.configPath, browserReport: saved.reportPath }), null, 2));
    const manifestPath = createRequire(import.meta.url).resolve('@0disoft/typehtml/package.json');
    const manifest: { bin: { typehtml: string } } = JSON.parse(await readFile(manifestPath, 'utf8'));
    const cli = resolve(dirname(manifestPath), manifest.bin.typehtml);
    console.log('Browser evidence: ' + workspace);
    const result = spawnSync(process.execPath, [cli, 'verify', '--config', config], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 2;
  } finally {
    try { await browser?.close(); }
    finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
  }
}

process.exitCode = await verifyBrowser();
`;
}
