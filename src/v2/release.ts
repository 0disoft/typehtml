import {impact} from './impact.ts';
import type {Graph} from './graph.ts';
export interface Observation {
  readonly client:string;
  readonly server:string;
  readonly action:string;
  readonly digest:string;
  readonly status:'pass'|'fail';
  readonly source:string;
  readonly receipts?:'verified'|'conflict';
}
export function release(baseline:Graph,candidate:Graph,evidence:readonly Observation[]=[]) {
  const diff=impact(baseline,candidate);
  function compare(client:Graph,server:Graph) {
    const actions=Object.values(client.plans).map(plan=>{
      const target=server.plans[plan.id];
      const observations=evidence.filter(e=>e.client===client.digest && e.server===server.digest &&
        e.action===plan.id && e.digest===plan.digest && typeof e.source==='string' && e.source.trim().length>0);
      const result=(status:'block'|'pass'|'unknown',reason:string)=>({action:plan.id,status,reason});
      if (!target || target.url!==plan.url) return result('block','route-not-served');
      if (observations.some(e=>e.status==='fail'||e.receipts==='conflict')) return result('block','replay-failed');
      if (!observations.some(e=>e.status==='pass')) return result('unknown','missing-replay');
      if (plan.action.requestKey && !observations.some(e=>e.status==='pass' && e.receipts==='verified')) return result('unknown','missing-receipt-check');
      return result('pass','observed');
    });
    const status=actions.some(a=>a.status==='block')?'block':actions.every(a=>a.status==='pass')?'pass':'unknown';
    return {client:client.digest,server:server.digest,status,actions};
  }
  const matrix={
    baseline:compare(baseline,baseline),forward:compare(baseline,candidate),
    rollback:compare(candidate,baseline),candidate:compare(candidate,candidate),
  };
  const decision=matrix.candidate.status==='block'?'block':
    matrix.candidate.status!=='pass'||matrix.baseline.status!=='pass'?'insufficient-evidence':
    matrix.forward.status==='block'?'staged-rollout-required':matrix.rollback.status==='block'?'rollback-limited':
    matrix.forward.status!=='pass'||matrix.rollback.status!=='pass'?'insufficient-evidence':'ready';
  return {decision,matrix,diff,rollback:matrix.rollback.status,scope:'declared routes and supplied observations'};
}
