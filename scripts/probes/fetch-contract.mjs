// Run through scripts/fetch-contract-smoke.ts in a disposable consumer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { encodeRowKey, keyedFieldName, rowOrderName, CONTRACT_SUBMISSION_MEDIA_TYPE } from '@0disoft/typehtml/fetch';

const resolveTools = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = resolveTools('miniflare');
const { build } = resolveTools('esbuild');
const cli = './node_modules/@0disoft/typehtml/dist/cli.js';
const generateArgs = [cli, 'generate', '--form', 'form.json', '--out-dir', 'generated', '--with-fetch'];
assert.equal(JSON.parse(execFileSync(process.execPath, generateArgs, { encoding: 'utf8' })).status, 'written');
assert.equal(JSON.parse(execFileSync(process.execPath, [...generateArgs, '--check'], { encoding: 'utf8' })).status, 'current');
const tsc = './node_modules/typescript/bin/tsc';
execFileSync(process.execPath, [tsc, '--project', 'tsconfig.json'], { stdio: 'inherit' });

const original = await readFile('fetch-contract-fixture.mjs', 'utf8');
const server = await build({
  stdin: { contents: original.replace('@0disoft/typehtml/fetch', '@0disoft/typehtml')
    .replace('form-definition.fetch.ts', 'form-definition.ts'), resolveDir: process.cwd(), loader: 'js' },
  bundle: true, format: 'esm', platform: 'node', packages: 'external', write: false,
});
await writeFile('fetch-contract-node.mjs', server.outputFiles[0].text);
const { default: node, origin, token, row, definition } = await import('./fetch-contract-node.mjs');

const descriptionKey = keyedFieldName('items', row, 'description');
const form = (action, reason, csrf = token, item) => {
  const body = new URLSearchParams({ _bc_action: action, _bc_csrf: csrf, reason });
  if (item !== undefined) {
    body.append(rowOrderName('items'), encodeRowKey(row));
    body.append(keyedFieldName('items', row, 'id'), row);
    body.append(keyedFieldName('items', row, 'quantity'), '2');
    if (item.description !== undefined) body.append(descriptionKey, item.description);
  }
  return body.toString();
};
const headers = { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' };
const post = (body, extra = {}) => ({ method: 'POST', headers: { ...headers, ...extra }, body });
const enhanced = { Accept: CONTRACT_SUBMISSION_MEDIA_TYPE };
const preview = form('preview', '');
const named = { description: 'Clips' };
const exact = preview + 'x'.repeat(definition.limits.maxBytes - preview.length);
const cases = [
  ['digests', '/probe/digests', {}, 200],
  ['preview blank', '/purchase', post(preview), 303],
  ['save missing reason and rows', '/purchase', post(form('save', '')), 422],
  ['preview missing description', '/purchase', post(form('preview', '', token, {})), 303],
  ['save missing description', '/purchase', post(form('save', '물품 구매', token, {})), 422],
  ['enhanced blank description', '/purchase', post(form('save', '물품 구매', token, { description: '' }), enhanced), 422],
  ['save keyed row', '/purchase', post(form('save', '물품 구매', token, named)), 303],
  ['enhanced invalid', '/purchase', post(form('save', '', token, named), enhanced), 422],
  ['enhanced success', '/purchase', post(form('save', '물품 구매', token, named), enhanced), 200],
  ['bad CSRF', '/purchase', post(form('preview', '', 'different')), 403],
  ['bad origin', '/purchase', post(preview, { Origin: 'https://different.test' }), 403],
  ['exact byte limit', '/purchase', post(exact), 303],
  ['above byte limit', '/purchase', post(exact + 'x'), 413],
  ['multipart transport', '/purchase', post(preview, { 'Content-Type': 'multipart/form-data; boundary=fixture' }), 415],
  ['chunked overflow', '/probe/stream/overflow', {}, 413],
  ['cancel pending body', '/probe/stream/cancel', {}, 400],
  ['body read timeout', '/probe/stream/timeout', {}, 408],
];
const selected = ['content-type', 'location', 'typehtml-form', 'typehtml-action', 'typehtml-contract', 'vary', 'x-stream-released', 'x-stream-cancelled'];
await writeFile('fetch-contract-cases.json', JSON.stringify({ origin, cases, selected }));
await writeFile('fetch-contract-bun.mjs', `
import { readFile } from 'node:fs/promises';
import app from './fetch-contract-node.mjs';
const { origin, cases, selected } = JSON.parse(await readFile('fetch-contract-cases.json', 'utf8'));
const answers = await Promise.all(cases.map(async ([name, path, init]) => {
  const response = await app.fetch(new Request(origin + path, init));
  return { name, status: response.status, headers: selected.map(header => response.headers.get(header)), body: await response.text() };
}));
console.log(JSON.stringify(answers));
`);

const bundle = await build({
  stdin: { contents: "export { default } from './fetch-contract-fixture.mjs';", resolveDir: process.cwd() },
  bundle: true, format: 'esm', platform: 'browser', write: false, metafile: true,
});
assert.deepEqual(Object.values(bundle.metafile.outputs).flatMap(output => output.imports), []);
const compatibilityDate = '2026-12-04';
const compatibilityFlags = ['no_nodejs_compat', 'no_nodejs_compat_v2'];
const runtimeOptions = { modules: true, script: bundle.outputFiles[0].text, compatibilityDate, compatibilityFlags };
const worker = new Miniflare(convertV4MiniflareOptions?.(runtimeOptions) ?? runtimeOptions);
const run = dispatch => Promise.all(cases.map(async ([name, path, init]) => {
  const response = await dispatch(origin + path, { ...init, redirect: 'manual' });
  return { name, status: response.status, headers: selected.map(header => response.headers.get(header)), body: await response.text() };
}));
try {
  const globals = await worker.dispatchFetch(origin + '/probe/globals');
  assert.deepEqual(await globals.json(), { node: 'undefined', buffer: 'undefined' });
  const [nodeReport, workerReport] = await Promise.all([
    run((url, init) => node.fetch(new Request(url, init))),
    run((url, init) => worker.dispatchFetch(url, init)),
  ]);
  const bunReport = JSON.parse(execFileSync('bun', ['fetch-contract-bun.mjs'], { encoding: 'utf8' }));
  for (const [index, reference] of nodeReport.entries()) {
    assert.deepEqual(bunReport[index], reference, 'Bun: ' + reference.name);
    assert.deepEqual(workerReport[index], reference, 'workerd: ' + reference.name);
  }
  assert.deepEqual(workerReport.map(({ status }) => status), cases.map(([, , , status]) => status));
  const blank = workerReport.find(({ name }) => name === 'enhanced blank description');
  assert.deepEqual(JSON.parse(blank.body).issues.map(issue => issue.field), [descriptionKey]);
  const aborted = workerReport.find(({ name }) => name === 'cancel pending body');
  assert.match(aborted.body, /BODY_READ_ABORTED/);
  assert.deepEqual(aborted.headers.slice(-2), ['true', 'true']);
  console.log(JSON.stringify({ status: 'passed', domTypes: 'passed', cases: workerReport.map(({ name, status }) => ({ name, status })),
    compatibilityDate, compatibilityFlags, bundleBytes: bundle.outputFiles[0].contents.length }));
} finally { await worker.dispose(); }
