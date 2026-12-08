import type { DefinedSchemaForm } from './schema-form.ts';
import { getPreparedFormTransport, decodeGroupedFormTransport, resolveTransportField, type PreparedFormTransport } from './transport.ts';
import { readUrlEncodedEntries, WireError, type FormEntry } from '../runtime/wire.ts';
import { readMultipartForm, type MultipartReadResult } from './multipart.ts';
import { decodeUploadFields } from './uploads.ts';
import { cloneUploadInput, type TemporaryUploadStore, type UploadedFile } from './upload-storage.ts';
import { fieldPath, groupFormEntries, rawFormValues, type GroupedFormEntries } from './fields.ts';
import { validateStandard, standardIssuesToInputIssues, type InferStandardOutput } from './standard-schema.ts';
import { decodedActionValidator } from './contract-runtime.ts';
import type { BoundaryValidation, RawFormValues } from './boundary.ts';
import type { InputIssue } from '../runtime/input.ts';
import { boundAction } from './contract-runtime.ts';
import { ACTION_FIELD } from './action-selector.ts';
import { contractEntryPolicy, decodeKeyedEntries, stableInvalidState } from './keyed-transport.ts';
import { rowOrderCollection } from './row-address.ts';

const noFiles: ReadonlyMap<string, readonly UploadedFile[]> = new Map();

function assignUpload(root: Record<string, unknown>, name: string, value: unknown): void {
  const path = fieldPath(name);
  let node: Record<string | number, unknown> = root;
  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index]!;
    node[key] ??= typeof path[index + 1] === 'number' ? [] : Object.create(null);
    node = node[key] as Record<string | number, unknown>;
  }
  node[path.at(-1)!] = value;
}
function sparse(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value) && Object.keys(value).length !== value.length) return true;
  return Object.values(value).some(sparse);
}

/** Internal input-only path; it has no authorization or business-operation callbacks. */
export async function validateSchemaEntries<Form extends DefinedSchemaForm>(form: Form, entries: readonly FormEntry[], request: Pick<Request, 'signal'>,
  files: ReadonlyMap<string, readonly UploadedFile[]> = noFiles,
): Promise<BoundaryValidation<InferStandardOutput<Form['input']>>> {
  const transport = getPreparedFormTransport(form.fields, form.collections);
  return validateGroupedSchema(form, transport, groupFormEntries(transport.declarations, entries), request, files);
}

async function validateGroupedSchema<Form extends DefinedSchemaForm>(form: Form, transport: PreparedFormTransport, grouped: GroupedFormEntries,
  request: Pick<Request, 'signal'>, files: ReadonlyMap<string, readonly UploadedFile[]> = noFiles,
): Promise<BoundaryValidation<InferStandardOutput<Form['input']>>> {
  // Fixed indexed text and file slots may fill different rows of one dense array.
  // Check actual holes only after both declared domains have been assembled.
  const hasUploads = Object.keys(form.uploads).length > 0;
  const { validation: decoded } = decodeGroupedFormTransport(transport, grouped, { deferSparseCheck: hasUploads });
  const uploads = decodeUploadFields(form.uploads, files);
  if (!decoded.ok || uploads.issues.length > 0) return {
    ok: false, issues: Object.freeze([...(decoded.ok ? [] : decoded.issues), ...uploads.issues]),
    unknownKeys: decoded.ok ? [] : decoded.unknownKeys,
  };
  const value = hasUploads ? cloneUploadInput(decoded.value) as Record<string, unknown> : decoded.value;
  for (const [name, file] of Object.entries(uploads.value)) assignUpload(value as Record<string, unknown>, name, file);
  if (sparse(value)) return { ok: false, issues: [{ field: null, code: 'SPARSE_ARRAY', message: 'Indexed form values must be contiguous from zero' }], unknownKeys: [] };
  const result = await validateStandard(decodedActionValidator(form) ?? form.input, value, { signal: request.signal, timeoutMs: form.validationTimeoutMs,
    ...(hasUploads ? { cloneInput: cloneUploadInput } : {}),
  });
  if (result.issues === undefined) return { ok: true, value: result.value as InferStandardOutput<Form['input']> };
  const issues = standardIssuesToInputIssues(result.issues).map((issue) => {
    const field = issue.field;
    if (field !== null && (resolveTransportField(transport, field) !== null || Object.hasOwn(form.uploads, field))) return issue;
    for (let index = field?.lastIndexOf('[') ?? -1; index > 0; index = field!.lastIndexOf('[', index - 1)) {
      const array = field!.slice(0, index);
      if (resolveTransportField(transport, array)?.cardinality === 'repeated' || Object.hasOwn(form.uploads, array)) return { ...issue, field: array };
    }
    let parent = field ?? '';
    while (parent !== '') {
      const separator = Math.max(parent.lastIndexOf('.'), parent.lastIndexOf('['));
      if (separator < 0) break;
      parent = parent.slice(0, separator);
      if (Object.hasOwn(form.uploads, parent)) return { ...issue, field: parent };
    }
    return { ...issue, field: null };
  });
  return { ok: false, issues: Object.freeze(issues), unknownKeys: [] };
}

