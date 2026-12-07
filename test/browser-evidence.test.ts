import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindSchemaForm, defineNativeFormActions, defineNativeFormView, defineWireForm } from '../src/index.ts';
import { generateFiles } from '../src/generate.ts';
import { defineNativeFormVerification, writeBrowserSubmissionEvidence } from '../src/testing/index.ts';
import { verifyProject } from '../src/verify.ts';
import { formatVerifyText } from '../src/verify-format.ts';
import { verifyWorkspace } from '../src/verify-workspace.ts';

const origin = 'https://browser-fixture.test';
const fields = { name: { type: 'string', required: true } } as const;
const save = defineWireForm({ id: 'profile.save', path: '/save', fields });
const preview = defineWireForm({ id: 'profile.preview', path: '/preview', fields });
const native = defineNativeFormActions(save, {
  additionalActions: [{ form: preview, label: 'Preview', formNoValidate: true }],
});
const identity = { '~standard': { version: 1 as const, vendor: 'fixture', validate: (value: unknown) => ({ value }) } };
const view = defineNativeFormView(bindSchemaForm(save, { input: identity, output: identity }), native.viewOptions);
const contracts = {
  [save.id]: { source: 'save.json', baseline: 'save.json', outDir: 'generated-save' },
  [preview.id]: { source: 'preview.json', baseline: 'preview.json', outDir: 'generated-preview' },
};
const scenarios = [{
  id: 'preview', actionId: preview.id,
  initial: { id: 'initial', path: '/edit' },
  invalid: { id: 'invalid', entries: [['name', '']] as const },
  corrected: { entries: [['name', 'Ada']] as const, location: '/done' },
}];

