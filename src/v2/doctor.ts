import { v2Protocol } from '../form/action-protocol.ts';
import { attribute, parseHtmlDocument, findSubmitters, resolveEffectiveTarget, type ControlFact } from '../doctor/html.ts';
import { readSelectChoices } from '../doctor/control-choices.ts';
import { hash, type Graph } from './graph.ts';
import {
  nativeIntegerLimits,
  readNativeIntegerConstraints,
  selectNativeIntegerControl,
  acceptsNativeInteger,
} from '../doctor/constraints.ts';
import { prefixes } from './entry-list.ts';
import { resolveField } from './decode.ts';

export function* submittedControls(
  controls: readonly ControlFact[],
  submitter: ControlFact | null,
): Generator<ControlFact & { readonly name: string }> {
  for (const control of controls) {
    if (control.disabled || control.type === 'button' || control.type === 'reset') continue;
    if (control.tagName === 'select' && !readSelectChoices(control.element).enabled.length) continue;
    if (['submit', 'image'].includes(control.type) && control !== submitter) continue;
    if (control.type === 'image') {
      const prefix = control.name ? control.name + '.' : '';
      yield { ...control, name: prefix + 'x' };
      yield { ...control, name: prefix + 'y' };
    } else if (control.name) {
      yield { ...control, name: control.name };
      const direction = attribute(control.element, 'dirname');
      if (direction && ['textarea', 'hidden', 'text', 'search', 'email', 'url', 'tel', 'password'].includes(control.type))
        yield { ...control, name: direction, type: 'dirname' };
    }
  }
}

function alwaysSubmitsText(control: ControlFact) {
  if (control.tagName !== 'select') return !['checkbox', 'radio', 'file'].includes(control.type);
  const size = attribute(control.element, 'size') ?? '1';
  return !control.multiple && /^0*[01]$/.test(size.trim()) && !readSelectChoices(control.element).disabledSelected;
}

export async function inspectHtml(graph: Graph, html: string) {
  const findings: { code: string; line: number; column: number }[] = [];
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
      const identities = new Set<string>();
      const counts = new Map<string, number>();
      const supplied = new Set<string>();
      const scalars = new Set<string>();
      for (const c of submittedControls(form.controls, submitter)) {
        supplied.add(c.name);
        const protocol = [
          '_bc_csrf',
          '_bc_revision',
          ...(plan.action.patch ? ['_bc_patch'] : []),
          ...(plan.action.requestKey ? ['_bc_request'] : []),
        ].includes(c.name);
        const resolved = protocol ? undefined : resolveField(plan.fields, c.name);
        if (
          (protocol || (resolved && resolved.node.type !== 'array' && resolved.node.type !== 'file')) &&
          alwaysSubmitsText(c)
        ) {
          if (scalars.has(c.name)) problems.push('DUPLICATE_KEY:' + c.name);
          scalars.add(c.name);
        }
        if (protocol) {
          if (plan.multipart && c.type === 'file') problems.push('CONTROL:' + c.name);
          continue;
        }
        const warn = (code: string) =>
          findings.push({ code: code + ':' + c.name, line: c.location.line, column: c.location.column });
        if (resolved) {
          const node = resolved.node;
          if (plan.action.patch) warn('PATCH_BUSINESS_FIELD');
          if (node.type === 'integer') {
            const selected = selectNativeIntegerControl(node, c, target.skipValidation);
            if (selected) {
              const constraints = readNativeIntegerConstraints(selected);
              for (const limit of nativeIntegerLimits(node, constraints))
                if (limit.candidate !== undefined && acceptsNativeInteger(limit.candidate, constraints))
                  warn('INTEGER_' + limit.kind.toUpperCase());
            }
          }
          if (node.type === 'file' && node.required && !c.required && !target.skipValidation) warn('FILE_REQUIRED');
          if (node.type === 'file' && c.multiple && !node.multiple) warn('FILE_MULTIPLE');
          if (
            node.type === 'array' &&
            node.maxItems !== undefined &&
            c.tagName === 'input' &&
            !['checkbox', 'radio', 'file', 'submit', 'image', 'reset', 'button'].includes(c.type)
          ) {
            const count = (counts.get(c.name) ?? 0) + 1;
            counts.set(c.name, count);
            if (count > node.maxItems) warn('TOO_MANY_VALUES');
          }
          let fields = plan.fields;
          for (const prefix of prefixes(c.name)) {
            const group = fields[prefix.slice(0, -1).split('.').at(-1)!.split('{')[0]!]!;
            if (group.type !== 'collection') break;
            identities.add(prefix + group.key);
            fields = group.fields;
          }
        }
        if (!resolved || (resolved.node.type === 'file') !== (c.type === 'file')) problems.push('CONTROL:' + c.name);
      }
      for (const name of identities)
        if (!supplied.has(name))
          findings.push({ code: 'ROW_KEY:' + name, line: form.location.line, column: form.location.column });
      for (const name of [
        '_bc_csrf',
        ...(plan.action.patch ? ['_bc_patch', '_bc_revision'] : []),
        ...(plan.action.requestKey ? ['_bc_request'] : []),
      ])
        if (!supplied.has(name)) problems.push('MISSING:' + name);
      for (const [name, node] of Object.entries(plan.fields)) {
        if (plan.action.patch || node.type === 'collection' || supplied.has(name)) continue;
        if (node.required || (node.type === 'array' && node.minItems) || (node.type === 'file' && node.minFiles))
          problems.push('MISSING:' + name);
      }
    }
  }
  if (!actions.size) problems.push('NO_ACTION');
  return {
    format: 'typehtml-evidence/1',
    contract: graph.digest,
    actions: [...actions],
    source: await hash(html),
    problems,
    findings,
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
      id,
      url,
      digest,
      transport: v2Protocol.transport,
      fields,
      limits,
      action,
      ...(multipart && { multipart }),
      runtime: action.binding || action.rules ? 'not-statically-analyzed' : 'wire-only',
    })),
  };
}
