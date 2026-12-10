import type { FormActionIdentity } from './action-identity.ts';
import { FormHttpError, type FormContext } from './boundary.ts';
import { executeIdempotent, idempotencyDigest, type IdempotencyIdentity, type IdempotencyJson, type IdempotencyStore } from './idempotency.ts';

export interface ContractRouteRequestIdentityOptions<Input, Principal extends object> {
  /** Stable app, tenant and principal identity within the selected store. */
  readonly principalScope: (principal: Readonly<Principal>) => string;
  /** Defaults to the validated input. Include every input value that can change the effect. */
  readonly identifyInput?: (input: Input) => IdempotencyJson;
}

export interface ContractRouteIdempotencyOptions<Input, Principal extends object> extends ContractRouteRequestIdentityOptions<Input, Principal> {
  readonly store: IdempotencyStore;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
}

type MaybePromise<T> = T | Promise<T>;

export function prepareContractActionIdentity<Input, Principal extends object>(
  action: FormActionIdentity, policy: ContractRouteRequestIdentityOptions<Input, Principal>,
): (context: FormContext<Input, Principal>) => IdempotencyIdentity {
  const principalScope = policy.principalScope.bind(policy);
  const identifyInput = policy.identifyInput?.bind(policy);
  const { formId, actionId } = action;
  return context => {
    const key = context.requestKey;
    if (key === undefined) throw new FormHttpError(400, 'MISSING_REQUEST_KEY');
    const principal = principalScope(context.principal);
    if (typeof principal !== 'string' || principal.length === 0 || !principal.isWellFormed()) {
      throw new TypeError('invalid action idempotency principal scope');
    }
    const scope = JSON.stringify(['typehtml-contract-action/1', formId, actionId, principal]);
    return { scope, key, inputDigest: idempotencyDigest(identifyInput === undefined ? context.input : identifyInput(context.input)) };
  };
}

export function prepareContractActionExecution<Input, Principal extends object, Result>(
  action: FormActionIdentity, policy: ContractRouteIdempotencyOptions<Input, Principal>,
  execute: (context: FormContext<Input, Principal>) => MaybePromise<Result>,
): (this: unknown, context: FormContext<Input, Principal>) => Promise<Result> {
  const { store, ttlMs, timeoutMs } = policy;
  const identify = prepareContractActionIdentity(action, policy);
  return async function (context) {
    const { value } = await executeIdempotent<Result & IdempotencyJson>({
      ...identify(context), store, ttlMs, timeoutMs, signal: context.request.signal,
      // prepareBoundaryAction has already authorized this request, including a replay.
      authorize: () => true,
      // The router types require a JSON receipt, and executeIdempotent validates it before storing.
      execute: signal => execute.call(this, Object.freeze({ ...context, signal })) as MaybePromise<Result & IdempotencyJson>,
    });
    return value;
  };
}
