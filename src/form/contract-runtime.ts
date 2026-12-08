import type { DefinedSchemaForm } from './schema-form.ts';
import type { FormActionIdentity } from './action-identity.ts';

export interface BoundActionIdentity extends FormActionIdentity {
  readonly primary: boolean;
  readonly multiple: boolean;
  readonly formNoValidate: boolean;
  readonly allowsAction: (target: Pick<DefinedSchemaForm, 'id' | 'path'>) => boolean;
}

const identities = new WeakMap<object, BoundActionIdentity>();
export function registerBoundAction(form: DefinedSchemaForm, identity: BoundActionIdentity): void { identities.set(form, Object.freeze(identity)); }
export function boundAction(form: object): BoundActionIdentity | undefined { return identities.get(form); }
