import { validateOutputObject } from '../runtime/output.ts';
import { contractAction, type DefinedFormContract, type FormContractDefinition } from './contract-definition.ts';
import type { DecodedContractInput } from './contract-input.ts';
import type { ActionCollections, ActionFields } from './contract-validation.ts';
import { boundAction, registerBoundAction } from './contract-runtime.ts';
import type { InferSchema } from './definition.ts';
import { defineNativeFormView, type NativeFormViewOptions } from './native-view.ts';
import { bindTypedSchemaForm, type DefinedSchemaForm } from './schema-definition.ts';
import type { AnyStandardSchema, StandardSchemaV1 } from './standard-schema.ts';
import type { ObjectSchema } from '../contract/types.ts';

type ActionKey<D extends FormContractDefinition> = Extract<keyof D['actions'], string>;
type DeclaredOutput<A> = A extends ObjectSchema ? InferSchema<A> : never;
type OutputValidator<Mode, O extends AnyStandardSchema> = Mode extends 'opaque' ? O : StandardSchemaV1<unknown, DeclaredOutput<Mode>>;
type OutputOption<Mode, O extends AnyStandardSchema> = Mode extends 'opaque' ? Readonly<{ output: O }> : Readonly<{ output?: never }>;
type BoundActionForm<D extends FormContractDefinition, K extends ActionKey<D>, I extends AnyStandardSchema, O extends AnyStandardSchema> =
  DefinedSchemaForm<ActionFields<D['fields'], D['actions'][K]>, I, OutputValidator<D['actions'][K]['output'], O>,
    ActionCollections<NonNullable<D['collections']>, D['actions'][K]>, NonNullable<D['uploads']>>;
type Validators<D extends FormContractDefinition, K extends ActionKey<D>, I extends AnyStandardSchema, O extends AnyStandardSchema> =
  Readonly<{ input: I; validateDecoded?: never; validationTimeoutMs?: number }> & OutputOption<D['actions'][K]['output'], O>;
type DecodedValidator<Input, Output> =
  (input: Input, options?: StandardSchemaV1.Options) => StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>>;
type DecodedResult = ReturnType<DecodedValidator<unknown, unknown>>;
type DecodedOutput<R extends DecodedResult> = Extract<Awaited<R>, StandardSchemaV1.SuccessResult<unknown>>['value'];
const decodedVendor = 'typehtml-decoded';
// A direct Standard Schema call has no proof that it went through this form's decoder.
const unavailableDecodedInput: AnyStandardSchema = { '~standard': {
  version: 1, vendor: decodedVendor, validate: () => ({ issues: [{ message: 'Validate decoded input through the bound form.' }] }),
} };

/** Bind real validators to an action; the canonical media type and row protocol follow the bound action. */
export function bindContractAction<const D extends FormContractDefinition, K extends ActionKey<D>, I extends AnyStandardSchema, O extends AnyStandardSchema>(
  contract: DefinedFormContract<D>, actionId: K, validators: Validators<D, K, I, O>,
): BoundActionForm<D, K, I, O>;
/** Validate and transform input after the canonical decoder, with the decoded shape inferred from the declaration. */
export function bindContractAction<const D extends FormContractDefinition, K extends ActionKey<D>, Result extends DecodedResult, O extends AnyStandardSchema>(
  contract: DefinedFormContract<D>, actionId: K,
  validators: Readonly<{ input?: never; validateDecoded: (input: DecodedContractInput<DefinedFormContract<NoInfer<D>>, NoInfer<K>>, options?: StandardSchemaV1.Options) => Result;
    validationTimeoutMs?: number }> & OutputOption<D['actions'][K]['output'], O>,
): BoundActionForm<D, K, StandardSchemaV1<unknown, DecodedOutput<Result>>, O>;
export function bindContractAction<const D extends FormContractDefinition, K extends ActionKey<D>>(contract: DefinedFormContract<D>, actionId: K,
  { input, validateDecoded, output, validationTimeoutMs }: { input?: AnyStandardSchema;
    validateDecoded?: DecodedValidator<DecodedContractInput<DefinedFormContract<D>, K>, unknown>;
    output?: AnyStandardSchema; validationTimeoutMs?: number },
): DefinedSchemaForm {
  const { formId, contractSha256, wire, declaration } = contractAction(contract, actionId);
  const declared = declaration.output;
  if ((declared === 'opaque') !== (output !== undefined)) throw new TypeError('an opaque action requires an output validator and a declared output uses its contract schema');
  const schema: AnyStandardSchema | undefined = declared === 'opaque' ? output : {
    '~standard': { version: 1, vendor: 'typehtml', validate: (value) => ({ value: validateOutputObject(declared, value) }) },
  };
  if (schema === undefined) throw new TypeError('missing output validator');
  if ((input === undefined) === (validateDecoded === undefined) || validateDecoded !== undefined && typeof validateDecoded !== 'function') {
    throw new TypeError('bind an input schema or a decoded validator');
  }
  const decoded: AnyStandardSchema | undefined = validateDecoded === undefined ? undefined
    : { '~standard': { version: 1, vendor: decodedVendor, validate: (value, options) =>
      validateDecoded(value as DecodedContractInput<DefinedFormContract<D>, K>, options),
    } };
  const form = bindTypedSchemaForm(wire, { input: input === undefined ? unavailableDecodedInput : input, output: schema, validationTimeoutMs });
  registerBoundAction(form, { formId, actionId, contractSha256, primary: actionId === contract.definition.primaryActionId,
    multiple: Object.keys(contract.actions).length > 1, formNoValidate: declaration.formNoValidate === true,
    allowsAction: ({ id, path }) => Object.hasOwn(contract.actions, id) && contract.actions[id]!.wire.path === path,
  }, decoded);
  return form;
}

export function defineContractFormView(contract: DefinedFormContract, primary: DefinedSchemaForm,
  options: Omit<NativeFormViewOptions, 'additionalActions' | 'submitLabel'> = {},
) {
  const selected = contractAction(contract, contract.definition.primaryActionId);
  if (boundAction(primary)?.contractSha256 !== selected.contractSha256) throw new TypeError('the native view requires the bound primary action');
  const additional = Object.values(contract.actions).filter(action => action.actionId !== selected.actionId);
  const view = defineNativeFormView(primary, {
    ...options, submitLabel: selected.declaration.label,
    additionalActions: additional.map(({ wire, declaration }) => ({ form: wire.definition, label: declaration.label, formNoValidate: declaration.formNoValidate })),
  });
  const native = Object.freeze({ ...view, hasAction(candidate: Parameters<typeof view.hasAction>[0]) {
    return view.hasAction(candidate) && boundAction(candidate)?.contractSha256 === contract.actions[candidate.id]?.contractSha256 && Object.hasOwn(contract.actions, candidate.id);
  } });
  return Object.freeze({ view: native, binding: Object.freeze({ formId: selected.formId, actionId: selected.actionId,
    ...(additional.length === 0 ? {} : { additionalActionIds: Object.freeze(additional.map(action => action.actionId)) }),
    required: true, constraintMismatchSeverity: 'warning' as const, submitterPolicy: 'enumerate-native' as const,
  }) });
}
