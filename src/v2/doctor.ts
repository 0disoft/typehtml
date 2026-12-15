import { parseHtmlDocument, findSubmitters, resolveEffectiveTarget } from '../doctor/html.ts';
import { hash, type Graph } from './graph.ts';
import { resolveField } from './decode.ts';

export async function inspectHtml(graph: Graph, html: string) {
  const problems: string[] = [];
  const actions = new Set<string>();
  const document = parseHtmlDocument(html, 'https://form.invalid/');
  for (const form of document.forms) {
    for (const submitter of [null, ...findSubmitters(form)]) {
      const { target, problem } = resolveEffectiveTarget(form, submitter);
      const plan = Object.values(graph.plans).find((p) => p.url === target?.url.pathname);
      if (
        (problem && !(problem.code === 'UNSUPPORTED_ENCODING' && plan?.multipart)) ||
        !plan ||
        !target ||
        target.url.origin !== new URL(form.documentUrl).origin ||
        target.url.search ||
        target.method.toLowerCase() !== 'post' ||
        target.encoding !== (plan.multipart ? 'multipart/form-data' : 'application/x-www-form-urlencoded')
      ) {
        problems.push('TARGET_MISMATCH');
        continue;
      }
      actions.add(plan.digest);
      const supplied = new Set<string>();
      for (const c of form.controls) {
        if (c.disabled || !c.name || (['submit', 'image'].includes(c.type) && c !== submitter)) continue;
        supplied.add(c.name);
        if (
          [
            '_bc_csrf',
            '_bc_revision',
            ...(plan.action.patch ? ['_bc_patch'] : []),
            ...(plan.action.requestKey ? ['_bc_request'] : []),
          ].includes(c.name)
        )
          continue;
        const resolved = resolveField(plan.fields, c.name);
        if (!resolved || (resolved.node.type === 'file') !== (c.type === 'file')) problems.push('CONTROL:' + c.name);
      }
      for (const name of [
        '_bc_csrf',
        ...(plan.action.patch ? ['_bc_patch', '_bc_revision'] : []),
        ...(plan.action.requestKey ? ['_bc_request'] : []),
      ])
        if (!supplied.has(name)) problems.push('MISSING:' + name);
      for (const [name, node] of Object.entries(plan.fields))
        if (!plan.action.patch && node.type !== 'collection' && node.required && !supplied.has(name))
          problems.push('MISSING:' + name);
    }
  }
  if (!actions.size) problems.push('NO_ACTION');
  return {
    format: 'typehtml-evidence/1',
    contract: graph.digest,
    actions: [...actions],
    source: await hash(html),
    problems,
    coverage: 'native-controls-only',
  };
}
/** Serializable, data-only action projection. Recompile before trusting persisted data. */
export function projectV2(graph: Graph) {
  return {
    format: 'typehtml-form-check/3',
    contract: graph.digest,
    formId: graph.definition.id,
    actions: Object.values(graph.plans).map(({ id, url, action, fields, digest, limits, multipart }) => ({
      id, url, digest, transport: 'typehtml-transport/2', fields, limits, action,
      ...(multipart && { multipart }),
      runtime: action.binding || action.rules ? 'not-statically-analyzed' : 'wire-only',
    })),
  };
}
