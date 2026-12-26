import { canonicalJson } from '../contract/canonical-json.ts';
import type { Graph } from './graph.ts';
import { reviewForward, type ForwardApproval } from './forward.ts';
import type { EvidenceRecord, EvidencePolicy } from './release.ts';
import * as journal from '../v2/evidence.ts';

export type ForwardInventory = { forwards?: readonly { serverBuild: string; approval: ForwardApproval }[] };
export type Build = { build: string; graph: Graph; routes?: readonly string[] };

export async function verifyLinks(builds: readonly Build[], inventory: ForwardInventory) {
  const seen = new Set<string>();
  for (const { serverBuild, approval } of inventory.forwards ?? []) {
    const key = JSON.stringify([serverBuild, approval.url]);
    const server = builds.find((b) => b.build === serverBuild);
    const client = builds.find((b) => b.graph.digest === approval.source);
    if (
      !server ||
      !client ||
      seen.has(key) ||
      canonicalJson(await reviewForward(client.graph, server.graph, approval.action)) !== canonicalJson(approval)
    )
      throw new TypeError('ambiguous or unapproved forward inventory');
    seen.add(key);
  }
}
type Pair = { client: string; serverBuild: string; action: string };
export function link(inventory: ForwardInventory, pair: Pair) {
  return inventory.forwards?.find(
    ({ serverBuild, approval }) =>
      serverBuild === pair.serverBuild && approval.source === pair.client && approval.action === pair.action,
  )?.approval;
}
export function matches(inventory: ForwardInventory, record: EvidenceRecord) {
  const route = link(inventory, record);
  return route?.digest === record.forwardDigest && (!route || route.current === record.server);
}
export function unpack(record: EvidenceRecord): journal.EvidenceRecord {
  if (record.format !== 'typehtml-evidence/2') throw new TypeError('expected v3 evidence');
  return { ...record, format: 'typehtml-evidence/1' };
}

export function qualify(
  builds: readonly Build[],
  inventory: ForwardInventory,
  records: readonly EvidenceRecord[],
  policy: EvidencePolicy,
  environment: string,
  scenarios: Readonly<Record<string, readonly string[]>>,
) {
  const matching = records.filter((r) => matches(inventory, r));
  const observations = journal.freshObservations(matching.map(unpack), policy);
  const paths = [];
  const incomplete = new Set<string>();
  const key = (r: Pair & { clientBuild: string }) => JSON.stringify([r.clientBuild, r.serverBuild, r.action]);
  const statuses = new Map<string, Set<number>>();
  const plans = new Map(builds.map((b) => [b.build, b.graph]));
  for (const o of observations) {
    if (
      !o.clientBuild ||
      !o.serverBuild ||
      !o.scenario ||
      !o.httpStatus ||
      (o.httpStatus === 422 && o.fieldError !== true) ||
      o.environment !== environment ||
      o.status !== 'pass' ||
      !scenarios?.[o.action]?.includes(o.scenario)
    )
      continue;
    const client = plans.get(o.clientBuild);
    const plan = client?.plans[o.action];
    if (
      !plan ||
      o.client !== client?.digest ||
      o.server !== plans.get(o.serverBuild)?.digest ||
      o.digest !== plan.digest ||
      (plan.action.requestKey && o.receipts !== 'verified')
    )
      continue;
    const id = key({ ...o, clientBuild: o.clientBuild, serverBuild: o.serverBuild });
    const set = statuses.get(id) ?? new Set<number>();
    set.add(o.httpStatus);
    statuses.set(id, set);
  }
  for (const client of builds)
    for (const server of builds)
      for (const plan of Object.values(client.graph.plans)) {
        const pair = {
          clientBuild: client.build,
          serverBuild: server.build,
          action: plan.id,
          client: client.graph.digest,
        };
        const route = link(inventory, pair);
        const required = route ? [200, 303, 422, ...(plan.action.requestKey || plan.action.patch ? [409] : [])] : [];
        const observed = statuses.get(key(pair)) ?? new Set<number>();
        const missing = required.filter((code) => !observed.has(code));
        if (missing.length) incomplete.add(key(pair));
        paths.push({
          ...pair,
          via: route ? 'forward' : 'direct',
          forwardDigest: route?.digest,
          served: server.routes?.includes(plan.url) ?? false,
          observed: [...observed],
          missing,
        });
      }
  return {
    paths,
    records: matching.map((r) =>
      incomplete.has(key(r)) && r.status === 'pass' && r.receipts !== 'conflict'
        ? { ...unpack(r), status: 'incomplete' as const }
        : unpack(r),
    ),
  };
}
