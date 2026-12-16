import type { Graph } from './graph.ts';
import type { Address, Issue } from './decode.ts';
import { successLocation } from '../form/location.ts';
import { encodeRowKey } from '../form/row-address.ts';
import { decodeStrictJson } from '../contract/strict-json-data.ts';

export const MEDIA = 'application/vnd.typehtml.submission-v3+json';
export interface Target {
  readonly formId: string;
  readonly actionId: string;
  readonly digest: string;
  readonly url: string;
  readonly multipart: boolean;
}
export function browserTarget(graph: Graph, actionId: string): Target {
  const plan = graph.plans[actionId];
  if (!plan) throw new TypeError('unknown action');
  return { formId: graph.definition.id, actionId, digest: plan.digest, url: plan.url, multipart: !!plan.multipart };
}
export function controlName(address: Address) {
  let name = '';
  for (const part of address) {
    if (!part || typeof part !== 'object' || Object.keys(part).length !== 1) throw new TypeError('invalid address');
    if (
      'field' in part &&
      typeof part.field === 'string' &&
      /^[A-Za-z]\w*$/.test(part.field) &&
      !['constructor', 'prototype'].includes(part.field)
    ) {
      name += (name ? '.' : '') + part.field;
    } else if ('row' in part && name && !name.endsWith('}')) name += '{' + encodeRowKey(part.row) + '}';
    else throw new TypeError('invalid address');
  }
  return name;
}
export type Result =
  | { status: 'success'; location: string; revision: string }
  | { status: 'invalid'; issues: readonly Issue[]; revision: string };
export async function readResult(response: Response, target: Target, origin: string): Promise<Result> {
  if (response.headers.get('content-type')?.split(';')[0] !== MEDIA)
    throw new TypeError('unexpected response ' + response.status);
  const value = decodeStrictJson(new Uint8Array(await response.arrayBuffer()), { integerOnly: true });
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.format !== 'typehtml-submission-result/3' ||
    value.formId !== target.formId ||
    value.actionId !== target.actionId ||
    value.contractDigest !== target.digest ||
    typeof value.revision !== 'string'
  )
    throw new TypeError('stale or invalid action response');
  const revision = value.revision;
  if (response.status === 200 && value.status === 'success' && typeof value.location === 'string')
    return { status: 'success', revision, location: successLocation({ location: value.location }, origin) };
  if (response.status !== 422 || value.status !== 'invalid' || !Array.isArray(value.issues) || !value.issues.length)
    throw new TypeError('unexpected action response');
  const issues = value.issues.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof item.code !== 'string' ||
      !Array.isArray(item.address)
    )
      throw new TypeError('invalid issue');
    const address = item.address as unknown as Address;
    controlName(address);
    return { code: item.code, address };
  });
  return { status: 'invalid', revision, issues };
}
export async function submit(
  target: Target,
  body: FormData | URLSearchParams,
  options: {
    origin?: string;
    signal?: AbortSignal;
    send?: (request: Request) => Promise<Response>;
  } = {},
) {
  const origin = options.origin ?? globalThis.location.origin;
  const url = new URL(target.url, origin);
  if (url.origin !== origin || url.pathname !== target.url || target.multipart !== body instanceof FormData)
    throw new TypeError('unexpected form target or encoding');
  const request = new Request(url, {
    method: 'POST',
    headers: { Accept: MEDIA },
    body,
    signal: options.signal,
    redirect: 'error',
    mode: 'same-origin',
  });
  return readResult(await (options.send ?? fetch)(request), target, origin);
}

export { enhanceForm, feedback, type Enhancement } from './enhance.ts';
