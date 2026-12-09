/**
 * Solana wallet loading.
 *
 * Two supported sources:
 *   1. Encrypted keystore file (preferred). Password comes from an env var or
 *      an interactive prompt, never from the config file.
 *   2. Raw base58 secret key in an env var (automation only).
 *
 * In both cases the secret is decoded into a web3.js Keypair and the plaintext
 * is dropped from scope as soon as possible.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';
import type { WalletRef } from '../../config.js';
import { decryptSecret, type KeystoreFile } from '../../security/keystore.js';
import { base58Decode } from '../../util/base58.js';

export interface LoadedWallet {
  keypair: Keypair;
  publicKey: string;
  /** Where the secret came from — useful for audit logs (never the secret). */
  source: 'keystore' | 'env';
}

export interface LoadWalletOptions {
  wallet?: WalletRef;
  env?: NodeJS.ProcessEnv;
  /** Interactive password prompt, used when no env var is present. */
  promptPassword?: () => Promise<string>;
  /** Test/automation override. */
  password?: string;
}

export async function loadSolanaWallet(opts: LoadWalletOptions): Promise<LoadedWallet> {
  const env = opts.env ?? process.env;
  const ref = opts.wallet;

  if (!ref) throw new Error('no Solana wallet configured (wallets.solana)');

  if (ref.keystorePath) {
    const path = ref.keystorePath;
    if (!existsSync(path)) throw new Error(`keystore not found: ${path}`);
    const store = JSON.parse(readFileSync(path, 'utf8')) as KeystoreFile;
    const password =
      opts.password ??
      env[ref.passwordEnv ?? 'PUMPBOT_KEYSTORE_PASSWORD'] ??
      (opts.promptPassword ? await opts.promptPassword() : undefined);
    if (!password) {
      throw new Error(
        `keystore password missing: set ${ref.passwordEnv ?? 'PUMPBOT_KEYSTORE_PASSWORD'} or run the interactive init`,
      );
    }
    const secret = decryptSecret(store, password);
    const keypair = Keypair.fromSecretKey(base58Decode(secret));
    return { keypair, publicKey: keypair.publicKey.toBase58(), source: 'keystore' };
  }

  if (ref.privateKeyEnv) {
    const raw = env[ref.privateKeyEnv];
    if (!raw) throw new Error(`env ${ref.privateKeyEnv} is not set`);
    const keypair = Keypair.fromSecretKey(base58Decode(raw.trim()));
    return { keypair, publicKey: keypair.publicKey.toBase58(), source: 'env' };
  }

  throw new Error('Solana wallet needs either keystorePath or privateKeyEnv');
}