export async function readSchemaRequest<Form extends DefinedSchemaForm>(form: Form, request: Request, acceptRequestKey: boolean, store?: TemporaryUploadStore,
  onLateCleanupError?: (error: unknown) => void,
): Promise<ReturnType<typeof parseSchemaRequest<Form>> & { dispose?: () => Promise<void> }> {
  const wire = await readSchemaTransport(form, request, store, onLateCleanupError);
  try {
    return parseSchemaRequest(form, request, acceptRequestKey, wire, wire.multipart?.dispose);
  } catch (error) {
    if (wire.multipart !== undefined) try { await wire.multipart.dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'multipart protocol and cleanup failed', { cause: error }); }
    throw error;
  }
}

interface SchemaWireRequest { readonly entries: readonly FormEntry[]; readonly multipart?: MultipartReadResult }

export async function readSchemaTransport(form: DefinedSchemaForm, request: Request, store?: TemporaryUploadStore,
  onLateCleanupError?: (error: unknown) => void,
): Promise<SchemaWireRequest> {
  const transport = getPreparedFormTransport(form.fields, form.collections);
  const policy = boundAction(form) === undefined ? transport : contractEntryPolicy(transport);
  if (form.multipart === undefined) return { entries: await readUrlEncodedEntries(request, form.limits, {}, policy) };
  const multipart = await readMultipartForm(request, form.multipart, form.limits, policy, form.uploads, store, onLateCleanupError);
  return { entries: multipart.entries, multipart };
}

export function parseSchemaRequest<Form extends DefinedSchemaForm>(form: Form, request: Request, acceptRequestKey: boolean,
  { entries, multipart }: SchemaWireRequest, dispose?: () => Promise<void>,
) {
  const transport = getPreparedFormTransport(form.fields, form.collections);
  const identity = boundAction(form);
  let csrf: string | undefined;
  let requestKey: string | undefined;
  let action: string | undefined;
  const business: FormEntry[] = [];
  for (const entry of entries) {
    if (entry.key === '_bc_csrf') { csrf = entry.value; continue; }
    if (entry.key === '_bc_request' && acceptRequestKey) { requestKey = entry.value; continue; }
    if (identity !== undefined && entry.key === ACTION_FIELD) { action = entry.value; continue; }
    if (entry.key.startsWith('_') && (identity === undefined || rowOrderCollection(entry.key) === undefined)) throw new WireError(400, entry.key === '_bc_request' ? 'UNEXPECTED_REQUEST_KEY' : entry.key.startsWith('_th_') ? 'LEGACY_PROTOCOL_KEY' : 'UNKNOWN_RESERVED_KEY');
    business.push(entry);
  }
  if (csrf === undefined) throw new WireError(400, 'MISSING_CSRF');
  if (acceptRequestKey && requestKey === undefined) throw new WireError(400, 'MISSING_REQUEST_KEY');
  if (requestKey !== undefined && !/^[A-Za-z0-9_-]{16,128}$/.test(requestKey)) throw new WireError(400, 'INVALID_REQUEST_KEY');
  if (identity !== undefined && (action === undefined ? !identity.primary : action !== identity.actionId)) throw new WireError(400, 'ACTION_MISMATCH');
  const keyed = identity === undefined ? undefined : decodeKeyedEntries(transport, business);
  let grouped: GroupedFormEntries | undefined;
  let raw: RawFormValues | undefined;
  const getGrouped = () => grouped ??= groupFormEntries(transport.declarations, keyed?.business ?? business);
  return { csrf, get raw() { return raw ??= rawFormValues(transport.declarations, getGrouped()); }, ...(requestKey === undefined ? {} : { requestKey }),
    ...(dispose === undefined ? {} : { dispose }),
    ...(keyed === undefined ? {} : { publicInvalid: (raw: RawFormValues, issues: readonly InputIssue[]) => stableInvalidState(raw, issues, keyed.names) }),
    validate: () => validateGroupedSchema(form, transport, getGrouped(), request, multipart?.files),
  };
}
