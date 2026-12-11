/**
 * Trade router: turns a pasted address into a routed, policy-checked trade.
 *
 * Chain detection:
 *   - `0x…` (40 hex)  -> EVM chain (the configured default EVM chain, or the
 *                        one named by the caller)
 *   - base58 (32-44)  -> Solana
 *
 * Pool selection is delegated to the chain adapter, which prefers the Pump
 * bonding curve, then the canonical PumpSwap pool, then a general router.
 */
import type { ChainAdapter } from '../chains/adapter.js';
import { EvmChainAdapter } from '../chains/evm/evmChain.js';
import { EVM_CHAINS } from '../chains/evm/chains.js';
import { loadEvmWallet } from '../chains/evm/wallet.js';
import type { HolderAnalyzer } from '../chains/market/holders.js';
import type { MarketDataClient } from '../chains/market/marketData.js';
import { SolanaChainAdapter } from '../chains/solana/solanaChain.js';
import { loadSolanaWallet } from '../chains/solana/wallet.js';
import { JupiterRouter } from '../chains/solana/jupiter.js';
import { Executor } from './executor.js';
import { EntryFilter, gateFailure, hasActiveFilters } from './scan.js';
import type { BotConfig } from '../config.js';
import { detectChainKind, isEvmAddress, isSolanaMint } from '../config.js';
import type { ExecutionOptions, ExecutionResult, Side, TokenRef } from '../types.js';
import { formatUnits, parseUnits } from '../util/decimal.js';
import type { Ledger } from '../db.js';
import type { Logger } from '../logger.js';

export interface RouterDeps {
  config: BotConfig;
  ledger: Ledger;
  logger: Logger;
  promptPassword?: () => Promise<string>;
  /** Market data source used by the entry filters (optional). */
  market?: MarketDataClient;
  /** Holder data source used by the entry filters (optional). */
  holders?: HolderAnalyzer;
}

export interface TradeRequest {
  address: string;
  side: Side;
  /**
   * Amount as a decimal string.
   *
   * For a buy this is the native-token amount (SOL/BNB/…). For a sell this is
   * the *token* amount, parsed with the token's own decimals.
   */
  amountNative?: string;
  /** Amount in raw token units (for sells, or when the caller knows them). */
  amountRaw?: bigint;
  /** Sell the entire token balance instead of a fixed amount. */
  sellAll?: boolean;
  /** Override the token decimals (used when metadata cannot be read). */
  tokenDecimals?: number;
  slippageBps?: number;
  chain?: string;
  force?: boolean;
  dryRun?: boolean;
}

export class TradeRouter {
  private cfg: BotConfig;
  private ledger: Ledger;
  private logger: Logger;
  private promptPassword?: () => Promise<string>;
  private executor: Executor;
  private adapters = new Map<string, ChainAdapter>();
  private entryFilter?: EntryFilter;

  constructor(deps: RouterDeps) {
    this.cfg = deps.config;
    this.ledger = deps.ledger;
    this.logger = deps.logger;
    this.promptPassword = deps.promptPassword;
    this.executor = new Executor({
      ledger: deps.ledger,
      logger: deps.logger,
      duplicateWindowMs: deps.config.defaults.duplicateWindowMs,
      maxAttempts: deps.config.defaults.maxAttempts,
      retryDelayMs: deps.config.defaults.retryDelayMs,
      confirmTimeoutMs: deps.config.defaults.confirmTimeoutMs,
      maxOpenIntents: deps.config.policy.maxOpenIntents,
      deadlineWindowMs: deps.config.defaults.intentDeadlineMs,
      staleIntentMs: deps.config.defaults.staleIntentMs,
      dryRun: deps.config.mode === 'dry-run',
    });

    // The entry filters only run when at least one of them is switched on, so
    // a default configuration never talks to the market data service.
    const filters = {
      minLiquidityUsd: deps.config.policy.minLiquidityUsd,
      maxTopHolderBps: deps.config.policy.maxTopHolderBps,
      maxDevWalletBps: deps.config.policy.maxDevWalletBps,
      minPairAgeMinutes: deps.config.policy.minPairAgeMinutes,
      maxPairAgeMinutes: deps.config.policy.maxPairAgeMinutes,
    };
    if (deps.market && hasActiveFilters(filters)) {
      this.entryFilter = new EntryFilter({
        market: deps.market,
        holders: deps.holders,
        logger: deps.logger,
        filters,
      });
    }
  }

