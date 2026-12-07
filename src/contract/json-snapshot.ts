import { sourceSha256, type InputDigestSink } from './behavior.ts';
import { decodeStrictJson, readBoundedJsonBytes } from './strict-json.ts';

export function decodeContractSnapshot(bytes: Uint8Array, digest?: string) {
  const value = decodeStrictJson(bytes, { integerOnly: true });
  const format = value !== null && typeof value === 'object' && !Array.isArray(value) ? value.format : undefined;
  return { value, format, sourceSha256: digest ?? sourceSha256(bytes) };
}

export type ContractSnapshot = Readonly<ReturnType<typeof decodeContractSnapshot>>;

export async function readContractSnapshot(path: string, onInput?: InputDigestSink): Promise<ContractSnapshot> {
  const bytes = await readBoundedJsonBytes(path);
  if (onInput === undefined) return decodeContractSnapshot(bytes);
  const sha256 = sourceSha256(bytes);
  onInput(path, sha256);
  return decodeContractSnapshot(bytes, sha256);
}
