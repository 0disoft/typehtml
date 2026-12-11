import type { DefinedFormContract, FormContractDefinition } from './contract.ts';
import type { ActionCollections, ActionFields } from './contract-validation.ts';
import type { FormCollection, FormCollections } from './collections.ts';
import type { FormField, FormFields, ScalarFormField } from './fields.ts';

type ScalarValue<F extends ScalarFormField> = F extends { readonly const: infer Value } ? Value
  : F extends { readonly enum: readonly (infer Value)[] } ? Value
  : F extends { readonly type: 'integer' } ? number
  : F extends { readonly type: 'boolean' } ? boolean : string;

type Leaf = Readonly<{ value: unknown; present: boolean }>;
type Leaves = Readonly<Record<string, Leaf>>;
type FieldLeaf<F extends FormField> = {
  value: F extends { readonly type: 'array'; readonly items: infer Item extends ScalarFormField } ? readonly ScalarValue<Item>[]
    : F extends ScalarFormField ? ScalarValue<F> : never;
  present: F extends { readonly required: true } | { readonly type: 'array' | 'boolean' } ? true : false;
};
type FieldLeaves<F extends FormFields> = {
  [K in keyof F]: FieldLeaf<F[K]>;
};
type CollectionLeaves<C extends FormCollections> = {
  [K in keyof C]: { value: readonly ObjectFromPaths<FieldLeaves<C[K]['fields']>>[]; present: true };
};

type Head<Path extends string> = Path extends `${infer First}.${string}` ? First : Path;
type Names<T extends Leaves> = Extract<keyof T, string>;
type PresentHeads<T extends Leaves> = { [P in Names<T>]: T[P]['present'] extends true ? Head<P> : never }[Names<T>];
type Children<T extends Leaves, Key extends string> = {
  [P in Names<T> as P extends `${Key}.${infer Tail}` ? Tail : never]: T[P];
};
type PathValue<T extends Leaves, Key extends string> = Key extends keyof T ? T[Key]['value'] : ObjectFromPaths<Children<T, Key>>;
type ObjectFromPaths<T extends Leaves> = {
  readonly [K in PresentHeads<T>]: PathValue<T, K>;
} & {
  readonly [K in Exclude<Head<Names<T>>, PresentHeads<T>>]?: PathValue<T, K>;
};

type IndexedKey<T> = Extract<keyof T, `${string}[${string}`>;
type MemberFields<C extends FormCollections> = C[keyof C] extends infer Group
  ? Group extends FormCollection ? Group['fields'] : never : never;
type UnsupportedFields<F> = F extends FormFields
  ? string extends keyof F ? true : IndexedKey<F> extends never
    ? FormField extends F[keyof F] ? true : false
    : true
  : false;

type DecodedFields<D extends FormContractDefinition, F extends FormFields, C extends FormCollections> =
  true extends UnsupportedFields<F> | UnsupportedFields<MemberFields<C>> ? unknown
    : 'collections' extends keyof D
      ? undefined extends D['collections'] ? unknown
        : string extends keyof C ? unknown : ObjectFromPaths<FieldLeaves<F> & CollectionLeaves<C>>
      : ObjectFromPaths<FieldLeaves<F>>;

type DecodedAction<D extends FormContractDefinition, K extends keyof D['actions']> =
  K extends keyof D['actions'] ? DecodedFields<D, ActionFields<D['fields'], D['actions'][K]>,
    'collections' extends keyof D ? ActionCollections<NonNullable<D['collections']>, D['actions'][K]> : {}> : never;

/**
 * Successful canonical transport decoding, before the application's validator.
 * Omit the action ID to describe input from any declared action.
 * Widened declarations, file uploads and explicitly indexed paths fall back to unknown.
 */
export type DecodedContractInput<C extends DefinedFormContract,
  K extends Extract<keyof C['actions'], string> = Extract<keyof C['actions'], string>> =
  C extends DefinedFormContract<infer D>
    ? 'uploads' extends keyof D ? [keyof NonNullable<D['uploads']>] extends [never] ? DecodedAction<D, K> : unknown
      : DecodedAction<D, K>
    : never;