  /** The entry filter, when one is active. */
  get filters(): EntryFilter | undefined {
    return this.entryFilter;
  }

  /** Resolve the chain + adapter for an address. */
  async resolve(address: string, chainOverride?: string): Promise<{ token: TokenRef; adapter: ChainAdapter }> {
    const kind = detectChainKind(address);
    if (kind === 'unknown') {
      throw new Error(
        `"${address}" is neither a Solana mint (base58) nor an EVM contract (0x + 40 hex)`,
      );
    }
    if (kind === 'solana') {
      if (!isSolanaMint(address)) throw new Error(`"${address}" is not a valid Solana mint address`);
      const adapter = await this.solanaAdapter();
      return {
        token: {
          kind: 'solana',
          chain: 'solana',
          address: address.trim(),
          nativeSymbol: 'SOL',
        },
        adapter,
      };
    }
    if (!isEvmAddress(address)) throw new Error(`"${address}" is not a valid EVM address`);
    const chainKey = chainOverride ?? this.cfg.defaultEvmChain;
    const adapter = await this.evmAdapter(chainKey);
    const chainCfg = this.chainConfig(chainKey);
    return {
      token: {
        kind: 'evm',
        chain: chainKey as TokenRef['chain'],
        address: address.trim(),
        nativeSymbol: chainCfg.nativeSymbol,
      },
      adapter,
    };
  }

  private chainConfig(chainKey: string) {
    const configured = this.cfg.evm[chainKey];
    if (configured) return configured;
    const builtin = EVM_CHAINS[chainKey];
    if (!builtin) throw new Error(`unknown EVM chain "${chainKey}"`);
    return builtin;
  }

  private async solanaAdapter(): Promise<ChainAdapter> {
    const cached = this.adapters.get('solana');
    if (cached) return cached;
    const { keypair } = await loadSolanaWallet({
      wallet: this.cfg.wallets.solana,
      promptPassword: this.promptPassword,
    });
    const jupiterApiKey = this.cfg.defaults.jupiterApiKeyEnv
      ? process.env[this.cfg.defaults.jupiterApiKeyEnv]
      : undefined;
    const adapter = new SolanaChainAdapter({
      rpcUrls: this.cfg.solana.rpcUrls,
      keypair,
      commitment: this.cfg.solana.commitment,
      priorityFeeMicroLamports: this.cfg.defaults.solanaComputeUnitPriceMicroLamports,
      jupiter: new JupiterRouter({ apiKey: jupiterApiKey }),
    });
    this.adapters.set('solana', adapter);
    return adapter;
  }

  private async evmAdapter(chainKey: string): Promise<ChainAdapter> {
    const cached = this.adapters.get(chainKey);
    if (cached) return cached;
    const chainCfg = this.chainConfig(chainKey);
    const { wallet } = await loadEvmWallet({
      wallet: this.cfg.wallets.evm?.[chainKey],
      promptPassword: this.promptPassword,
    });
    const adapter = new EvmChainAdapter({
      chain: chainCfg,
      privateKey: wallet.privateKey,
      maxFeeGwei: this.cfg.defaults.evmMaxFeeGwei,
      gasMultiplier: this.cfg.defaults.evmGasMultiplier,
      priorityFeeGwei: this.cfg.defaults.evmMaxPriorityFeeGwei,
    });
    this.adapters.set(chainKey, adapter);
    return adapter;
  }

  /**
   * Policy gate that runs before anything is signed.
   *
   * `amount` is the *resolved* amount (native base units for a buy), so the
   * per-token cap is enforced even when the caller did not pass an explicit
   * amount and the default amount was used.
   */
  checkPolicy(req: TradeRequest, token: TokenRef, amount?: bigint): string | null {
    const p = this.cfg.policy;
    const addr = token.address.toLowerCase();
    if (p.denyMints.some((m) => m.toLowerCase() === addr)) return `mint ${token.address} is on the deny list`;
    if (p.allowMints.length && !p.allowMints.some((m) => m.toLowerCase() === addr)) {
      return `mint ${token.address} is not on the allow list`;
    }
    if (req.side === 'buy') {
      const decimals = this.nativeDecimals(token);
      const max = parseUnits(p.maxBuyPerTokenNative, decimals);
      const value = amount ?? (req.amountNative ? parseUnits(req.amountNative, decimals) : undefined);
      if (value !== undefined && value > max) {
        return `buy amount ${formatUnits(value, decimals)} exceeds the per-token cap ${p.maxBuyPerTokenNative}`;
      }
    }
    return null;
  }

