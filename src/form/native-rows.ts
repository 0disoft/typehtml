import { collectionFieldName, createCollectionRows, type CollectionRow, COLLECTION_LIMITS } from './collections.ts';
import type { RawFormValues } from './boundary.ts';
import type { DefinedSchemaForm } from './schema-form.ts';
import { createFormState, type FormState } from './state.ts';
import { getActiveTransportRows, getPreparedFormTransport, resolveTransportField } from './transport.ts';

/** Host-owned row order and defaults, keyed by declared collection and member name. */
type RowDefaults = Readonly<Record<string, RawFormValues[string] | undefined>>;
export type NativeCollectionRows = Readonly<Record<string, readonly CollectionRow<RowDefaults>[] | undefined>>;

export function restoreNativeRows(form: DefinedSchemaForm, state: FormState, rows: NativeCollectionRows) {
  const transport = getPreparedFormTransport(form.fields, form.collections);
  const raw = Object.assign(Object.create(null) as Record<string, RawFormValues[string]>, state.rawValues);
  const active = getActiveTransportRows(transport, Object.keys(raw));
  const submitted = new Map<string, { name: string; index: number; member: string }[]>();
  for (const name of Object.keys(raw)) {
    const row = resolveTransportField(transport, name)?.row;
    if (row === undefined || !Object.hasOwn(rows, row.collection)) continue;
    let fields = submitted.get(row.collection);
    if (fields === undefined) { fields = []; submitted.set(row.collection, fields); }
    fields.push({ name, index: row.index, member: row.member });
  }
  const remaps = new Map<string, ReadonlyMap<number, number>>();
  const hidden = new Set<string>();
  for (const [collection, supplied] of Object.entries(rows)) {
    if (supplied === undefined) continue;
    const group = transport.collections[collection];
    if (group === undefined) throw new TypeError(`unknown form collection: ${collection}`);
    const ordered = createCollectionRows(supplied, group.maxItems);
    for (const row of ordered) {
      for (const member of Object.keys(row.value)) {
        if (!Object.hasOwn(group.fields, member) || member === group.rowKey) throw new TypeError(`invalid collection default: ${member}`);
      }
    }

    const previous = new Map<string, number>();
    for (const index of active[collection]!) {
      const name = collectionFieldName(collection, index, group.rowKey);
      const key = raw[name];
      if (typeof key !== 'string' || key.length === 0 || Array.from(key).length > COLLECTION_LIMITS.maxRowKeyLength
          || previous.has(key) || (state.fieldErrors[name]?.length ?? 0) > 0) break;
      previous.set(key, index);
    }
    // Keep all submitted values and visible key errors if identity is ambiguous.
    if (previous.size !== active[collection]!.length) continue;

    const remap = new Map<number, number>();
    const entries = new Map<number, Record<string, RawFormValues[string]>>();
    for (const { name, index, member } of submitted.get(collection) ?? []) {
      let values = entries.get(index);
      if (values === undefined) { values = Object.create(null) as Record<string, RawFormValues[string]>; entries.set(index, values); }
      values[member] = raw[name]!;
      delete raw[name];
    }
    for (const [index, row] of ordered.entries()) {
      const oldIndex = previous.get(row.key);
      if (oldIndex !== undefined) remap.set(oldIndex, index);
      const values = oldIndex === undefined ? row.value : entries.get(oldIndex)!;
      for (const [member, value] of Object.entries(values)) if (value !== undefined) raw[collectionFieldName(collection, index, member)] = value;
      const keyName = collectionFieldName(collection, index, group.rowKey);
      raw[keyName] = row.key;
      hidden.add(keyName);
    }
    remaps.set(collection, remap);
  }
  if (remaps.size === 0) return { state, hidden };
  const issues = state.issues.map((issue) => {
    if (issue.field === null) return issue;
    const row = resolveTransportField(transport, issue.field)?.row;
    const remap = row === undefined ? undefined : remaps.get(row.collection);
    if (row === undefined || remap === undefined) return issue;
    const index = remap.get(row.index);
    return { ...issue, field: index === undefined ? null : collectionFieldName(row.collection, index, row.member) };
  });
  return { state: createFormState(raw, issues, { locale: state.locale }), hidden };
}
