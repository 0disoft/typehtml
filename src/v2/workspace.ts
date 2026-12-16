import { createCompiler, hash, keys, type Definition } from './graph.ts';
import { verify, type Checkpoint } from './verify.ts';
import { inspectHtml } from './doctor.ts';
import { decode } from './decode.ts';
import type { FormEntry } from '../runtime/wire.ts';
import { validateOutputObject } from '../runtime/output.ts';

import {runScenario,type Scenario,type FixtureBindings} from './scenario.ts';
export type Fixture = { id: string; action: string } & (
  | ({kind:'request'} & Scenario)
  | { kind: 'template'; html: string }
  | { kind: 'scenario'; entries: FormEntry[]; issues: string[] }
  | { kind: 'output'; value: unknown }
  | { kind: 'evidence'; node: string; expected: unknown }
);
export interface Workspace {
  format: 'typehtml-verify/6';
  projects: readonly { id: string; definition: Definition; checks: readonly Fixture[] }[];
}
export async function inspectWorkspace(
  workspace: Workspace,
  environment: string,
  previous: Readonly<Record<string, Checkpoint>> = {},
  bindings: FixtureBindings = {},
  options:import('./verify.ts').VerifyOptions={},
) {
  keys(workspace, ['format', 'projects']);
  if (workspace.format !== 'typehtml-verify/6' || !Array.isArray(workspace.projects) || !workspace.projects.length)
    throw new TypeError('expected nonempty typehtml-verify/6');
  const compile = createCompiler();
  const projects = [];
  const checkpoints: Record<string, Checkpoint> = Object.create(null);
  for (const project of workspace.projects as Workspace['projects']) {
    keys(project, ['id', 'definition', 'checks']);
    if (!project.id || Object.hasOwn(checkpoints, project.id) || !project.checks.length)
      throw new TypeError('invalid workspace project');
    const graph = await compile(project.definition);
    const fixtures = new Map(project.checks.map((f) => [f.id, f]));
    const checks = await Promise.all(
      project.checks.map(async (f) => ({
        id: f.id,
        action: f.action,
        kind: f.kind==='request'?'scenario' as const:f.kind,
        source: await hash(f),
        ...(f.kind === 'evidence' && { nodes: [f.node], local: true }),
      })),
    );
    const { checkpoint, ...result } = await verify(
      graph,
      checks,
      environment,
      async (check, projection) => {
        const fixture = fixtures.get(check.id)!;
        const plan = graph.plans[fixture.action]!;
        switch (fixture.kind) {
          case 'request':return (await runScenario(graph,fixture,bindings)).status;
          case 'template': {
            const report = await inspectHtml(graph, fixture.html);
            return !report.problems.length && report.actions.includes(plan.digest) && report.actions.length === 1;
          }
          case 'scenario': {
            if (plan.multipart || plan.action.patch || plan.action.binding || plan.action.rules) return 'unsupported';
            const entries = fixture.entries;
            if (
              !Array.isArray(entries) ||
              entries.length > plan.limits.maxEntries ||
              entries.some((e) => typeof e.key !== 'string' || typeof e.value !== 'string')
            )
              return false;
            const { issues } = decode(plan, entries);
            return (await hash(issues.map((i) => i.code))) === (await hash(fixture.issues));
          }
          case 'output': {
            if (plan.action.output === 'opaque') return 'unsupported';
            try {
              validateOutputObject(plan.action.output, fixture.value);
              return true;
            } catch {
              return false;
            }
          }
          case 'evidence':
            return (await hash(projection)) === (await hash([[fixture.node, fixture.expected]]));
          default:
            throw new TypeError('unknown check');
        }
      },
      previous[project.id],options,
    );
    checkpoints[project.id] = checkpoint;
    projects.push({ id: project.id, ...result });
  }
  return {
    projects,
    checkpoints,
    passed: projects.every((p) => !p.failed.length),
    coverage: 'offline declarations, native controls and isolated request fixtures',
  };
}
