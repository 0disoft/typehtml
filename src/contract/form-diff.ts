import { realpath } from 'node:fs/promises';
import { canonicalJson } from './canonical-json.ts';
import { readContractSnapshot, type ContractSnapshotCache } from './json-snapshot.ts';
import { FORM_FORMAT } from '../form/definition.ts';
import { formFromSnapshot } from '../form/manifest.ts';
import { wireFormFromSnapshot, WIRE_FORM_FORMAT, type DefinedWireForm, type WireFormDefinition } from '../form/wire-manifest.ts';
import type { FormReadLimits } from '../runtime/wire.ts';
import type { FormField } from '../form/fields.ts';
import type { InputDigest, InputDigestSink } from './behavior.ts';
import { compareMultipartFileLimit, compareRichDeclarations, type AddFormChange, type CountEvidence } from './form-diff-rich.ts';

type ComparisonProfile = 'v1' | 'v2' | 'v3';
type Effect = 'breaking' | 'compatible' | 'unknown';
type Change = Readonly<{ path: string; effect: Effect; message: string }>;
type DecodedShape = 'changed' | 'unchanged' | 'unknown';
type Field = Readonly<{ required: boolean; rule: FormField }>;
type DeclaredForm = Readonly<{
  source: InputDigest & { behaviorSha256: string };
  format: string; id: string; path: string; fields: ReadonlyMap<string, Field>; limits: Required<FormReadLimits>;
  requestKey: boolean; multipart?: WireFormDefinition['multipart']; collections?: WireFormDefinition['collections'];
  uploads?: WireFormDefinition['uploads']; output?: unknown; rich?: DefinedWireForm;
}>;

async function readDeclaredForm(path: string, onInput?: InputDigestSink, snapshots?: ContractSnapshotCache): Promise<DeclaredForm> {
  const selected = onInput === undefined ? path : await realpath(path);
  const snapshot = await readContractSnapshot(selected, onInput, snapshots);
  const { format } = snapshot;
  if (format === FORM_FORMAT) {
    const { form } = formFromSnapshot(snapshot);
    const required = new Set(form.input.schema.required);
    const fields = new Map(Object.entries(form.input.schema.properties).map(([name, rule]) => [name, { rule, required: required.has(name) }]));
    return { format, id: form.id, path: form.path, fields, limits: form.limits, requestKey: form.definition.protocol !== undefined, output: form.output,
      source: { path: selected, sha256: snapshot.sourceSha256, behaviorSha256: form.behaviorSha256 } };
  }
  if (format === WIRE_FORM_FORMAT) {
    const { form } = wireFormFromSnapshot(snapshot);
    const { multipart, collections, uploads, protocol, limits } = form.definition;
    const fields = new Map(Object.entries(form.prepared.fixedDeclarations).map(([name, { required, ...rule }]) => [name, {
      rule, required: required === true || rule.type === 'array' && (rule.minItems ?? 0) > 0,
    }]));
    return { format, id: form.id, path: form.path, fields, limits, requestKey: protocol !== undefined, multipart, collections, uploads, rich: form,
      source: { path: selected, sha256: snapshot.sourceSha256, behaviorSha256: form.behaviorSha256 } };
  }
  throw new TypeError(`expected ${FORM_FORMAT} or ${WIRE_FORM_FORMAT} manifest`);
}

function equal(before: unknown, after: unknown): boolean {
  return before === after || before !== undefined && after !== undefined && canonicalJson(before) === canonicalJson(after);
}

