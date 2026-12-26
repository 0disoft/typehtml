import { canonicalJson } from '../contract/canonical-json.ts';
import type { Graph } from './graph.ts';
import type { Target } from './browser.ts';
import * as journal from '../v2/evidence.ts';
import * as manifests from '../v2/manifest.ts';
import { releaseMatrix as evaluate, type Fleet as Inventory } from '../v2/matrix.ts';
import { release as decide } from '../v2/release.ts';
import { verify as run } from '../v2/verify.ts';
import type { Deployment, ProbeFactory as OldFactory, Probe } from '../v2/deployment.ts';
import { inspectReceipts as inspect } from '../v2/inspection.ts';
export type { Deployment, EvidencePolicy };
type EvidencePolicy = journal.EvidencePolicy;
export type Fleet = Inventory<Graph>;
export type EvidenceRecord = Omit<journal.EvidenceRecord, 'format'> & { format: 'typehtml-evidence/2' };
export type ProbeFactory = (
  ctx: Omit<Parameters<OldFactory>[0], 'client' | 'server'> & { client: Graph; server: Graph },
) => ReturnTypeOfProbe | Promise<ReturnTypeOfProbe>;
type ReturnTypeOfProbe = Omit<Probe, 'send'> & { send(target: Target): Promise<Response> };
export function buildManifest(graph: Graph, build: string) {
  const base = manifests.buildManifest(graph.wire, build);
  return {
    ...base,
    format: 'typehtml-manifest/2',
    features: ['field-id/1', 'scoped-patch/1', 'result/4'],
    actions: base.actions.map((a) => ({
      ...a,
      validationDigest: graph.plans[a.id]!.validationDigest,
      executionVersion: graph.plans[a.id]!.executionVersion,
    })),
  } as const;
}
export function compareManifest(expected: ReturnType<typeof buildManifest>, inventory: unknown) {
  const report = manifests.compareManifest({ ...expected, format: 'typehtml-manifest/1' }, inventory);
  if (
    !inventory ||
    typeof inventory !== 'object' ||
    !('format' in inventory) ||
    inventory.format !== expected.format ||
    !('digest' in inventory) ||
    inventory.digest !== expected.digest ||
    !('formId' in inventory) ||
    inventory.formId !== expected.formId ||
    !('actions' in inventory) ||
    canonicalJson(inventory.actions) !== canonicalJson(expected.actions) ||
    !('features' in inventory) ||
    !Array.isArray(inventory.features) ||
    !expected.features.every((feature) => Array.isArray(inventory.features) && inventory.features.includes(feature))
  )
    return { ...report, identity: false, matches: false };
  return report;
}
function unpack(record: EvidenceRecord): journal.EvidenceRecord {
  if (record.format !== 'typehtml-evidence/2') throw new TypeError('expected v3 evidence');
  return { ...record, format: 'typehtml-evidence/1' };
}
function pack(record: journal.EvidenceRecord): EvidenceRecord {
  return { ...record, format: 'typehtml-evidence/2' };
}
export async function collectEvidence(
  baseline: Graph,
  candidate: Graph,
  deployment: Deployment,
  fixture: ProbeFactory,
  options: Omit<Parameters<typeof journal.collectEvidence>[4], 'prior' | 'save'> & {
    prior?: readonly EvidenceRecord[];
    save?: (r: EvidenceRecord) => Promise<void>;
  },
) {
  const { prior, save, ...policy } = options;
  const graph = (g: Graph['wire']) => (g === baseline.wire ? baseline : candidate);
  const records = await journal.collectEvidence(
    baseline.wire,
    candidate.wire,
    deployment,
    async (ctx) => {
      const probe = await fixture({ ...ctx, client: graph(ctx.client), server: graph(ctx.server) });
      return {
        origin: probe.origin,
        check: (r) => probe.check(r),
        receipts: probe.receipts?.bind(probe),
        send: (t) => probe.send({ ...t, protocol: 'typehtml-transport/3' }),
      };
    },
    { ...policy, prior: prior?.map(unpack), save: save && ((r) => save(pack(r))) },
  );
  return records.map(pack);
}
export async function compactEvidence(
  records: AsyncIterable<EvidenceRecord> | Iterable<EvidenceRecord>,
  policy: EvidencePolicy,
) {
  async function* stream() {
    for await (const r of records) yield unpack(r);
  }
  return (await journal.compactEvidence(stream(), policy)).map(pack);
}
export function release(
  baseline: Graph,
  candidate: Graph,
  records: readonly EvidenceRecord[],
  policy: EvidencePolicy,
  deployment: Deployment,
) {
  return decide(baseline.wire, candidate.wire, journal.freshObservations(records.map(unpack), policy), deployment);
}
export function releaseMatrix(
  fleet: Fleet,
  records: readonly EvidenceRecord[],
  policy: EvidencePolicy,
  consumers?: Parameters<typeof evaluate>[3],
) {
  return evaluate(
    { ...fleet, builds: fleet.builds.map((b) => ({ ...b, graph: b.graph.wire })) },
    records.map(unpack),
    policy,
    consumers,
  );
}
export function inspectReceipts(
  graph: Graph,
  source: Parameters<typeof inspect>[1],
  options?: Parameters<typeof inspect>[2],
) {
  return inspect(graph.wire, source, options);
}
export type Checkpoint = { format: 'typehtml-verify-checkpoint/3'; passed: Readonly<Record<string, string>> };
export async function verify(
  graph: Graph,
  checks: Parameters<typeof run>[1],
  env: string,
  execute: Parameters<typeof run>[3],
  previous?: Checkpoint,
  options?: Parameters<typeof run>[5],
) {
  const prior =
    previous?.format === 'typehtml-verify-checkpoint/3'
      ? { ...previous, format: 'typehtml-verify-checkpoint/2' as const }
      : undefined;
  const result = await run(
    graph.wire,
    checks,
    env && canonicalJson(['typehtml-verify-checkpoint/3', graph.digest, env]),
    execute,
    prior,
    options,
  );
  return { ...result, checkpoint: { ...result.checkpoint, format: 'typehtml-verify-checkpoint/3' as const } };
}
