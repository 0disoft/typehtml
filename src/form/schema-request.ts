import type { DefinedSchemaForm } from './schema-form.ts';
import { readMultipartForm } from './multipart.ts';
import type { TemporaryUploadStore } from './upload-storage.ts';
import { parseSchemaRequest, readUrlEncodedSchemaTransport, schemaEntryPolicy, type SchemaWireRequest } from './schema-request-core.ts';

export { parseSchemaRequest, validateSchemaEntries } from './schema-request-core.ts';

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

export async function readSchemaTransport(form: DefinedSchemaForm, request: Request, store?: TemporaryUploadStore,
  onLateCleanupError?: (error: unknown) => void,
): Promise<SchemaWireRequest> {
  if (form.multipart === undefined) return readUrlEncodedSchemaTransport(form, request);
  const multipart = await readMultipartForm(request, form.multipart, form.limits, schemaEntryPolicy(form), form.uploads, store, onLateCleanupError);
  return { entries: multipart.entries, multipart };
}
