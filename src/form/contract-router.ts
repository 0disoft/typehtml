import { assertCsrfToken } from '../runtime/csrf.ts';
import type { DefinedFormContract, FormContractDefinition } from './contract-definition.ts';
import { prepareContractActionExecution } from './contract-idempotency.ts';
import { createContractRouter, type ContractRouterGuards, type PrepareRouteAction, type RouteAction } from './contract-router-core.ts';
import { assertMultipartTransport } from './multipart-limits.ts';
import { readSchemaTransport } from './schema-request.ts';
import { snapshotTemporaryUploadStore, type TemporaryUploadStore } from './upload-storage.ts';

export type { ContractRouteActionOptions, PrepareRouteAction } from './contract-router-core.ts';

export interface ContractFormRouterOptions<Principal extends object> extends ContractRouterGuards<Principal> {
  readonly uploadStore?: TemporaryUploadStore;
}

/** Mount every action of one canonical form behind a guarded, single-read request handler. */
export function createContractFormRouter<const D extends FormContractDefinition, Principal extends object>(
  contract: DefinedFormContract<D>, common: ContractFormRouterOptions<Principal>,
  configure: (action: PrepareRouteAction<Principal>) => Readonly<Record<Extract<keyof D['actions'], string>, RouteAction>>,
): (request: Request) => Promise<Response> {
  const commonStore = common.uploadStore;
  return createContractRouter<D, Principal, true>(contract, common, configure, {
    assertCsrf: assertCsrfToken,
    transport: form => {
      const store = snapshotTemporaryUploadStore(commonStore);
      const multipart = form.multipart;
      return {
        ...(multipart === undefined ? {} : { assertTransport: (request: Request) => assertMultipartTransport(request, multipart) }),
        read: (request, reportError) => readSchemaTransport(form, request, store, reportError),
      };
    },
    wrapExecute: prepareContractActionExecution,
  });
}
