/**
 * Configuration model, defaults, and loading.
 *
 * Precedence (lowest to highest): built-in defaults -> config file ->
 * environment variables -> CLI flags.
 *
 * Secrets are never stored in the config file: wallet material lives in an
 * encrypted keystore, and the keystore password comes from an env var or an
 * interactive prompt.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { EvmChainKey, Side } from './types.js';
import type { LogLevel } from './logger.js';

export type Mode = 'dry-run' | 'live';

export interface SolanaChainConfig {
  rpcUrls: string[];
  commitment: 'processed' | 'confirmed' | 'finalized';
  /** Number of RPC endpoints to round-robin across. */
  maxConcurrency: number;
}

export interface EvmRouterConfig {
  /** Which ABI family the router implements. */
  kind: 'uniswap-v3' | 'uniswap-v2';
  address: string;
  /** Fee tiers (in hundredths of a bip, i.e. 500 = 0.05%) for V3 routers. */
  feeTiers?: number[];
}

export interface EvmChainConfig {
  chainId: number;
  rpcUrls: string[];
  nativeSymbol: string;
  nativeDecimals: number;
  /** Canonical WETH/WBNB/WAVAX style wrapper (WETH9 compatible). */
  wrappedNative: string;
  routers: EvmRouterConfig[];
  explorerTxUrl?: string;
}

export interface WalletRef {
  /** Path to an encrypted keystore file. */
  keystorePath?: string;
  /** Env var holding a raw private key (automation only, discouraged). */
  privateKeyEnv?: string;
  /** Keystore password env var (defaults to PUMPBOT_KEYSTORE_PASSWORD). */
  passwordEnv?: string;
}

export interface DefaultsConfig {
  /** Default spend per buy, in the chain's native token, as a decimal string. */
  amountNative: string;
  slippageBps: number;
  maxAttempts: number;
  retryDelayMs: number;
  /** Refuse a second buy of the same token inside this window. */
  duplicateWindowMs: number;
  /** How long to wait for confirmation before giving up. */
  confirmTimeoutMs: number;
  /** Validity window of a single attempt, in ms (refreshed before every attempt). */
  intentDeadlineMs: number;
  /** After how long an untouched intent is treated as abandoned, in ms. */
  staleIntentMs: number;
  /** Solana compute unit price in micro-lamports per CU. */
  solanaComputeUnitPriceMicroLamports?: number;
  /** EVM EIP-1559 max priority fee, in gwei (decimal string). */
  evmMaxPriorityFeeGwei?: string;
  /** Hard cap for the EIP-1559 maxFeePerGas, in gwei (decimal string). */
  evmMaxFeeGwei?: string;
  /** Multiplier applied to the network base fee for maxFeePerGas. */
  evmGasMultiplier: number;
  /** Jupiter API key (optional, raises rate limits). */
  jupiterApiKeyEnv?: string;
  /**
   * Take-profit threshold in bps for the `manage` command
   * (3000 = sell at +30 %). 0 disables it.
   */
  takeProfitBps: number;
  /**
   * Stop-loss threshold in bps for the `manage` command
   * (2000 = sell at -20 %). 0 disables it.
   */
  stopLossBps: number;
}

export interface PolicyConfig {
  /** Hard cap on how much native value may go into one token. */
  maxBuyPerTokenNative: string;
  /** Minimum quoted liquidity in USD (0 disables the check). */
  minLiquidityUsd: number;
  /**
   * Largest share of the supply a single wallet may hold, in bps
   * (0 disables the check).
   */
  maxTopHolderBps: number;
  /**
   * Largest share of the supply the developer / creator wallet may hold, in
   * bps (0 disables the check).
   */
  maxDevWalletBps: number;
  /** Skip pools younger than this many minutes (0 disables the check). */
  minPairAgeMinutes: number;
  /** Skip pools older than this many minutes (0 disables the check). */
  maxPairAgeMinutes: number;
  /** Only these mints are tradeable (empty = all allowed). */
  allowMints: string[];
  /** These mints are never traded. */
  denyMints: string[];
  /** Max concurrent open intents per token. */
  maxOpenIntents: number;
}

export interface MarketConfig {
  /** Base url of the market data API (DexScreener compatible). */
  apiUrl: string;
  /** Env var holding an API key for the market data API (optional). */
  apiKeyEnv?: string;
  /**
   * Reference tokens used to price the native coin in USD, per chain.
   * `{ base: wrapped native, quote: stablecoin }`.
   */
  nativeReferences?: Record<string, { base: string; quote: string }>;
}