function pointer(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

function missingValue(field: Field): DecodedShape {
  if (field.required) return 'unchanged';
  const { type } = field.rule;
  return type === 'array' || type === 'boolean' ? 'changed' : 'unchanged';
}

/** Direction is reported only for intervals over an unchanged, supported codec. */
function compareIntervals(before: Field, after: Field): Effect | undefined {
  const { control: _beforeControl, ...oldRule } = before.rule;
  const { control: _afterControl, ...newRule } = after.rule;
  if (equal(oldRule, newRule)) return 'compatible';
  if (oldRule.type === 'string' && newRule.type === 'string') {
    if ([oldRule, newRule].some((rule) => rule.const !== undefined || rule.enum !== undefined || rule.pattern !== undefined)) return;
    return (newRule.minLength ?? 0) > (oldRule.minLength ?? 0)
      || (newRule.maxLength ?? Infinity) < (oldRule.maxLength ?? Infinity) ? 'breaking' : 'compatible';
  }
  if (oldRule.type === 'integer' && newRule.type === 'integer') {
    if ([oldRule, newRule].some((rule) => rule.const !== undefined || rule.enum !== undefined)) return;
    return (newRule.minimum ?? -Number.MAX_SAFE_INTEGER) > (oldRule.minimum ?? -Number.MAX_SAFE_INTEGER)
      || (newRule.maximum ?? Number.MAX_SAFE_INTEGER) < (oldRule.maximum ?? Number.MAX_SAFE_INTEGER) ? 'breaking' : 'compatible';
  }
  if (oldRule.type === 'array' && newRule.type === 'array' && equal(oldRule.items, newRule.items)) {
    const min = (field: Field, minItems = 0) => Math.max(field.required ? 1 : 0, minItems);
    return min(after, newRule.minItems) > min(before, oldRule.minItems)
      || (newRule.maxItems ?? Infinity) < (oldRule.maxItems ?? Infinity) ? 'breaking' : 'compatible';
  }
}

function addComparisons(before: DeclaredForm, after: DeclaredForm, version: ComparisonProfile) {
  const changes: Change[] = [];
  const shapes: DecodedShape[] = [];
  const evidence: (CountEvidence | undefined)[] = [];
  const add: AddFormChange = (path, effect, message, decoded = 'unchanged', counts) => {
    changes.push({ path, effect, message });
    shapes.push(decoded);
    evidence.push(counts);
  };
  if (before.path !== after.path) add('/path', 'breaking', 'Existing forms submit to a different path.');
  if (before.id !== after.id) add('/id', 'unknown', 'The form ID changed. Review Doctor bindings and consumers of generated IDs.');
  if (before.requestKey !== after.requestKey) add('/protocol/requestKey', 'breaking', 'The declared request-key protocol changed.');
  if ((before.multipart === undefined) !== (after.multipart === undefined)) {
    add('/multipart', 'breaking', 'The form requires a different content type.');
  } else if (!equal(before.multipart, after.multipart)) {
    if (version === 'v3' && before.rich !== undefined && after.rich !== undefined) compareMultipartFileLimit(before.rich, after.rich, add, equal);
    else add('/multipart', 'unknown', 'Multipart limits changed. Review existing uploads.');
  }
  for (const key of Object.keys(before.limits).sort() as (keyof FormReadLimits)[]) {
    if (before.limits[key] > after.limits[key]) add(`/limits/${key}`, 'breaking', 'The limit was reduced.');
    else if (before.limits[key] < after.limits[key]) add(`/limits/${key}`, 'compatible', 'The limit was raised for existing submissions.');
  }
  if (before.format !== after.format) {
    add('/format', 'unknown', 'The form profile changed. Field and output compatibility must be reviewed separately.', 'unknown');
  } else {
    for (const name of [...new Set([...before.fields.keys(), ...after.fields.keys()])].sort()) {
      const oldField = before.fields.get(name);
      const newField = after.fields.get(name);
      const path = `${before.format === FORM_FORMAT ? '/input/properties' : '/fields'}/${pointer(name)}`;
      if (newField === undefined) add(path, 'breaking', 'Submissions containing this removed field can be rejected.', missingValue(oldField!));
      else if (oldField === undefined) {
        const shape = missingValue(newField);
        const indexedDefault = version !== 'v1' && shape === 'changed' && name.includes('[');
        add(path, newField.required ? 'breaking' : indexedDefault ? 'unknown' : 'compatible', newField.required ? 'A required field was added.'
          : indexedDefault ? 'A default at a fixed array index can alter array contiguity; review old submissions.'
          : version !== 'v1' && shape === 'changed' ? `An omitted field now decodes to ${newField.rule.type === 'boolean' ? 'false' : '[]'}.` : 'An optional field was added.', shape);
      }
      else {
        if (oldField.required !== newField.required) add(path, newField.required ? 'breaking' : 'compatible', newField.required ? 'The field became required.' : 'The field became optional.');
        if (!equal(oldField.rule, newField.rule)) {
          const effect = version !== 'v1' ? compareIntervals(oldField, newField) : undefined;
          add(path, effect ?? 'unknown', effect === undefined ? 'The field codec or constraints changed.'
            : effect === 'breaking' ? 'A declared input interval narrowed.' : 'The accepted declaration interval was preserved or widened.',
          effect === undefined ? 'unknown' : 'unchanged');
        }
      }
    }
    if (version === 'v3' && before.rich !== undefined && after.rich !== undefined) {
      compareRichDeclarations(before.rich, after.rich, add, equal, pointer);
    } else {
      if (!equal(before.collections, after.collections)) add('/collections', 'unknown', 'Collection declarations changed.', 'unknown');
      if (!equal(before.uploads, after.uploads)) add('/uploads', 'unknown', 'File field declarations changed.', 'unknown');
    }
    if (!equal(before.output, after.output)) add('/output', 'unknown', 'The declared public output changed.');
  }
  const status: Effect = changes.some(({ effect }) => effect === 'breaking') ? 'breaking'
    : changes.some(({ effect }) => effect === 'unknown') ? 'unknown' : 'compatible';
  return { status, changes, shapes, evidence };
}

function formatDiffV1(status: Effect, changes: Change[]) {
  return { format: 'typehtml-form-diff/1' as const, status, scope: 'declared-wire' as const,
    applicationBehavior: 'not-evaluated' as const, changes };
}

function formatDiffV2(status: Effect, changes: Change[], shapes: DecodedShape[]) {
  const decodedShape: DecodedShape = shapes.includes('changed') ? 'changed' : shapes.includes('unknown') ? 'unknown' : 'unchanged';
  return { format: 'typehtml-form-diff/2' as const, status, decodedShape, scope: 'declared-wire-and-decoded-input' as const,
    applicationBehavior: 'not-evaluated' as const, changes: changes.map(({ effect, ...change }, index) => ({
      ...change, wireEffect: effect, decodedShape: shapes[index]!,
    })) };
}

function formatDiffV3(status: Effect, changes: Change[], shapes: DecodedShape[], evidence: readonly (CountEvidence | undefined)[]) {
  const report = formatDiffV2(status, changes, shapes);
  return { ...report, format: 'typehtml-form-diff/3' as const, changes: report.changes.map((change, index) =>
    evidence[index] === undefined ? change : { ...change, counts: evidence[index] },
  ) };
}

type FormDiffV1 = ReturnType<typeof formatDiffV1>;
type FormDiffV2 = ReturnType<typeof formatDiffV2>;
type FormDiffV3 = ReturnType<typeof formatDiffV3>;

/** Compare static declarations. Validator logic and application effects remain opaque. */
export function compareFormFiles(beforePath: string, afterPath: string, version?: 'v1'): Promise<FormDiffV1>;
export function compareFormFiles(beforePath: string, afterPath: string, version: 'v2'): Promise<FormDiffV2>;
export function compareFormFiles(beforePath: string, afterPath: string, version: 'v1' | 'v2'): Promise<FormDiffV1 | FormDiffV2>;
export function compareFormFiles(beforePath: string, afterPath: string, version: 'v3'): Promise<FormDiffV3>;
export function compareFormFiles(beforePath: string, afterPath: string, version: ComparisonProfile): Promise<FormDiffV1 | FormDiffV2 | FormDiffV3>;
export async function compareFormFiles(beforePath: string, afterPath: string, version: ComparisonProfile = 'v1') {
  const [before, after] = await Promise.all([readDeclaredForm(beforePath), readDeclaredForm(afterPath)]);
  const { status, changes, shapes, evidence } = addComparisons(before, after, version);
  if (version === 'v3') return formatDiffV3(status, changes, shapes, evidence);
  return version === 'v1' ? formatDiffV1(status, changes) : formatDiffV2(status, changes, shapes);
}

export async function inspectFormComparison(beforePath: string, afterPath: string, onInput: InputDigestSink, profile: 'v2' | 'v3' = 'v2',
  snapshots?: ContractSnapshotCache,
) {
  const [before, after] = await Promise.allSettled([
    readDeclaredForm(beforePath, onInput, snapshots), readDeclaredForm(afterPath, onInput, snapshots),
  ]);
  if (before.status === 'rejected') throw before.reason;
  if (after.status === 'rejected') throw after.reason;
  const { status, changes, shapes, evidence } = addComparisons(before.value, after.value, profile);
  return { report: profile === 'v3' ? formatDiffV3(status, changes, shapes, evidence) : formatDiffV2(status, changes, shapes),
    after: { ...after.value.source, actionId: after.value.id, actionPath: after.value.path } };
}

export function formDiffFailsGate(
  report: FormDiffV1 | FormDiffV2 | FormDiffV3, gate?: 'breaking' | 'any-risk',
): boolean {
  return gate === 'breaking' && report.status === 'breaking' || gate === 'any-risk' &&
    (report.status !== 'compatible' || 'decodedShape' in report && report.decodedShape !== 'unchanged');
}