function observation(path: string, method: string, status: number) {
  return {
    request: { url: origin + path + '?transient=fixture-query', method },
    response: new Response(status === 303 ? null : view.render('fixture-token'), {
      status, headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
  };
}

function browserOptions() {
  return { origin, javaScriptEnabled: false as const, redactFields: ['name'], scenarios: [{
    id: 'preview', binding: native.binding, action: preview,
    initial: { ...observation('/edit', 'GET', 200), stateId: 'initial' },
    invalid: { ...observation('/preview', 'POST', 422), stateId: 'invalid' },
    corrected: observation('/preview', 'POST', 303),
  }] };
}

async function fixture(run: (parent: string, root: string) => Promise<void>) {
  const parent = await mkdtemp(join(tmpdir(), 'typehtml-browser-evidence-'));
  try {
    const root = join(parent, 'app');
    await mkdir(root);
    await run(parent, root);
  } finally { await rm(parent, { recursive: true, force: true }); }
}

test('derives a secondary selection and every Doctor link from the native action declaration', () => {
  const plan = defineNativeFormVerification(save, native, { contracts, scenarios });
  expect(plan.scenarios[0]).toMatchObject({ submitter: 'secondary', skipValidation: true, action: { id: preview.id, path: preview.path },
    invalid: { bindings: [native.binding] } });
  const config = plan.config({ doctorConfig: 'capture/doctor.config.json', submissionReport: 'suite.json' });
  expect(config.contracts.map((item) => [item.generation, item.comparison, item.actions.map(({ actionId }) => actionId)])).toEqual([
    ['action-1', 'action-1', [save.id, save.id]], ['action-2', 'action-2', [preview.id, preview.id]],
  ]);
  expect(config.submissionSuites?.[0]?.required[0]).toEqual({ id: 'preview', formId: save.id, actionId: preview.id, statuses: [200, 422, 303] });
  expect(Object.hasOwn(config, 'browserEvidence')).toBe(false);
  expect(() => defineNativeFormVerification(save, native, { contracts: { [save.id]: contracts[save.id]! }, scenarios })).toThrow('explicit contract');
});

test('checks portable browser evidence in a workspace and detects a semantic or digest mismatch', async () => fixture(async (parent, root) => {
  const plan = defineNativeFormVerification(save, native, { contracts, scenarios });
  const config = plan.config({ doctorConfig: 'capture/doctor.config.json', browserReport: 'capture/browser-submissions.json' });
  for (const wire of [save, preview]) {
    const action = contracts[wire.id]!;
    const contractPath = join(root, action.source);
    await writeFile(contractPath, JSON.stringify(wire.definition));
    await generateFiles({ contractPath, outDir: join(root, action.outDir), rootDir: root });
  }
  const destination = { root, directory: join(root, 'capture'), inputs: plan.inputs };
  const saved = await writeBrowserSubmissionEvidence(browserOptions(), destination);
  const reportJson = await readFile(saved.reportPath, 'utf8');
  expect(reportJson).not.toContain(origin);
  expect(reportJson).not.toContain('fixture-query');
  expect(await readFile(join(destination.directory, 'invalid.html'), 'utf8')).not.toContain('fixture-token');
  expect(await readFile(join(destination.directory, 'capture-metadata.json'), 'utf8')).not.toContain('fixture-query');
  await writeFile(join(root, 'verify.json'), JSON.stringify(config));

  const relocated = join(parent, 'relocated');
  await rename(root, relocated);
  const evidencePath = join(relocated, 'capture/browser-submissions.json');
  const verifyPath = join(relocated, 'verify.json');
  const workspacePath = join(parent, 'workspace.json');
  await writeFile(workspacePath, JSON.stringify({ format: 'typehtml-verify-workspace/1',
    projects: [{ id: 'app', root: 'relocated', config: 'verify.json' }] }));
  expect(await verifyWorkspace(workspacePath)).toMatchObject({ exitCode: 0, projects: [{
    report: { steps: [{ exitCode: 0 }, { exitCode: 0 }, { exitCode: 0 }, { exitCode: 0 }, { exitCode: 0 },
      { kind: 'browser-evidence', exitCode: 0, result: { status: 'verified' } }],
    },
  }] });

  const [scenario] = saved.report.scenarios;
  const [initial, invalid, corrected] = scenario!.steps;
  const edits = [
    { steps: [{ ...initial, sha256: '0'.repeat(64) }, invalid, corrected], reason: 'capture-digest-or-status-mismatch' },
    { steps: [{ ...initial, path: '/other' }, invalid, corrected], reason: 'browser-capture-path-mismatch' },
    { steps: [initial, invalid, { ...corrected, path: save.path }], reason: 'browser-action-mismatch' },
  ];
  for (const { steps, reason } of edits) {
    await writeFile(evidencePath, JSON.stringify({ ...saved.report, scenarios: [{ ...scenario, steps }] }));
    const rejected = await verifyProject(verifyPath);
    expect(rejected.exitCode).toBe(2);
    expect(rejected.steps.at(-1)).toMatchObject({ kind: 'browser-evidence', result: { status: 'conflict', reason, scenarioId: 'preview' } });
    expect(formatVerifyText(rejected)).toContain(reason);
  }
  await writeFile(evidencePath, JSON.stringify({
    ...saved.report, scenarios: [{ ...scenario, steps: [initial, invalid, { ...corrected, httpStatus: 200 }] }],
  }));
  const malformed = await verifyProject(verifyPath);
  expect(malformed.steps.at(-1)).toMatchObject({ kind: 'browser-evidence', exitCode: 2, error: 'invalid browser submission request or status sequence' });
  await rename(evidencePath, evidencePath + '.saved');
  expect((await verifyProject(verifyPath)).steps.at(-1)).toMatchObject({
    kind: 'browser-evidence', exitCode: 3, result: { status: 'incomplete', reason: 'browser-evidence-missing' },
  });
  const { browserEvidence: _browserEvidence, ...withoutBrowser } = config;
  await writeFile(verifyPath, JSON.stringify(withoutBrowser));
  const existing = await verifyProject(verifyPath);
  expect(existing.exitCode).toBe(0);
  expect(existing.steps.some(({ kind }) => kind === 'browser-evidence')).toBe(false);
}));

test('rejects unobserved POST routes before writing browser artifacts', async () => fixture(async (_parent, root) => {
  const options = browserOptions();
  options.scenarios[0]!.corrected = observation(save.path, 'POST', 303);
  const directory = join(root, 'capture');
  await expect(writeBrowserSubmissionEvidence(options, { root, directory, inputs: [
    { kind: 'form-projection', path: 'generated/form-check.generated.json' },
  ] })).rejects.toThrow('different action');
  expect(await Bun.file(join(directory, 'browser-submissions.json')).exists()).toBe(false);
}));