  /** Native-token decimals for the token's chain (SOL = 9, EVM = per-chain). */
  nativeDecimals(token: TokenRef): number {
    if (token.kind === 'solana') return 9;
    try {
      return this.chainConfig(token.chain).nativeDecimals;
    } catch {
      return 18;
    }
  }

  async trade(req: TradeRequest, opts: ExecutionOptions = {}): Promise<ExecutionResult> {
    const { token, adapter } = await this.resolve(req.address, req.chain);

    const slippageBps = req.slippageBps ?? this.cfg.defaults.slippageBps;
    const nativeDecimals = this.nativeDecimals(token);

    // ---- resolve the amount -------------------------------------------------
    // A buy is denominated in the chain's native token, a sell in the token
    // itself. Conflating the two was the source of the "sell 0.02 SOL worth of
    // an 18-decimals token" class of bug.
    let amount: bigint;
    let tokenDecimals = req.tokenDecimals;
    if (req.side === 'sell') {
      if (tokenDecimals === undefined) {
        tokenDecimals = (await adapter.tokenDecimals?.(token.address)) ?? nativeDecimals;
      }
      if (req.amountRaw !== undefined) {
        amount = req.amountRaw;
      } else if (req.sellAll) {
        amount = await adapter.tokenBalance(token.address);
      } else if (req.amountNative !== undefined) {
        amount = parseUnits(req.amountNative, tokenDecimals);
      } else {
        return this.policyFailure(
          token,
          req.side,
          'a sell needs an explicit token amount (or --all to sell the whole position)',
        );
      }
    } else if (req.amountRaw !== undefined) {
      amount = req.amountRaw;
    } else if (req.amountNative !== undefined) {
      amount = parseUnits(req.amountNative, nativeDecimals);
    } else {
      amount = parseUnits(this.cfg.defaults.amountNative, nativeDecimals);
    }

    const policyError = this.checkPolicy(req, token, req.side === 'buy' ? amount : undefined);
    if (policyError) {
      return this.policyFailure(token, req.side, policyError);
    }

    // Entry filters (liquidity, holder concentration, developer wallet, pair
    // age) run before anything is signed. A check that cannot answer is a
    // refusal, not a pass.
    if (req.side === 'buy' && this.entryFilter) {
      const report = await this.entryFilter.evaluate(token.chain, token.address);
      const failure = gateFailure(report);
      if (failure) {
        this.logger.warn('entry filter refused the trade', {
          token: token.address,
          reason: failure,
        });
        return this.policyFailure(token, req.side, `entry filter: ${failure}`);
      }
    }

    // A sell that exceeds the position would be rejected by the router on
    // chain (or, worse, would be quoted for an amount the wallet does not
    // hold). Refuse it here.
    if (req.side === 'sell' && amount > 0n) {
      const balance = await adapter.tokenBalance(token.address);
      if (amount > balance) {
        return this.policyFailure(
          token,
          req.side,
          `sell amount ${formatUnits(amount, tokenDecimals ?? nativeDecimals)} exceeds the token balance ` +
            `${formatUnits(balance, tokenDecimals ?? nativeDecimals)}`,
        );
      }
    }

    const params = {
      side: req.side,
      token,
      amount,
      slippageBps,
      deadlineTs: Date.now() + this.cfg.defaults.intentDeadlineMs,
    };

    this.logger.info('executing trade', {
      chain: token.chain,
      token: token.address,
      side: req.side,
      amount: formatUnits(amount, req.side === 'buy' ? nativeDecimals : tokenDecimals ?? nativeDecimals),
      slippageBps,
      mode: this.cfg.mode,
    });

    return this.executor.execute(adapter, params, {
      ...opts,
      dryRun: req.dryRun ?? opts.dryRun ?? this.cfg.mode === 'dry-run',
      force: req.force ?? opts.force,
    });
  }

  /** Build the standard "blocked by policy" result. */
  private policyFailure(token: TokenRef, side: Side, error: string): ExecutionResult {
    return {
      intent: {
        id: 'policy',
        idempotencyKey: 'policy',
        side,
        token,
        amount: 0n,
        slippageBps: this.cfg.defaults.slippageBps,
        status: 'blocked',
        createdAt: Date.now(),
        attempts: [],
        error,
      },
      ok: false,
      skipped: 'policy',
      error,
    };
  }

  close(): void {
    for (const a of this.adapters.values()) a.close?.();
    this.adapters.clear();
  }
}
