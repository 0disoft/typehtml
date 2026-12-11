import { canonicalJson } from './contract/canonical-json.ts';
import { decodeStrictJson } from './contract/strict-json-data.ts';
import { assertFetchCsrfToken, sha256Utf8 } from './runtime/fetch-crypto.ts';
import { compileContractDefinition, finishContractDefinition, type DefinedFormContract, type FormContractDefinition } from './form/contract-definition.ts';
import { createContractRouter, type ContractRouterGuards, type PrepareRouteAction, type RouteAction } from './form/contract-router-core.ts';
import { readUrlEncodedSchemaTransport } from './form/schema-request-core.ts';

export { bindContractAction, defineContractFormView } from './form/bind-contract.ts';
export { contractAction, FORM_CONTRACT_FORMAT, type CompiledFormAction, type DefinedFormContract,
  type FormActionValidation, type FormContractAction } from './form/contract-definition.ts';
export type { DecodedContractInput } from './form/contract-input.ts';
export type { DefinedSchemaForm, SchemaFormInput, SchemaFormOutput } from './form/schema-definition.ts';
export type { StandardSchemaV1 } from './form/standard-schema.ts';
export { FormHttpError, type FormContext } from './form/boundary.ts';
export { createFormHelpers } from './form/helpers.ts';
export { encodeRowKey, getKeyedRowProps, keyedFieldName, rowOrderName } from './form/row-address.ts';
export { validateSchemaFormInput } from './form/validation.ts';
export { CONTRACT_SUBMISSION_MEDIA_TYPE } from './form/submission-response.ts';

export type FetchFormContractDefinition = Omit<FormContractDefinition, 'multipart' | 'uploads'> & {
  readonly multipart?: never;
  readonly uploads?: never;
};

function requireUrlEncoded(definition: Pick<FormContractDefinition, 'multipart' | 'uploads'>): void {
  if (definition.multipart !== undefined || Object.keys(definition.uploads ?? {}).length > 0) {
    throw new TypeError('Fetch form contracts require URL-encoded transport');
  }
}

async function compile(definition: unknown): Promise<DefinedFormContract> {
  const draft = compileContractDefinition(definition);
  requireUrlEncoded(draft.definition);
  const digest = (value: unknown) => sha256Utf8(canonicalJson(value));
  const [behaviorSha256, actionDigests] = await Promise.all([
    digest(draft.definition),
    Promise.all(draft.actions.map(async ({ behavior, wire }) => {
      const [contractSha256, wireSha256] = await Promise.all([digest(behavior), digest(wire.definition)]);
      return { contractSha256, wireSha256 };
    })),
  ]);
  return finishContractDefinition(draft, behaviorSha256, actionDigests);
}

/** Compile a typed canonical declaration using Web Crypto. */
export function defineFormContract<const D extends FetchFormContractDefinition>(definition: D): Promise<DefinedFormContract<D>>;
export function defineFormContract(definition: FetchFormContractDefinition): Promise<DefinedFormContract> {
  return compile(definition);
}

/** Load a static form.json declaration from bytes or text already supplied by the host. */
export async function parseFormContract(input: string | Uint8Array): Promise<DefinedFormContract> {
  return compile(decodeStrictJson(input, { integerOnly: true }));
}

export type FetchContractFormRouterOptions<Principal extends object> = ContractRouterGuards<Principal> & {
  readonly uploadStore?: never;
};
export type PrepareFetchRouteAction<Principal extends object> = PrepareRouteAction<Principal, false>;

/** Route a URL-encoded canonical POST using only Fetch, streams and Web Crypto. */
export function createContractFormRouter<const D extends FormContractDefinition, Principal extends object>(
  contract: DefinedFormContract<D>, common: FetchContractFormRouterOptions<Principal>,
  configure: (action: PrepareFetchRouteAction<Principal>) => Readonly<Record<Extract<keyof D['actions'], string>, RouteAction>>,
): (request: Request) => Promise<Response> {
  requireUrlEncoded(contract.definition);
  if (common.uploadStore !== undefined) throw new TypeError('upload storage is unavailable in Fetch form routers');
  return createContractRouter<D, Principal, false>(contract, common, configure, {
    assertCsrf: assertFetchCsrfToken,
    transport: form => ({ read: request => readUrlEncodedSchemaTransport(form, request) }),
  });
}