export interface BotConfig {
  mode: Mode;
  logLevel: LogLevel;
  /** Which EVM chain to use when the caller does not name one. */
  defaultEvmChain: EvmChainKey;
  solana: SolanaChainConfig;
  evm: Record<string, EvmChainConfig>;
  wallets: {
    solana?: WalletRef;
    evm?: Record<string, WalletRef>;
  };
  defaults: DefaultsConfig;
  policy: PolicyConfig;
  /** Where the execution ledger lives. */
  ledgerPath: string;
  /**
   * Namespace inside the ledger. Two bot instances that share a ledger file
   * but run different strategies must use different namespaces, otherwise they
   * see each other's intents and block each other's trades.
   */
  ledgerNamespace: string;
  /** Market data source used for discovery, liquidity and price. */
  market: MarketConfig;
}

export const DEFAULT_CONFIG_PATH = 'pumpbot.config.json';

export function defaultConfig(): BotConfig {
  return {
    mode: 'dry-run',
    logLevel: 'info',
    defaultEvmChain: 'bsc',
    solana: {
      rpcUrls: ['https://api.mainnet-beta.solana.com'],
      commitment: 'processed',
      maxConcurrency: 4,
    },
    evm: {},
    wallets: { evm: {} },
    defaults: {
      amountNative: '0.02',
      slippageBps: 500,
      maxAttempts: 3,
      retryDelayMs: 400,
      duplicateWindowMs: 60_000,
      confirmTimeoutMs: 60_000,
      intentDeadlineMs: 120_000,
      staleIntentMs: 600_000,
      solanaComputeUnitPriceMicroLamports: 100_000,
      evmMaxPriorityFeeGwei: '0.5',
      evmGasMultiplier: 1.3,
      jupiterApiKeyEnv: 'JUPITER_API_KEY',
      takeProfitBps: 0,
      stopLossBps: 0,
    },
    policy: {
      maxBuyPerTokenNative: '1',
      minLiquidityUsd: 0,
      maxTopHolderBps: 0,
      maxDevWalletBps: 0,
      minPairAgeMinutes: 0,
      maxPairAgeMinutes: 0,
      allowMints: [],
      denyMints: [],
      maxOpenIntents: 1,
    },
    ledgerPath: '.pumpbot/ledger.db',
    ledgerNamespace: 'default',
    market: {
      apiUrl: 'https://api.dexscreener.com',
      apiKeyEnv: 'PUMPBOT_MARKET_API_KEY',
    },
  };
}

export function loadConfig(opts: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  overrides?: DeepPartial<BotConfig>;
}): BotConfig {
  const env = opts.env ?? process.env;
  const path = resolve(opts.configPath ?? env.PUMPBOT_CONFIG ?? DEFAULT_CONFIG_PATH);
  const cfg = defaultConfig();

  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as DeepPartial<BotConfig>;
    mergeInto(cfg as unknown as Record<string, unknown>, raw as unknown as Record<string, unknown>);
  }
  if (opts.overrides) {
    mergeInto(
      cfg as unknown as Record<string, unknown>,
      opts.overrides as unknown as Record<string, unknown>,
    );
  }
  applyEnv(cfg, env);
  validateConfig(cfg);
  return cfg;
}

