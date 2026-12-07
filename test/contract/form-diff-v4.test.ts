import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceSha256 } from '../../src/contract/behavior.ts';
import { compareFormFiles, formDiffFailsGate } from '../../src/contract/form-diff.ts';
import { defineWireForm, type WireFormDefinition } from '../../src/form/wire-manifest.ts';

const base = { id: 'order.save', path: '/save', fields: { owner: { type: 'string', required: true, minLength: 1 } } } as const;
const key = { type: 'string', required: true, minLength: 1, maxLength: 16 } as const;
const rows = (minItems: number, maxItems: number): WireFormDefinition =>
  ({ ...base, collections: { rows: { minItems, maxItems, rowKey: 'key', fields: { key } } } });
const files = (maxFiles: number): WireFormDefinition =>
  ({ ...base, uploads: { files: { multiple: true, maxFiles } }, multipart: {} });

async function fixture(run: (compare: (before: WireFormDefinition, after: WireFormDefinition, profile?: 'v4' | 'v3') =>
  ReturnType<typeof compareFormFiles>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'typehtml-compare-v4-'));
  const paths = [join(root, 'before.json'), join(root, 'after.json')] as const;
  try {
    await run(async (before, after, profile = 'v4') => {
      await Promise.all([before, after].map((form, index) => writeFile(paths[index]!, JSON.stringify(defineWireForm(form).definition))));
      return compareFormFiles(...paths, profile);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('v4 replays identical URL-encoded bytes to prove row and body-limit regressions', async () => fixture(async (compare) => {
  const before = rows(0, 3);
  const after = rows(0, 1);
  const bytes = new URLSearchParams([['_bc_csrf', 'fixture'], ['owner', 'x'], ['rows[0].key', '0'], ['rows[1].key', '1']]).toString();
  const report = await compare(before, after);
  expect(report).toMatchObject({ format: 'typehtml-form-diff/4', status: 'breaking', applicationBehavior: 'not-evaluated', changes: [
    { path: '/collections/rows/items', wireEffect: 'breaking', counts: { witnessCount: 2 },
      transportWitness: { contentType: 'application/x-www-form-urlencoded', count: 2, bodySha256: sourceSha256(Buffer.from(bytes)),
        bodyBytes: bytes.length, entries: 4, files: 0, before: 'accepted', after: { code: 'INVALID_KEY', httpStatus: 400 } } },
  ] });
  expect(await compare(rows(0, 3), rows(1, 3))).toMatchObject({ changes: [
    { transportWitness: { count: 0, after: { code: 'MIN_ITEMS' } } },
  ] });
  const capped = { ...base, limits: { maxBytes: 40 } };
  expect(await compare(capped, { ...capped, limits: { maxBytes: 39 } })).toMatchObject({ changes: [
    { path: '/limits/maxBytes', transportWitness: { bodyBytes: 40, after: { code: 'BODY_TOO_LARGE', httpStatus: 413 } } },
  ] });
  const manyRows = rows(0, 100);
  expect(await compare(manyRows, { ...manyRows, limits: { maxEntries: 10 } })).toMatchObject({ changes: [
    { path: '/limits/maxEntries', transportWitness: { entries: 11, after: { code: 'TOO_MANY_ENTRIES' } } },
  ] });
  const noRows = rows(0, 0);
  expect(await compare(noRows, { ...noRows, limits: { maxBytes: 60 } })).toMatchObject({ changes: [
    { path: '/limits/maxBytes', transportWitness: { bodyBytes: 61, after: { code: 'BODY_TOO_LARGE' } } },
  ] });
  expect(await compare(before, after, 'v3')).not.toHaveProperty('changes.0.transportWitness');
}));

test('v4 replays multipart file counts, part counts, content size and body caps', async () => fixture(async (compare) => {
  const before = files(4);
  expect(await compare(before, files(1))).toMatchObject({ changes: [
    { path: '/uploads/files/files', transportWitness: { files: 2, after: { code: 'MAX_FILES' } } },
  ] });
  const multipart = { maxFiles: 4, maxParts: 8, maxBytes: 1024, maxFileBytes: 100, maxTotalFileBytes: 300 };
  const upload = { ...before, multipart };
  const cases = [
    [{ maxParts: 4 }, '/multipart/maxParts', 'TOO_MANY_PARTS'],
    [{ maxFiles: 1 }, '/multipart/maxFiles', 'TOO_MANY_FILES'],
    [{ maxFileBytes: 20 }, '/multipart/maxFileBytes', 'FILE_TOO_LARGE'],
    [{ maxTotalFileBytes: 150 }, '/multipart/maxTotalFileBytes', 'TOTAL_FILES_TOO_LARGE'],
    [{ maxBytes: 800 }, '/multipart/maxBytes', 'BODY_TOO_LARGE'],
  ] as const;
  for (const [patch, path, code] of cases) {
    const next = { ...upload, multipart: { ...multipart, ...patch } };
    const report = await compare(upload, next);
    expect(report).toMatchObject({ status: 'breaking', changes: [{ path, transportWitness: { after: { code, httpStatus: 413 } } }] });
    expect(formDiffFailsGate(report, 'breaking')).toBe(true);
    expect(await compare(upload, next)).toEqual(report);
  }
}));

test('v4 leaves blocked, patterned, and out-of-budget examples unknown', async () => fixture(async (compare) => {
  const cap = { maxEntries: 3 };
  const blocked = await compare({ ...rows(0, 3), limits: cap }, { ...rows(0, 1), limits: cap });
  expect(blocked).toMatchObject({ status: 'unknown', changes: [{ path: '/collections/rows/items', wireEffect: 'unknown' }] });
  expect(blocked).not.toHaveProperty('changes.0.transportWitness');
  expect(formDiffFailsGate(blocked, 'breaking')).toBe(false);
  expect(formDiffFailsGate(blocked, 'any-risk')).toBe(true);
  const constrained = { ...base, fields: { owner: { ...base.fields.owner, pattern: '^x+$' } } };
  expect(await compare(constrained, { ...constrained, limits: { maxBytes: 20 } })).toMatchObject({ status: 'unknown' });
  const large = { ...base, limits: { maxBytes: 600_000, maxValueBytes: 500_000 } };
  expect(await compare(large, { ...large, limits: { ...large.limits, maxBytes: 500_000 } })).toMatchObject({ status: 'unknown' });
}));
