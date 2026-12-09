/**
 * EVM wallet loading (encrypted keystore or env var).
 */
import { readFileSync, existsSync } from 'node:fs';
import { Wallet } from 'ethers';
import type { WalletRef } from '../../config.js';
import { decryptSecret, type KeystoreFile } from '../../security/keystore.js';

export interface LoadEvmWalletOptions {
  wallet?: WalletRef;
  env?: NodeJS.ProcessEnv;
  promptPassword?: () => Promise<string>;
  password?: string;
}

export interface LoadedEvmWallet {
  wallet: Wallet;
  address: string;
  source: 'keystore' | 'env';
}

export async function loadEvmWallet(opts: LoadEvmWalletOptions): Promise<LoadedEvmWallet> {
  const env = opts.env ?? process.env;
  const ref = opts.wallet;
  if (!ref) throw new Error('no EVM wallet configured');

  if (ref.keystorePath) {
    if (!existsSync(ref.keystorePath)) throw new Error(`keystore not found: ${ref.keystorePath}`);
    const store = JSON.parse(readFileSync(ref.keystorePath, 'utf8')) as KeystoreFile;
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
    const wallet = new Wallet(secret);
    return { wallet, address: wallet.address, source: 'keystore' };
  }

  if (ref.privateKeyEnv) {
    const raw = env[ref.privateKeyEnv];
    if (!raw) throw new Error(`env ${ref.privateKeyEnv} is not set`);
    const wallet = new Wallet(raw.trim());
    return { wallet, address: wallet.address, source: 'env' };
  }

  throw new Error('EVM wallet needs either keystorePath or privateKeyEnv');
}
