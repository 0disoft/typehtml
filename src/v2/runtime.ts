import {
  createBoundaryRequestHandler,
  FormHttpError,
  successLocation,
  type BoundaryGuards,
  type BoundaryCsrf,
} from '../form/boundary.ts';
import { assertFetchCsrfToken } from '../runtime/fetch-crypto.ts';
import { readUrlEncodedEntries, WireError, type FormEntryPolicy } from '../runtime/wire.ts';
import { assertMultipartTransport } from '../form/multipart-limits.ts';
import { readMultipartForm } from '../form/multipart-core.ts';
import type { TemporaryUploadStore } from '../form/upload-capability.ts';
import { validateOutputObject } from '../runtime/output.ts';
import { isValidRequestKey } from '../form/request-key.ts';
import { validateStandard, type StandardSchemaV1 } from '../form/standard-schema.ts';
import { decode, issueAddress, resolveField, type Issue } from './decode.ts';
import type { Graph, Plan } from './graph.ts';

import { filePolicy } from './uploads.ts';
import { compileRules, type Rule } from './rules.ts';
import { applyPatch, parsePatch, type Change, type Snapshot } from './patch.ts';
import { allowsStep } from './native.ts';
import { recorded, type Receipts } from './receipt.ts';

import { MEDIA } from './browser.ts';
import { cloneUploadInput } from '../form/upload-capability.ts';
export interface Context<P> {
  readonly principal: Readonly<P>;
  readonly plan: Plan;
  readonly request: Request;
  readonly input: unknown;
  readonly revision: string;
  readonly changes?: readonly Change[];
  readonly requestKey?: string;
}
type Awaitable<T> = T | Promise<T>;
export interface Hooks<P extends object> extends BoundaryGuards<P>, BoundaryCsrf<P> {
  rules?: Readonly<Record<string, Rule>>;
  snapshot?(principal: Readonly<P>, plan: Plan, request: Request): Awaitable<Snapshot>;
  previous?(principal: Readonly<P>, request: Request): Awaitable<string | null>;
  receipts?: Receipts<P>;
  uploadStore?: TemporaryUploadStore;
  validators?: Readonly<Record<string, StandardSchemaV1>>;
  authorize(ctx: Context<P>): Awaitable<boolean>;
  execute(ctx: Context<P>): Awaitable<unknown>;
  success(output: unknown, ctx: Context<P>): Awaitable<{ location: string; revision?: string }>;
  invalid?(issues: readonly Issue[], plan: Plan): string;
}
export function createRouter<P extends object>(graph: Graph, hooks: Hooks<P>) {
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  for (const plan of Object.values(graph.plans)) {
    const { limits, url, multipart, action, fields } = plan;
    if (action.requestKey && (!hooks.receipts || (multipart && !hooks.receipts.identify)))
      throw new TypeError('request key requires receipts and explicit file identity for multipart');
    if (action.patch && !hooks.snapshot) throw new TypeError('patch requires snapshot');
    if (action.from && !hooks.previous) throw new TypeError('step requires previous');
    const store = hooks.uploadStore;
    if (multipart && !store) throw new TypeError('uploadStore required');
    const validator = action.binding && hooks.validators?.[action.binding];
    if (action.binding && !validator) throw new TypeError('missing runtime binding');
    const evaluate = compileRules(plan, hooks.rules);
    const policy: FormEntryPolicy = {
      names: [
        '_bc_csrf',
        '_bc_revision',
        ...(action.patch ? ['_bc_patch'] : []),
        ...(action.requestKey ? ['_bc_request'] : []),
      ],
      dynamic(name) {
        const field = resolveField(fields, name);
        if (field) return field.node.type === 'array' ? 'repeated' : 'scalar';
      },
    };
    const uploads = Object.fromEntries(
      Object.entries(fields)
        .filter(([, n]) => n.type === 'file')
        .map(([k]) => [k, {}]),
    );
    routes.set(
      url,
      createBoundaryRequestHandler<P>(
        {
          limits,
          hasPath: (path) => path === url,
          assertTransport: multipart ? (request) => assertMultipartTransport(request, multipart) : undefined,
        },
        hooks,
        async ({ request, principal, registerCleanup, reportError, url: target }) => {
          const body =
            multipart && store
              ? await readMultipartForm(
                  request,
                  multipart,
                  limits,
                  policy,
                  uploads,
                  store,
                  reportError,
                  filePolicy(fields),
                )
              : undefined;
          registerCleanup(body?.dispose);
          const entries = body?.entries ?? (await readUrlEncodedEntries(request, limits, {}, policy));
          const token = (key: string) => entries.find((e) => e.key === key)?.value;
          const csrf = token('_bc_csrf') ?? '';
          const expected = await hooks.csrfToken({ request, principal });
          if (!csrf || !expected) throw new FormHttpError(403, 'CSRF');
          if (hooks.verifyCsrf) {
            if ((await hooks.verifyCsrf({ request, principal, token: csrf })) !== true)
              throw new FormHttpError(403, 'CSRF');
          } else await assertFetchCsrfToken(csrf, expected);
          const requestKey = token('_bc_request');
          if (action.requestKey && !isValidRequestKey(requestKey ?? ''))
            throw new WireError(400, 'INVALID_REQUEST_KEY');
          if (action.from && !allowsStep(plan, await hooks.previous!(principal, request)))
            throw new FormHttpError(409, 'STEP_CONFLICT');
          const revision = token('_bc_revision') ?? '';
          let validated = false;
          let business = entries.filter((e) => !policy.names.includes(e.key));
          const changes = action.patch ? parsePatch(token('_bc_patch') ?? '') : undefined;
          if (action.patch) {
            if (business.length || !Array.isArray(changes)) throw new WireError(400, 'INVALID_PATCH');
            const snapshot = await hooks.snapshot!(principal, plan, request);
            validated = snapshot.validatedDigest === plan.digest;
            try {
              business = applyPatch(plan, snapshot, revision, changes);
            } catch (error) {
              if (error instanceof FormHttpError || error instanceof WireError) throw error;
              throw new WireError(400, 'INVALID_PATCH');
            }
          }
          const { value, issues } = decode(plan, business, body?.files);
          let input: unknown = value;
          if (!issues.length && validator) {
            const result = await validateStandard(validator, value, {
              signal: request.signal,
              cloneInput: cloneUploadInput,
            });
            if (result.issues) {
              for (const issue of result.issues)
                issues.push({ address: issueAddress(fields, value, issue.path), code: 'INVALID_INPUT' });
              if (!issues.length) issues.push({ address: [], code: 'INVALID_INPUT' });
            } else input = result.value;
          }
          if (!issues.length)
            issues.push(...(await evaluate(input, request.signal, validated && !validator ? changes : undefined)));
          const envelope = {
            format: 'typehtml-submission-result/3',
            formId: graph.definition.id,
            actionId: plan.id,
            contractDigest: plan.digest,
            revision,
          };
          const json = request.headers
            .get('accept')
            ?.split(',')
            .some((v) => v.trim() === MEDIA);
          const headers = { 'Content-Type': MEDIA, 'Cache-Control': 'no-store', Vary: 'Accept' };
          if (issues.length)
            return json
              ? Response.json({ ...envelope, status: 'invalid', issues }, { status: 422, headers })
              : new Response(hooks.invalid?.(issues, plan) ?? 'Invalid form', {
                  status: 422,
                  headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
                });
          const ctx = Object.freeze({ request, principal, input, requestKey, plan, revision, changes });
          if ((await hooks.authorize(ctx)) !== true) throw new FormHttpError(404, 'NOT_FOUND');
          request.signal.throwIfAborted();
          const run = async () => {
            const result = await hooks.execute(ctx);
            return action.output === 'opaque' ? result : validateOutputObject(action.output, result);
          };
          const output =
            action.requestKey && hooks.receipts
              ? await recorded(graph.definition.id, ctx, hooks.receipts, run)
              : await run();
          const success = await hooks.success(output, ctx);
          const location = successLocation(success, target.origin);
          return json
            ? Response.json(
                { ...envelope, revision: success.revision ?? revision, status: 'success', location },
                { headers },
              )
            : new Response(null, {
                status: 303,
                headers: { Location: location, Vary: 'Accept', 'Cache-Control': 'no-store' },
              });
        },
      ),
    );
  }
  return async (request: Request) =>
    routes.get(new URL(request.url).pathname)?.(request) ?? new Response(null, { status: 404 });
}
/** Narrow inside a router callback only after checking the exact compiled plan. */
export function actionInput<D extends import('./graph.ts').Definition, K extends Extract<keyof D['actions'], string>>(
  graph: Graph<D>,
  action: K,
  ctx: Context<unknown>,
): import('./graph.ts').ActionInput<D, K> {
  if (ctx.plan !== graph.plans[action]) throw new TypeError('unexpected action');
  return ctx.input as import('./graph.ts').ActionInput<D, K>;
}
