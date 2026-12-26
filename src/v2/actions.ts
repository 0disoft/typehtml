import { createRouter, type Context, type Hooks } from './runtime.ts';
import type { ActionInput, Definition, Graph } from './graph.ts';
import type { InferSchema } from '../form/definition.ts';
import type { ObjectSchema } from '../contract/types.ts';
import type { StandardSchemaV1, InferStandardOutput } from '../form/standard-schema.ts';

type Validators = Readonly<Record<string, StandardSchemaV1>>;
type Result<D extends Definition, K extends keyof D['actions']> = D['actions'][K]['output'] extends ObjectSchema
  ? InferSchema<D['actions'][K]['output']>
  : unknown;
type Bound<D extends Definition, K extends keyof D['actions'], V extends Validators, P> = Omit<Context<P>, 'input'> & {
  readonly input: D['actions'][K] extends { binding: infer B extends keyof V }
    ? InferStandardOutput<V[B]>
    : ActionInput<D, K>;
};
type Awaitable<T> = T | Promise<T>;
export type ActionHandlers<D extends Definition, P, V extends Validators> = {
  readonly [K in keyof D['actions']]: {
    authorize(ctx: Bound<D, K, V, P>): Awaitable<boolean>;
    execute(ctx: Bound<D, K, V, P> & { readonly signal: AbortSignal }): Awaitable<Result<D, K>>;
    success(output: Result<D, K>, ctx: Bound<D, K, V, P>): Awaitable<{ location: string; revision?: string }>;
  };
};
export function defineActions<const D extends Definition, P extends object, const V extends Validators = {}>(
  graph: Graph<D>,
  common: Omit<Hooks<P>, 'authorize' | 'execute' | 'success' | 'validators'> & { validators?: V },
  handlers: ActionHandlers<D, P, V>,
) {
  const routes = new Map(
    Object.keys(graph.plans).map((id) => {
      if (!Object.hasOwn(handlers, id)) throw new TypeError('missing handler ' + id);
      return [id, handlers[id]!] as const;
    }),
  );
  // Only the router can produce a context with this plan and validated binding.
  function select(ctx: Context<P>) {
    if (graph.plans[ctx.plan.id] !== ctx.plan) throw new TypeError('unexpected plan');
    return routes.get(ctx.plan.id)! as Pick<Hooks<P>, 'authorize' | 'execute' | 'success'>;
  }
  return createRouter<P>(graph, {
    ...common,
    authorize: (ctx) => select(ctx).authorize(ctx),
    execute: (ctx) => select(ctx).execute(ctx),
    success: (out, ctx) => select(ctx).success(out, ctx),
  });
}
