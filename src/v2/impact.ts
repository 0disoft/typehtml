import { canonicalJson } from '../contract/canonical-json.ts';
import type { Graph, Fields, Node } from './graph.ts';

type Risk = 'compatible' | 'conditional' | 'breaking' | 'unknown';
export interface Consumer {
  readonly id: string;
  readonly kind: 'template' | 'scenario' | 'output' | 'receipt' | 'evidence';
  readonly action: string;
  readonly nodes?: readonly string[];
}
export function nodes(fields: Fields, prefix = '', out = new Map<string, Node>()) {
  for (const [name, node] of Object.entries(fields)) {
    out.set(prefix + name, node);
    if (node.type === 'collection') nodes(node.fields, prefix + name + '[].', out);
  }
  return out;
}
function shape(node: Node) {
  if (node.type !== 'collection') return node;
  const { fields, ...options } = node;
  return options;
}
function mandatory(node: Node) {
  if (node.type === 'collection') return (node.minItems ?? 0) > 0;
  return node.required || (node.type === 'array' && !!node.minItems) || (node.type === 'file' && !!node.minFiles);
}
const equal = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
export function impact(before: Graph, after: Graph, consumers: readonly Consumer[] = []) {
  const changes: { action: string; node: string; reason: string; risk: Risk; affected: string[] }[] = [];
  const routes: string[] = [];
  for (const id of new Set([...Object.keys(before.plans), ...Object.keys(after.plans)])) {
    const old = before.plans[id],
      next = after.plans[id];
    function report(node: string, reason: string, risk: Risk) {
      const affected = consumers
        .filter(
          (c) =>
            c.action === id &&
            (node.startsWith('@') ||
              !c.nodes ||
              c.nodes.some((n) => n === node || n.startsWith(node + '[]') || node.startsWith(n + '[]'))),
        )
        .map((c) => c.id);
      changes.push({ action: id, node, reason, risk, affected });
    }
    if (!old || !next) {
      report('@action', old ? 'removed' : 'added', old ? 'breaking' : 'compatible');
      continue;
    }
    if (old.action.label !== next.action.label) report('@label', 'presentation', 'compatible');
    if (old.action.formNoValidate !== next.action.formNoValidate)
      report('@formNoValidate', 'browser-validation', 'conditional');
    if (old.url !== next.url) routes.push(id);
    if (before.definition.id !== after.definition.id) report('@form', 'identity', 'breaking');
    const a = nodes(old.fields),
      b = nodes(next.fields);
    for (const name of new Set([...a.keys(), ...b.keys()])) {
      const left = a.get(name),
        right = b.get(name);
      if (!left || !right)
        report(name, left ? 'removed' : 'added', !right || mandatory(right) ? 'breaking' : 'compatible');
      else if (left.type !== right.type) report(name, 'codec', 'breaking');
      else if (left.type === 'collection' && right.type === 'collection' && left.key !== right.key)
        report(name, 'row-key', 'breaking');
      else if (!equal(shape(left), shape(right)))
        report(name, 'constraints', !mandatory(left) && mandatory(right) ? 'breaking' : 'conditional');
    }
    for (const key of ['path', 'patch', 'requestKey', 'from', 'binding', 'rules', 'output'] as const)
      if (!equal(old.action[key], next.action[key]))
        report('@' + key, 'policy', key === 'binding' || key === 'rules' || key === 'output' ? 'unknown' : 'breaking');
    if (!equal(old.limits, next.limits)) report('@limits', 'bounds', 'conditional');
    if (!equal(old.multipart, next.multipart))
      report('@multipart', 'transport', old.multipart && next.multipart ? 'conditional' : 'breaking');
    if (old.digest !== next.digest && !changes.some((c) => c.action === id))
      report('@digest', 'unclassified', 'unknown');
  }
  return {
    format: 'typehtml-form-diff/8',
    before: before.digest,
    after: after.digest,
    changes,
    routes,
    affectedRoutes: consumers.filter((c) => routes.includes(c.action)).map((c) => c.id),
  };
}
