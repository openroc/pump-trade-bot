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
import { Connection } from '@solana/web3.js';
import type { ChainAdapter } from '../chains/adapter.js';
import { EvmChainAdapter } from '../chains/evm/evmChain.js';
import { EVM_CHAINS } from '../chains/evm/chains.js';
import { loadEvmWallet } from '../chains/evm/wallet.js';
import { SolanaChainAdapter } from '../chains/solana/solanaChain.js';
import { loadSolanaWallet } from '../chains/solana/wallet.js';
import { JupiterRouter } from '../chains/solana/jupiter.js';
import { Executor } from './executor.js';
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
}

export interface TradeRequest {
  address: string;
  side: Side;
  /** Amount in native units (decimal string) for buys; token units for sells. */
  amountNative?: string;
  /** Amount in raw token units (for sells, or when the caller knows them). */
  amountRaw?: bigint;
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
      dryRun: deps.config.mode === 'dry-run',
    });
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
    const connection = new Connection(this.cfg.solana.rpcUrls[0], this.cfg.solana.commitment);
    const jupiterApiKey = this.cfg.defaults.jupiterApiKeyEnv
      ? process.env[this.cfg.defaults.jupiterApiKeyEnv]
      : undefined;
    const adapter = new SolanaChainAdapter({
      connection,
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

  /** Policy gate that runs before anything is signed. */
  checkPolicy(req: TradeRequest, token: TokenRef): string | null {
    const p = this.cfg.policy;
    const addr = token.address.toLowerCase();
    if (p.denyMints.some((m) => m.toLowerCase() === addr)) return `mint ${token.address} is on the deny list`;
    if (p.allowMints.length && !p.allowMints.some((m) => m.toLowerCase() === addr)) {
      return `mint ${token.address} is not on the allow list`;
    }
    if (req.side === 'buy' && req.amountNative) {
      const decimals = this.nativeDecimals(token);
      const max = parseUnits(p.maxBuyPerTokenNative, decimals);
      const amount = parseUnits(req.amountNative, decimals);
      if (amount > max) {
        return `buy amount ${req.amountNative} exceeds the per-token cap ${p.maxBuyPerTokenNative}`;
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

    const policyError = this.checkPolicy(req, token);
    if (policyError) {
      return {
        intent: {
          id: 'policy',
          idempotencyKey: 'policy',
          side: req.side,
          token,
          amount: 0n,
          slippageBps: req.slippageBps ?? this.cfg.defaults.slippageBps,
          status: 'blocked',
          createdAt: Date.now(),
          attempts: [],
          error: policyError,
        },
        ok: false,
        skipped: 'policy',
        error: policyError,
      };
    }

    const slippageBps = req.slippageBps ?? this.cfg.defaults.slippageBps;
    const decimals = this.nativeDecimals(token);
    let amount: bigint;
    if (req.amountRaw !== undefined) {
      amount = req.amountRaw;
    } else if (req.amountNative !== undefined) {
      amount = parseUnits(req.amountNative, decimals);
    } else {
      amount = parseUnits(this.cfg.defaults.amountNative, decimals);
    }

    const params = {
      side: req.side,
      token,
      amount,
      slippageBps,
      deadlineTs: Date.now() + 120_000,
    };

    this.logger.info('executing trade', {
      chain: token.chain,
      token: token.address,
      side: req.side,
      amount: formatUnits(amount, decimals),
      slippageBps,
      mode: this.cfg.mode,
    });

    return this.executor.execute(adapter, params, {
      ...opts,
      dryRun: req.dryRun ?? opts.dryRun ?? this.cfg.mode === 'dry-run',
      force: req.force ?? opts.force,
    });
  }

  close(): void {
    for (const a of this.adapters.values()) a.close?.();
    this.adapters.clear();
  }
}
