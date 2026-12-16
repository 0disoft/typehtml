import { hash, type Graph } from './graph.ts';
import { nodes, type Consumer } from './impact.ts';
import { VERSION } from '../version.ts';

import type {Verdict} from './scenario.ts';
export interface Check extends Consumer {
  readonly source: string;
  /** Local checks receive only this projection. Templates and runtime replays always bind the full action. */
  readonly local?: boolean;
}
export interface Checkpoint {
  readonly format: 'typehtml-verify-checkpoint/2';
  readonly passed: Readonly<Record<string, string>>;
}
export async function verify(
  graph: Graph,
  checks: readonly Check[],
  environment: string,
  run: (check: Check, projection: unknown) => Promise<boolean|Verdict>,
  prior?: Checkpoint,
) {
  const passed: Record<string, string> = Object.create(null);
  const reused: string[] = [],
    failed: string[] = [],
    executed: string[] = [];
  const statuses:Record<string,Verdict>=Object.create(null);
  const seen = new Set<string>();
  for (const check of checks) {
    const plan = graph.plans[check.action];
    if (!plan || !check.id || seen.has(check.id)) throw new TypeError('invalid consumer');
    seen.add(check.id);
    const local = check.local && check.kind === 'evidence' && check.nodes?.length;
    const index = nodes(plan.fields);
    const projection = local
      ? check.nodes!.map((name) => {
          const node = index.get(name);
          if (!node) throw new TypeError('unknown evidence node');
          return [name, node];
        })
      : plan;
    const key = await hash([VERSION, environment, graph.definition.id, check, projection]);
    const cacheable = !!environment && !!check.source && !plan.action.binding && !plan.action.rules;
    statuses[check.id]='passed';
    if (cacheable && prior?.format === 'typehtml-verify-checkpoint/2' && prior.passed?.[check.id] === key)
      reused.push(check.id);
    else {
      executed.push(check.id);
      const verdict=await run(check,projection);
      statuses[check.id]=typeof verdict==='boolean'?(verdict?'passed':'failed'):verdict;
      if (statuses[check.id]!=='passed') {
        failed.push(check.id);
        continue;
      }
    }
    if (cacheable) passed[check.id] = key;
  }
  return {
    executed,statuses,
    reused,
    failed,
    checkpoint: { format: 'typehtml-verify-checkpoint/2', passed } satisfies Checkpoint,
  };
}
