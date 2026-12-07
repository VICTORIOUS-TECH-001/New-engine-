import { fromBase64Url, toArrayBuffer, toBase64Url } from '../utils/id.js';

const encoder = new TextEncoder();
const AAD = encoder.encode('victorious-ai-studio/provider-credential/v1');

function encryptionKeyBytes(secret: string): Uint8Array {
  const trimmed = secret.trim();
  if (/^[a-f\d]{64}$/iu.test(trimmed)) {
    return Uint8Array.from(trimmed.match(/.{2}/gu) ?? [], (byte) => Number.parseInt(byte, 16));
  }
  try {
    const normalized = trimmed.replaceAll('-', '+').replaceAll('_', '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const raw = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    if (raw.byteLength === 32) return raw;
  } catch {
    // Use the validation error below for bad secrets.
  }
  throw new Error('CREDENTIAL_ENCRYPTION_KEY must be exactly 32 bytes as 64 hex characters or base64.');
}

async function importKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', toArrayBuffer(encryptionKeyBytes(secret)), 'AES-GCM', false, usage);
}

export async function encryptCredential(plaintext: string, secret: string): Promise<string> {
  if (!plaintext) throw new Error('A provider API key cannot be empty.');
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(AAD), tagLength: 128 },
    await importKey(secret, ['encrypt']),
    toArrayBuffer(encoder.encode(plaintext)),
  );
  return `v1.${toBase64Url(nonce)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptCredential(envelope: string, secret: string): Promise<string> {
  const [version, nonceText, ciphertextText, extra] = envelope.split('.');
  if (version !== 'v1' || !nonceText || !ciphertextText || extra) {
    throw new Error('Stored provider credential has an unsupported encryption format.');
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(fromBase64Url(nonceText)), additionalData: toArrayBuffer(AAD), tagLength: 128 },
    await importKey(secret, ['decrypt']),
    toArrayBuffer(fromBase64Url(ciphertextText)),
  );
  return new TextDecoder().decode(plaintext);
}