export function applyEnv(cfg: BotConfig, env: NodeJS.ProcessEnv): void {
  if (env.PUMPBOT_MODE === 'live') cfg.mode = 'live';
  if (env.PUMPBOT_MODE === 'dry-run') cfg.mode = 'dry-run';
  if (env.PUMPBOT_LOG_LEVEL) cfg.logLevel = env.PUMPBOT_LOG_LEVEL as LogLevel;
  if (env.PUMPBOT_DEFAULT_EVM_CHAIN) cfg.defaultEvmChain = env.PUMPBOT_DEFAULT_EVM_CHAIN as EvmChainKey;
  if (env.PUMPBOT_LEDGER) cfg.ledgerPath = env.PUMPBOT_LEDGER;
  if (env.PUMPBOT_LEDGER_NS) cfg.ledgerNamespace = env.PUMPBOT_LEDGER_NS;
  if (env.PUMPBOT_MARKET_API_URL) cfg.market.apiUrl = env.PUMPBOT_MARKET_API_URL;
  if (env.PUMPBOT_MARKET_API_KEY_ENV) cfg.market.apiKeyEnv = env.PUMPBOT_MARKET_API_KEY_ENV;
  if (env.PUMPBOT_SOLANA_RPC) {
    cfg.solana.rpcUrls = env.PUMPBOT_SOLANA_RPC.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (env.PUMPBOT_EVM_RPC) {
    const chain = cfg.defaultEvmChain;
    const existing = cfg.evm[chain];
    if (existing) existing.rpcUrls = env.PUMPBOT_EVM_RPC.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (env.PUMPBOT_SLIPPAGE_BPS) cfg.defaults.slippageBps = Number(env.PUMPBOT_SLIPPAGE_BPS);
  if (env.PUMPBOT_AMOUNT) cfg.defaults.amountNative = env.PUMPBOT_AMOUNT;
  if (env.PUMPBOT_MAX_ATTEMPTS) cfg.defaults.maxAttempts = Number(env.PUMPBOT_MAX_ATTEMPTS);
}

export function validateConfig(cfg: BotConfig): void {
  if (cfg.mode !== 'live' && cfg.mode !== 'dry-run') throw new Error(`invalid mode: ${cfg.mode}`);
  if (!Number.isFinite(cfg.defaults.slippageBps) || cfg.defaults.slippageBps < 0 || cfg.defaults.slippageBps > 5000) {
    throw new Error(`slippageBps out of range (0..5000): ${cfg.defaults.slippageBps}`);
  }
  if (cfg.defaults.maxAttempts < 1) throw new Error('maxAttempts must be >= 1');
  if (!Number.isFinite(cfg.defaults.intentDeadlineMs) || cfg.defaults.intentDeadlineMs < 1_000) {
    throw new Error(`intentDeadlineMs must be >= 1000: ${cfg.defaults.intentDeadlineMs}`);
  }
  if (!Number.isFinite(cfg.defaults.staleIntentMs) || cfg.defaults.staleIntentMs < 1_000) {
    throw new Error(`staleIntentMs must be >= 1000: ${cfg.defaults.staleIntentMs}`);
  }
  // `minLiquidityUsd` is enforced through the market data client. When it is
  // enabled the trade path fails closed if the market data cannot be read.
  if (!Number.isFinite(cfg.policy.minLiquidityUsd) || cfg.policy.minLiquidityUsd < 0) {
    throw new Error(`minLiquidityUsd must be >= 0: ${cfg.policy.minLiquidityUsd}`);
  }
  for (const [key, value] of [
    ['maxTopHolderBps', cfg.policy.maxTopHolderBps],
    ['maxDevWalletBps', cfg.policy.maxDevWalletBps],
    ['minPairAgeMinutes', cfg.policy.minPairAgeMinutes],
    ['maxPairAgeMinutes', cfg.policy.maxPairAgeMinutes],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be >= 0: ${value}`);
  }
  if (
    cfg.policy.minPairAgeMinutes > 0 &&
    cfg.policy.maxPairAgeMinutes > 0 &&
    cfg.policy.minPairAgeMinutes > cfg.policy.maxPairAgeMinutes
  ) {
    throw new Error('policy.minPairAgeMinutes must not exceed policy.maxPairAgeMinutes');
  }
  if (!Number.isFinite(cfg.defaults.takeProfitBps) || cfg.defaults.takeProfitBps < 0) {
    throw new Error(`takeProfitBps must be >= 0: ${cfg.defaults.takeProfitBps}`);
  }
  if (!Number.isFinite(cfg.defaults.stopLossBps) || cfg.defaults.stopLossBps < 0) {
    throw new Error(`stopLossBps must be >= 0: ${cfg.defaults.stopLossBps}`);
  }
  if (!cfg.ledgerNamespace.trim()) throw new Error('ledgerNamespace must not be empty');
  if (!cfg.solana.rpcUrls.length) throw new Error('at least one Solana RPC url is required');
  for (const [key, chain] of Object.entries(cfg.evm)) {
    if (!chain.rpcUrls?.length) throw new Error(`chain ${key} has no rpc url`);
    if (!Number.isFinite(chain.chainId)) throw new Error(`chain ${key} has an invalid chainId`);
    for (const r of chain.routers ?? []) {
      if (!isEvmAddress(r.address)) throw new Error(`chain ${key} router address invalid: ${r.address}`);
    }
  }
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

function mergeInto(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const cur = (target[k] ?? {}) as Record<string, unknown>;
      mergeInto(cur, v as Record<string, unknown>);
      target[k] = cur;
    } else if (v !== undefined) {
      target[k] = v;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Address helpers                                                     */
/* ------------------------------------------------------------------ */

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;

export function isSolanaAddress(a: string): boolean {
  return BASE58.test(a.trim());
}

export function isEvmAddress(a: string): boolean {
  return EVM.test(a.trim());
}

export function isSolanaMint(a: string): boolean {
  const t = a.trim();
  return BASE58.test(t) && t.length >= 32 && t.length <= 44;
}

/** Guess the chain family from a pasted address. */
export function detectChainKind(address: string): 'solana' | 'evm' | 'unknown' {
  const a = address.trim();
  if (isEvmAddress(a)) return 'evm';
  if (isSolanaAddress(a)) return 'solana';
  return 'unknown';
}

export function walletRefFor(cfg: BotConfig, chain: string): WalletRef | undefined {
  if (chain === 'solana') return cfg.wallets.solana;
  return cfg.wallets.evm?.[chain];
}

export function sideLabel(side: Side): string {
  return side === 'buy' ? 'BUY' : 'SELL';
}
