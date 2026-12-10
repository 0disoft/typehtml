import { WireError } from '../runtime/wire.ts';
import { ACTION_FIELD, selectFormAction } from './action-selector.ts';
import { createBoundaryRequestHandler, prepareBoundaryAction, type BoundaryCsrf, type BoundaryGuards } from './boundary.ts';
import { contractAction, type DefinedFormContract, type FormContractDefinition } from './contract.ts';
import { prepareContractActionExecution, type ContractRouteIdempotencyOptions } from './contract-idempotency.ts';
import type { IdempotencyJson } from './idempotency.ts';
import type { TemporaryUploadStore } from './upload-storage.ts';
import { prepareSchemaBoundary, type DefinedSchemaForm, type SchemaFormHandlerOptions } from './schema-form.ts';
import { parseSchemaRequest, readSchemaTransport } from './schema-request.ts';
import type { AnyStandardSchema, InferStandardInput, InferStandardOutput } from './standard-schema.ts';

export interface ContractFormRouterOptions<Principal extends object> extends BoundaryGuards<Principal>, BoundaryCsrf<Principal> {
  readonly uploadStore?: TemporaryUploadStore;
}

export type ContractRouteActionOptions<Input, Output, Principal extends object, Result, Projected = Output> = Omit<
  SchemaFormHandlerOptions<Input, Output, Principal, Result, Projected>, keyof BoundaryGuards<Principal> | keyof BoundaryCsrf<Principal> | 'acceptRequestKey' | 'uploadStore'
> & {
  readonly idempotency?: [NoInfer<Result>] extends [IdempotencyJson] ? ContractRouteIdempotencyOptions<Input, Principal> : never;
};

type RouteAction = { readonly id: string };
interface RegisteredAction<Principal extends object> {
  readonly form: DefinedSchemaForm;
  readonly contractSha256: string;
  readonly assertTransport?: (request: Request) => void;
  readonly uploadStore?: TemporaryUploadStore;
  readonly run: (request: Request, url: URL, principal: Readonly<Principal>, wire: Awaited<ReturnType<typeof readSchemaTransport>>) => Promise<Response>;
}
export type PrepareRouteAction<Principal extends object> = <Input extends AnyStandardSchema, Output extends AnyStandardSchema, Result>(
  form: DefinedSchemaForm<DefinedSchemaForm['fields'], Input, Output>,
  options: ContractRouteActionOptions<InferStandardOutput<Input>, InferStandardOutput<Output>, Principal, Result, InferStandardInput<Output>>,
) => RouteAction;

/** Mount every action of one canonical form behind a guarded, single-read request handler. */
export function createContractFormRouter<const D extends FormContractDefinition, Principal extends object>(
  contract: DefinedFormContract<D>, common: ContractFormRouterOptions<Principal>,
  configure: (action: PrepareRouteAction<Principal>) => Readonly<Record<Extract<keyof D['actions'], string>, RouteAction>>,
): (request: Request) => Promise<Response> {
  const runtime = new Map<RouteAction, RegisteredAction<Principal>>();
  const csrfToken = common.csrfToken.bind(common);
  const verifyCsrf = common.verifyCsrf?.bind(common);
  const commonStore = common.uploadStore;
  const prepare: PrepareRouteAction<Principal> = (form, options) => {
    const boundary = prepareSchemaBoundary(form, { errors: options.errors, invalid: options.invalid, uploadStore: commonStore });
    if (boundary.action === undefined) throw new TypeError('the router requires bound contract actions');
    const hooks = { ...options, csrfToken, verifyCsrf };
    if (options.idempotency !== undefined) {
      if (!boundary.acceptRequestKey) throw new TypeError('idempotent actions require a declared request key');
      hooks.execute = prepareContractActionExecution(boundary.action, options.idempotency, hooks.execute);
    }
    const action = prepareBoundaryAction(boundary, hooks);
    const token = Object.freeze({ id: form.id });
    runtime.set(token, { form, contractSha256: boundary.action.contractSha256, assertTransport: boundary.assertTransport, uploadStore: boundary.uploadStore,
      run: (request, url, principal, wire) => action.respond(request, url, principal, () => parseSchemaRequest(form, request, boundary.acceptRequestKey, wire)),
    });
    return token;
  };
  const configured = configure(prepare);
  const primaryId = contract.definition.primaryActionId;
  const ids = Object.keys(contract.actions) as Extract<keyof D['actions'], string>[];
  if (Object.keys(configured).length !== ids.length) throw new TypeError('configure every declared action exactly once');
  const actions = new Map<string, RegisteredAction<Principal>>(ids.map(actionId => {
    const registration = runtime.get(configured[actionId]!);
    if (registration === undefined || registration.form.id !== actionId ||
        registration.contractSha256 !== contractAction(contract, actionId).contractSha256) throw new TypeError(`invalid router binding for ${actionId}`);
    return [actionId, registration] as const;
  }));
  runtime.clear();
  const { form, assertTransport, uploadStore } = actions.get(primaryId)!;
  const paths = new Set(Array.from(actions.values(), action => action.form.path));
  const handler = createBoundaryRequestHandler<Principal>({ limits: form.limits, assertTransport, hasPath: path => paths.has(path) }, common,
    async ({ request, url, principal, registerCleanup, reportError }) => {
      const wire = await readSchemaTransport(form, request, uploadStore, reportError);
      registerCleanup(wire.multipart?.dispose);
      const token = wire.entries.find(entry => entry.key === ACTION_FIELD)?.value ?? null;
      const selected = selectFormAction(actions, primaryId, token, url.pathname, action => action.form.path);
      if (selected === undefined) throw new WireError(400, 'ACTION_MISMATCH');
      return selected.run(request, url, principal, wire);
    });
  return async request => {
    const response = await handler(request);
    response.headers.append('Vary', 'Accept');
    return response;
  };
}
