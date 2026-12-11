import type { FormCollections } from './collections.ts';
import type { FormField, FormFields } from './fields.ts';
import type { DefinedWireForm } from './wire-manifest.ts';

export interface FormActionValidation {
  /** Require submission of these fixed fields. Strings must also be nonempty. */
  readonly requiredFields?: readonly string[];
  /** Override the shared minimum for the named collections. */
  readonly minRows?: Readonly<Record<string, number>>;
}

type RequiredField<F extends FormField> = F extends { readonly type: 'string' }
  ? Omit<F, 'required' | 'minLength'> & Readonly<{ required: true; minLength: number }>
  : Omit<F, 'required'> & Readonly<{ required: true }>;
type RequiredList<A> = A extends { readonly validation: { readonly requiredFields: infer List extends readonly string[] } } ? List : never;
type TuplePositions<List> = Extract<keyof List, `${number}`>;
type GuaranteedAtPosition<List, Name> = {
  [Index in TuplePositions<List>]: List[Index] extends Name ? true : never;
}[TuplePositions<List>];
type Rules<A> = A extends { readonly validation?: infer V extends FormActionValidation } ? V : never;
type PossibleNames<A> = NonNullable<Rules<A>['requiredFields']>[number];

export type ActionFields<F extends FormFields, A> = A extends unknown ? {
  [Name in keyof F]: Name extends PossibleNames<A>
    ? true extends GuaranteedAtPosition<RequiredList<A>, Name> ? RequiredField<F[Name]> : F[Name] | RequiredField<F[Name]>
    : F[Name];
} : never;

export type ActionCollections<C extends FormCollections, A> = A extends unknown ? {
  [Name in keyof C]: Rules<A> extends never ? C[Name]
    : Name extends keyof NonNullable<Rules<A>['minRows']> ? Omit<C[Name], 'minItems'> & Readonly<{ minItems?: number }> : C[Name];
} : never;

type TransportValidation = Pick<DefinedWireForm['definition'], 'fields' | 'collections'>;

/** Compile only validation bounds. Names, codecs, capacity and request limits come from the shared wire. */
export function compileActionValidation(validation: FormActionValidation, shared: TransportValidation): {
  readonly declaration: FormActionValidation;
  readonly transport: TransportValidation;
} {
  if (validation === null || typeof validation !== 'object' || Array.isArray(validation) ||
      Object.keys(validation).some(key => key !== 'requiredFields' && key !== 'minRows')) {
    throw new TypeError('invalid action validation');
  }

  const { requiredFields, minRows } = validation;
  const fields = { ...shared.fields };
  if (requiredFields !== undefined) {
    if (!Array.isArray(requiredFields)) throw new TypeError('requiredFields must be a list of fixed field names');
    const required = new Set<string>();
    for (const name of requiredFields) {
      if (typeof name !== 'string' || !Object.hasOwn(shared.fields, name) || required.has(name)) {
        throw new TypeError('requiredFields must contain distinct declared fixed field names');
      }
      required.add(name);
      const field = shared.fields[name]!;
      if (field.type === 'string') {
        if (field.maxLength === 0 || field.const === '' || field.enum?.every(value => value === '')) {
          throw new TypeError(`required field ${name} cannot accept a nonempty string`);
        }
        fields[name] = { ...field, required: true, minLength: Math.max(1, field.minLength ?? 0) };
      } else {
        if (field.type === 'array' && field.maxItems === 0) throw new TypeError(`required field ${name} cannot accept an item`);
        fields[name] = { ...field, required: true };
      }
    }
  }

  const collections = { ...shared.collections };
  if (minRows !== undefined) {
    if (minRows === null || typeof minRows !== 'object' || Array.isArray(minRows)) throw new TypeError('minRows must map collections to minimum counts');
    for (const [name, count] of Object.entries(minRows)) {
      const group = Object.hasOwn(collections, name) ? collections[name]! : undefined;
      if (group === undefined || !Number.isSafeInteger(count) || count < 0 || count > group.maxItems) {
        throw new TypeError('minRows must specify counts between zero and the declared collection maximum');
      }
      collections[name] = { ...group, minItems: count };
    }
  }

  return {
    declaration: { ...(requiredFields === undefined ? {} : { requiredFields: [...requiredFields].sort() }),
      ...(minRows === undefined ? {} : { minRows }) },
    transport: { fields, ...(shared.collections === undefined ? {} : { collections }) },
  };
}
