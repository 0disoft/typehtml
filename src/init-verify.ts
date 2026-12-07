import type { StarterRuntime } from './init.ts';

export function starterVerifyScript(runtime: StarterRuntime, withScenarios = false): string {
  const selection = withScenarios ? `origin, redactFields: ['contact.name'], scenarios,` : `origin, formId: wireForm.id, action: preview, submitter: 1, redactFields: ['contact.name'],
    initial: { id: states[0], path: '/', bindings: [binding] },
    invalid: { id: states[1], entries: [['contact.name', '   '], ['quantity', '2']], bindings: [binding] },
    corrected: {
      entries: [['contact.name', 'Fixture'], ['quantity', '2']],
      location: '/thanks?message=' + encodeURIComponent('Hello Fixture! Quantity: 2') + '&preview=1',
    },`;
  const fixtureType = withScenarios ? 'Suite' : 'Fixture';
  return `import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFormSubmission${fixtureType}, writeFormSubmission${fixtureType}${withScenarios ? ', type FormSubmissionScenario' : ''} } from '@0disoft/typehtml/testing';
import { createApp, origin${withScenarios ? ', nativeActions' : ''} } from './app.ts';
import { wireForm } from './generated/form-definition.ts';
import { wireForm as preview } from './generated-preview/form-definition.ts';

const root = fileURLToPath(new URL('${runtime === 'node' ? '../' : './'}', import.meta.url));
${withScenarios ? NAMED_ACTIONS : `const generation = [
  { source: 'form.json', outDir: 'generated' },
  { source: 'preview.form.json', outDir: 'generated-preview' },
];
const states = ['initial', 'invalid'] as const;
const binding = {
  formId: wireForm.id, actionId: wireForm.id, additionalActionIds: [preview.id],
  required: true, submitterPolicy: 'enumerate-native', constraintMismatchSeverity: 'warning',
} as const;`}

async function verify(): Promise<number> {
  const app = createApp(await readFile(join(root, 'index.html'), 'utf8'));
  let sessionCookie: string | undefined;
  const fixture = await runFormSubmission${fixtureType}({${withScenarios ? "\n    format: 'typehtml-submission-fixture/3'," : ''}
    ${selection}
    async handler(request) {
      if (request.method === 'GET') {
        const response = await app(request);
        sessionCookie = response.headers.get('set-cookie')?.split(';', 1)[0];
        return response;
      }
      if (sessionCookie === undefined) throw new Error('The fixture did not receive a session cookie');
      request.headers.set('cookie', sessionCookie);
      return app(request);
    },
  });
  if (fixture.report.status !== 'passed') {
    console.error(JSON.stringify(fixture.report, null, 2));
    return 1;
  }

  const workspace = await mkdtemp(join(root, '.typehtml-verify-'));
  try {
    const saved = await writeFormSubmission${fixtureType}(fixture, {
      root, directory: join(workspace, 'capture'),
      inputs: generation.map(({ outDir }) => ({ kind: 'form-projection', path: outDir + '/form-check.generated.json' })),
    });
    const config = join(workspace, 'verify.json');
    await writeFile(config, JSON.stringify({
      format: 'typehtml-verify/${withScenarios ? '3' : '2'}', root: '..', generation,
      comparisons: generation.map(({ source${withScenarios ? ', id' : ''} }) => ({${withScenarios ? '\n        id,' : ''}
        before: 'baselines/' + source, after: source, failOn: 'any-risk', profile: '${withScenarios ? 'v4' : 'v3'}',
      })),
      doctor: { config: saved.configPath, states },
      ${withScenarios ? `contracts: targets.map(({ action, outDir }) => ({
        generation: outDir, comparison: outDir,
        actions: states.map((stateId) => ({ stateId, formId: binding.formId, actionId: action.id })),
      })),` : `contracts: [wireForm, preview].map(({ id }, index) => ({
        generation: index, comparison: index,
        actions: states.map((stateId) => ({ stateId, formId: wireForm.id, actionId: id })),
      })),`}
      ${withScenarios ? `submissionSuites: [{ path: saved.reportPath,
        required: scenarios.map(({ id, formId, action }) => ({ id, formId, actionId: action.id, statuses: [200, 422, 303] })),
      }],` : 'submissionFixtures: [saved.reportPath],'}
    }), { flag: 'wx' });

    const manifestPath = createRequire(import.meta.url).resolve('@0disoft/typehtml/package.json');
    const manifest: { bin: { typehtml: string } } = JSON.parse(await readFile(manifestPath, 'utf8'));
    const cli = resolve(dirname(manifestPath), manifest.bin.typehtml);
    const result = spawnSync(process.execPath, [cli, 'verify', '--config', config], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 2;
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

process.exitCode = await verify();
`;
}

const NAMED_ACTIONS = `const { binding, viewOptions } = nativeActions;
const targets = [
  { id: 'final', action: wireForm, submitter: 'primary', source: 'form.json', outDir: 'generated' },
  { id: 'preview', action: preview, submitter: 'secondary', source: 'preview.form.json', outDir: 'generated-preview' },
] as const;
const generation = targets.map(({ source, outDir }) => ({ id: outDir, source, outDir }));
const scenarios: FormSubmissionScenario[] = targets.map(({ id, action, submitter }) => ({
  id, action, submitter, formId: binding.formId,
  skipValidation: viewOptions.additionalActions.find(({ form }) => form.id === action.id)?.formNoValidate ?? false,
  initial: { id: id + '-initial', path: '/', bindings: [binding] },
  invalid: { id: id + '-invalid', entries: [['contact.name', ''], ['quantity', '2']], bindings: [binding] },
  corrected: {
    entries: [['contact.name', 'Fixture'], ['quantity', '2']],
    location: '/thanks?message=' + encodeURIComponent('Hello Fixture! Quantity: 2') + (id === 'preview' ? '&preview=1' : ''),
  },
}));
const states = scenarios.flatMap(({ initial, invalid }) => invalid === undefined ? [initial.id] : [initial.id, invalid.id]);
`;
