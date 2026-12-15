import type { Plan } from './graph.ts';
export function formProps(plan: Plan) {
  return {
    method: 'post',
    action: plan.url,
    enctype: plan.multipart ? 'multipart/form-data' : 'application/x-www-form-urlencoded',
  } as const;
}
export function submitterProps(plan: Plan) {
  const props = formProps(plan);
  return {
    type: 'submit',
    formaction: props.action,
    formmethod: props.method,
    formenctype: props.enctype,
    ...(plan.action.formNoValidate && { formnovalidate: true }),
  } as const;
}
export function allowsStep(plan: Plan, previous: string | null) {
  return !plan.action.from || plan.action.from.includes(previous);
}
import { fieldName, type Address } from './decode.ts';
export function rowProps(fields: import('./graph.ts').Fields, parent: Address, field: string, row: string) {
  const node = fields[field];
  if (!node || node.type !== 'collection') throw new TypeError('expected collection');
  const address = [...parent, { field }, { row }];
  const name = (member: string) => {
    if (!Object.hasOwn(node.fields, member)) throw new TypeError('unknown row member');
    return fieldName([...address, { field: member }]);
  };
  return {
    address,
    fields: node.fields,
    name,
    identity: { type: 'hidden', name: name(node.key), value: row },
  } as const;
}
