import { canonicalJson } from '../contract/canonical-json.ts';
import { sha256Hex } from '../contract/behavior.ts';
import { decodeStrictJson } from '../contract/strict-json.ts';
import { validateObjectSchema } from '../contract/validate.ts';
import type { ObjectSchema } from '../contract/types.ts';
import { validateFormAddress } from './form-options.ts';
import { defineWireForm, type DefinedWireForm, type WireFormDefinition } from './wire-manifest.ts';
import type { FormActionIdentity } from './action-identity.ts';

export const FORM_CONTRACT_FORMAT = 'typehtml-form/2';

export interface FormContractAction {
  readonly path: string;
  readonly label: string;
  readonly formNoValidate?: boolean;
  readonly output: 'opaque' | ObjectSchema;
}

export interface FormContractDefinition extends Omit<WireFormDefinition, 'id' | 'path' | 'format'> {
  readonly format: typeof FORM_CONTRACT_FORMAT;
  readonly formId: string;
  readonly primaryActionId: string;
  readonly actions: Readonly<Record<string, FormContractAction>>;
}

export interface CompiledFormAction<Action extends FormContractAction = FormContractAction, Wire extends DefinedWireForm = DefinedWireForm> extends FormActionIdentity {
  readonly declaration: Action;
  readonly wire: Wire;
}

type ContractWire<D extends FormContractDefinition> = DefinedWireForm<D['fields'], NonNullable<D['collections']>, NonNullable<D['uploads']>>;
export interface DefinedFormContract<D extends FormContractDefinition = FormContractDefinition> {
  readonly definition: D;
  readonly behaviorSha256: string;
  readonly actions: { readonly [K in keyof D['actions']]: CompiledFormAction<D['actions'][K], ContractWire<D>> };
}

const compiled = new WeakSet<object>();

function digest(data: unknown) { return sha256Hex(new TextEncoder().encode(canonicalJson(data))); }

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertKeys(value: unknown, keys: readonly string[], name: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new TypeError(`invalid ${name}`);
}

export function defineFormContract<const D extends FormContractDefinition>(definition: D): DefinedFormContract<D>;
export function defineFormContract(definition: FormContractDefinition): DefinedFormContract {
  const data = decodeStrictJson(canonicalJson(definition), { integerOnly: true }) as unknown as FormContractDefinition;
  assertKeys(data, ['format', 'formId', 'primaryActionId', 'actions', 'fields', 'collections', 'uploads', 'multipart', 'limits', 'protocol'], 'form contract');
  const { format, formId, primaryActionId, actions, ...transport } = data;
  if (format !== FORM_CONTRACT_FORMAT) throw new TypeError('unsupported form contract format');
  validateFormAddress({ id: formId, path: '/' });
  if (formId.length > 80 || actions === null || typeof actions !== 'object' || Array.isArray(actions) || !Object.hasOwn(actions, primaryActionId)) throw new TypeError('expected a declared primary action');
  if (Object.keys(actions).length > 8) throw new TypeError('a form supports at most eight actions');
  const normalizedActions: Record<string, FormContractAction> = Object.create(null);
  const compiledActions: Record<string, CompiledFormAction> = Object.create(null);
  const paths = new Set<string>();
  const names = new Set<string>();
  for (const [actionId, action] of Object.entries(actions)) {
    assertKeys(action, ['path', 'label', 'formNoValidate', 'output'], 'form action');
    validateFormAddress({ id: actionId, path: action.path });
    if (actionId.length > 80 || names.has(actionId.toLowerCase()) || paths.has(action.path)) throw new TypeError('form actions must have distinct paths and case-insensitive IDs');
    if (typeof action.label !== 'string' || action.label.trim() === '' || (action.formNoValidate !== undefined && typeof action.formNoValidate !== 'boolean')) throw new TypeError('invalid form action appearance');
    paths.add(action.path);
    names.add(actionId.toLowerCase());
    const declaration = freeze({ path: action.path, label: action.label, ...(action.formNoValidate === undefined ? {} : { formNoValidate: action.formNoValidate }),
      output: action.output === 'opaque' ? 'opaque' as const : validateObjectSchema(action.output, '/actions/output'),
    });
    const wire = defineWireForm({ ...transport, id: actionId, path: action.path,
      ...(Object.keys(transport.collections ?? {}).length === 0 ? {} : { limits: { maxKeyBytes: 512, ...transport.limits } }),
    });
    const contractSha256 = digest({ format, formId, primaryActionId, wire: wire.definition, output: declaration.output, formNoValidate: declaration.formNoValidate === true });
    normalizedActions[actionId] = declaration;
    compiledActions[actionId] = Object.freeze({ formId, actionId, contractSha256, wire, declaration });
  }
  const { format: _format, id: _id, path: _path, ...normalizedTransport } = compiledActions[primaryActionId]!.wire.definition;
  const normalized = freeze({ format, formId, primaryActionId, actions: normalizedActions, ...normalizedTransport });
  const contract = Object.freeze({ definition: normalized, behaviorSha256: digest(normalized), actions: Object.freeze(compiledActions) });
  compiled.add(contract);
  return contract;
}

export function contractAction<const D extends FormContractDefinition, K extends Extract<keyof D['actions'], string>>(contract: DefinedFormContract<D>, actionId: K): DefinedFormContract<D>['actions'][K] {
  if (!compiled.has(contract) || !Object.hasOwn(contract.actions, actionId)) throw new TypeError('unknown form contract action');
  return contract.actions[actionId];
}
