import { CsrfError } from './csrf-error.ts';

const utf8 = new TextEncoder();

export async function sha256Utf8(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', utf8.encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function assertFetchCsrfToken(received: string, expected: string): Promise<void> {
  const { subtle } = globalThis.crypto;
  // Let Web Crypto verify a fixed-size authenticator with an ephemeral key.
  const key = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const expectedSignature = await subtle.sign('HMAC', key, utf8.encode(expected));
  if (!await subtle.verify('HMAC', key, expectedSignature, utf8.encode(received))) throw new CsrfError();
}
