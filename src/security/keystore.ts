/**
 * Encrypted keystore for wallet secrets.
 *
 * Format (JSON, version 1):
 * {
 *   "v": 1,
 *   "kdf": { "name": "scrypt", "salt": "<b64>", "N": 32768, "r": 8, "p": 1 },
 *   "cipher": { "name": "aes-256-gcm", "iv": "<b64>", "tag": "<b64>", "data": "<b64>" }
 * }
 *
 * The plaintext secret (base58 Solana secret key or hex EVM private key) never
 * touches disk in clear text and is only held in memory for as long as a
 * signing operation needs it. Callers should `wipe()` the buffer when done.
 */
import { randomBytes, scryptSync, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';

export interface KeystoreFile {
  v: 1;
  kdf: { name: 'scrypt'; salt: string; N: number; r: number; p: number };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string; data: string };
}

const SCRYPT_N = 32768;
const SCRYPT_r = 8;
const SCRYPT_p = 1;
const KEY_LEN = 32;

export class KeystoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeystoreError';
  }
}

/** Encrypt a secret string with a password. */
export function encryptSecret(secret: string, password: string, opts?: { N?: number }): KeystoreFile {
  if (!password) throw new KeystoreError('password is required');
  const N = opts?.N ?? SCRYPT_N;
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, KEY_LEN, { N, r: SCRYPT_r, p: SCRYPT_p, maxmem: 512 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0);
  return {
    v: 1,
    kdf: { name: 'scrypt', salt: salt.toString('base64'), N, r: SCRYPT_r, p: SCRYPT_p },
    cipher: {
      name: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: ct.toString('base64'),
    },
  };
}

/** Decrypt a keystore file back to the plaintext secret. */
export function decryptSecret(store: KeystoreFile, password: string): string {
  if (!password) throw new KeystoreError('password is required');
  if (store?.v !== 1) throw new KeystoreError(`unsupported keystore version: ${String(store?.v)}`);
  if (store.kdf?.name !== 'scrypt') throw new KeystoreError(`unsupported kdf: ${String(store.kdf?.name)}`);
  if (store.cipher?.name !== 'aes-256-gcm') throw new KeystoreError(`unsupported cipher: ${String(store.cipher?.name)}`);
  const salt = Buffer.from(store.kdf.salt, 'base64');
  const iv = Buffer.from(store.cipher.iv, 'base64');
  const tag = Buffer.from(store.cipher.tag, 'base64');
  const data = Buffer.from(store.cipher.data, 'base64');
  const key = scryptSync(password, salt, KEY_LEN, {
    N: store.kdf.N,
    r: store.kdf.r,
    p: store.kdf.p,
    maxmem: 512 * 1024 * 1024,
  });
  try {
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    const out = Buffer.concat([d.update(data), d.final()]);
    return out.toString('utf8');
  } catch {
    // Deliberately vague: a wrong password and a corrupted file are
    // indistinguishable to an attacker.
    throw new KeystoreError('failed to decrypt keystore: wrong password or corrupted file');
  } finally {
    key.fill(0);
  }
}

/** Constant-time compare helper for strings of equal expected length. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Best-effort zeroing of a secret held in a JS string. Strings are immutable,
 * so this only helps for buffers we own; prefer `SecretBox` for real secrets.
 */
export class SecretBox {
  private buf: Buffer | null;
  constructor(secret: string) {
    this.buf = Buffer.from(secret, 'utf8');
  }
  use<T>(fn: (s: string) => T): T {
    if (!this.buf) throw new KeystoreError('secret already wiped');
    return fn(this.buf.toString('utf8'));
  }
  wipe(): void {
    this.buf?.fill(0);
    this.buf = null;
  }
}
