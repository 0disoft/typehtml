import { executeIdempotentCore, type IdempotencyStore } from '../form/idempotency-core.ts';
import { digestIdempotencyValue, type IdempotencyJson } from '../form/idempotency-codec.ts';
import { sha256Utf8, createIdempotencyKey } from '../runtime/fetch-crypto.ts';
import { FormHttpError } from '../form/boundary.ts';
import { hash } from './graph.ts';
import type { Context } from './runtime.ts';

export interface Receipts<P> {
  store:IdempotencyStore;
  principalScope(principal:Readonly<P>):string;
  identify?(ctx:Context<P>):unknown;
  /** Use the existing atomic namespace on cutover. Never reclaim a v1 key. */
  legacyNamespace?:boolean;
}
export async function recorded<P>(formId:string,ctx:Context<P>,policy:Receipts<P>,run:()=>Promise<unknown>) {
  const {plan,requestKey,request}=ctx;
  const owner=policy.principalScope(ctx.principal);
  if (!requestKey || typeof owner!=='string' || !owner) throw new TypeError('missing operation identity');
  const scope=JSON.stringify([policy.legacyNamespace?'typehtml-contract-action/1':'typehtml-contract-action/2',formId,plan.id,owner]);
  const inputDigest=await digestIdempotencyValue([ctx.revision,policy.identify?policy.identify(ctx):ctx.input],sha256Utf8);
  const outputDigest=await hash(plan.action.output);
  const {value}=await executeIdempotentCore({scope,key:requestKey,inputDigest,store:policy.store,signal:request.signal,
    authorize:()=>true, // router already authorized this attempt, including replays
    execute:async()=>({format:'typehtml-receipt/2',contract:plan.digest,outputDigest,inputDigest,result:await run() as IdempotencyJson}),
  },createIdempotencyKey);
  if (value?.format!=='typehtml-receipt/2' || value.inputDigest!==inputDigest || value.contract!==plan.digest || value.outputDigest!==outputDigest)
    throw new FormHttpError(409,'RECEIPT_REVIEW_REQUIRED');
  return value.result;
}
