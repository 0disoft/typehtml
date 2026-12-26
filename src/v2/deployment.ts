import { escapeHtml } from '../render/html-escape.ts';
import type { Graph } from './graph.ts';
import type { Observation, release } from './release.ts';
import { observe } from './observation.ts';
import type { Target, Result } from './browser.ts';
export interface Deployment {
  environment: string;
  baseline: { build: string; routes: readonly string[] };
  candidate: { build: string; routes: readonly string[] };
  scenarios: Readonly<Record<string, readonly string[]>>;
}
export function checkDeployment(value: Deployment, graphs: Graph[]) {
  const valid = (s: unknown) => typeof s === 'string' && s.trim().length > 0;
  if (!value || !valid(value.environment) || !value.scenarios) throw new TypeError('invalid deployment');
  for (const entry of [value.baseline, value.candidate]) {
    if (
      !entry ||
      !valid(entry.build) ||
      !Array.isArray(entry.routes) ||
      entry.routes.some((p) => !valid(p) || !p.startsWith('/'))
    )
      throw new TypeError('invalid route inventory');
  }
  for (const graph of graphs)
    for (const id of Object.keys(graph.plans)) {
      const cases = value.scenarios[id];
      if (!Array.isArray(cases) || !cases.length || !cases.every(valid) || new Set(cases).size !== cases.length)
        throw new TypeError('missing scenarios for ' + id);
    }
}
export interface Probe {
  origin: string;
  send(target: Target): Promise<Response>;
  checkHttp?(response: Response): boolean | Promise<boolean>;
  check(result: Result): boolean | Promise<boolean>;
  receipts?(): Promise<boolean>;
}
export type ProbeFactory = (context: {
  client: Graph;
  server: Graph;
  clientBuild: string;
  serverBuild: string;
  environment: string;
  scenario: string;
  action: string;
}) => Probe | Promise<Probe>;
/** Explicit isolated fixtures only. The host owns the test server and browser. */
export async function collectObservations(
  baseline: Graph,
  candidate: Graph,
  deployment: Deployment,
  fixture: ProbeFactory,
) {
  const observations: Observation[] = [];
  for (const job of observationJobs(baseline, candidate, deployment)) observations.push(await job.run(fixture));
  return observations;
}
export function* observationJobs(baseline: Graph, candidate: Graph, deployment: Deployment) {
  checkDeployment(deployment, [baseline, candidate]);

  const builds = [
    { ...deployment.baseline, graph: baseline },
    { ...deployment.candidate, graph: candidate },
  ];
  const seen = new Set<string>();
  for (const client of builds)
    for (const server of builds)
      for (const plan of Object.values(client.graph.plans)) {
        if (!server.routes.includes(plan.url)) continue;
        for (const scenario of deployment.scenarios[plan.id]!) {
          const data = {
            clientBuild: client.build,
            serverBuild: server.build,
            environment: deployment.environment,
            scenario,
            action: plan.id,
          };
          const key = JSON.stringify([data, client.graph.digest, server.graph.digest]);
          if (seen.has(key)) continue;
          seen.add(key);
          yield {
            requiresReceipt: plan.action.requestKey === true,
            identity: { ...data, client: client.graph.digest, server: server.graph.digest, digest: plan.digest },
            async run(fixture: ProbeFactory) {
              const probe = await fixture({ ...data, client: client.graph, server: server.graph });
              const observation = await observe(
                client.graph,
                server.graph,
                plan.id,
                scenario,
                (t) => probe.send(t),
                (r) => probe.check(r),
                {
                  origin: probe.origin,
                  receipts: probe.receipts?.bind(probe),
                  checkHttp: probe.checkHttp?.bind(probe),
                },
              );
              return { ...observation, ...data };
            },
          };
        }
      }
}
export function formatRelease(report: ReturnType<typeof release>, format: 'text' | 'html' | 'json') {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format !== 'text' && format !== 'html') throw new TypeError('invalid report format');
  const lines = ['Release decision ' + report.decision];
  if (report.deployment)
    lines.push(
      report.deployment.environment +
        ' ' +
        report.deployment.baseline.build +
        ' -> ' +
        report.deployment.candidate.build,
    );
  for (const [direction, row] of Object.entries(report.matrix)) {
    lines.push(direction + ' ' + row.status);
    for (const action of row.actions)
      if (action.status !== 'pass') lines.push('  ' + action.action + ' ' + action.reason + ' — ' + action.remediation);
  }
  for (const change of report.diff.changes) lines.push([change.action, change.node, change.risk].join(' '));
  const text = lines.join('\n');
  return format === 'text'
    ? text
    : '<!doctype html><meta charset="utf-8"><title>TypeHTML release</title><main><h1>Release verification</h1><pre>' +
        escapeHtml(text) +
        '</pre></main>';
}
