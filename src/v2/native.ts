import type {Plan} from './graph.ts';
export function formProps(plan:Plan) {
  return {method:'post',action:plan.url,enctype:plan.multipart?'multipart/form-data':'application/x-www-form-urlencoded'} as const;
}
export function submitterProps(plan:Plan) {
  const props=formProps(plan);
  return {type:'submit',formaction:props.action,formmethod:props.method,formenctype:props.enctype} as const;
}
export function allowsStep(plan:Plan,previous:string|null) {
  return !plan.action.from || plan.action.from.includes(previous);
}
