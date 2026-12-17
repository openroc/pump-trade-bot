/**
 * Solana adapter.
 *
 * Venue selection for a pasted mint: every venue that can price the trade is
 * quoted and the one with the best expected output wins:
 *   1. live Pump bonding curve  -> pump program (buy_exact_quote_in_v3 / sell_v3)
 *   2. canonical PumpSwap pool  -> pump-amm program (buy_exact_quote_in_v2 / sell_v2)
 *   3. Jupiter route            -> any other Solana token
 *
 * Pricing comes from the official SDKs' own curve/AMM math, so the quoted
 * amount is the amount the on-chain program will book, not a guess.
 *
 * RPC endpoints form a failover pool: a failing endpoint is parked for a
 * cooldown and the next one takes over, instead of the whole trade dying on
 * a single flaky RPC.
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  type AccountInfo,
  type Commitment,
} from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackMint } from '@solana/spl-token';
import BN from 'bn.js';
import {
  OnlinePumpSdk,
  PUMP_SDK,
  bondingCurvePda,
  getFee as curveGetFee,
  getBuyV3TokenAmountFromQuoteAmount,
  getSellSolAmountFromTokenAmount,
} from '@pump-fun/pump-sdk';
import {
  OnlinePumpAmmSdk,
  PUMP_AMM_SDK,
  buyQuoteInput as ammBuyQuoteInput,
  sellBaseInput as ammSellBaseInput,
  canonicalPumpPoolPda,
  type Pool,
  type SwapSolanaState,
} from '@pump-fun/pump-swap-sdk';
import type { ChainAdapter, ConfirmOutcome, SendReceipt, TxPlan } from '../adapter.js';
import type { Quote, SwapParams, Venue } from '../../types.js';
import { applySlippageFloor, bpsOf } from '../../util/decimal.js';
import { JupiterRouter, describeJupiterRoute, type JupiterQuote } from './jupiter.js';

export interface SolanaAdapterOptions {
  /**
   * RPC endpoints used as a failover pool. When one endpoint fails, the next
   * one is tried for the same request.
   */
  rpcUrls?: string[];
  /** A single, already-built connection (used when no `rpcUrls` are given). */
  connection?: Connection;
  keypair: Keypair;
  commitment?: Commitment;
  /** Compute unit price in micro-lamports per CU (priority fee). */
  priorityFeeMicroLamports?: number;
  /** Compute unit limit for the trade transaction. */
  computeUnitLimit?: number;
  jupiter?: JupiterRouter;
  /** TTL for cached global/fee config accounts. */
  cacheTtlMs?: number;
}

type Cached<T> = { value: T; at: number };

/** One RPC endpoint plus the SDKs bound to it. */
interface RpcEndpoint {
  url: string;
  connection: Connection;
  sdk: OnlinePumpSdk;
  amm: OnlinePumpAmmSdk;
  /** Consecutive failures (drives the cooldown). */
  failures: number;
  /** Timestamp until which the endpoint is considered unhealthy. */
  cooldownUntil: number;
}

const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';

export class SolanaChainAdapter implements ChainAdapter {
  readonly kind = 'solana' as const;
  readonly chainKey = 'solana';
  readonly nativeSymbol = 'SOL';
  readonly nativeDecimals = 9;

  private endpoints: RpcEndpoint[] = [];
  private activeIndex = 0;

  private keypair: Keypair;
  private commitment: Commitment;
  private priorityFeeMicroLamports?: number;
  private computeUnitLimit: number;
  private jupiter?: JupiterRouter;
  private cacheTtlMs: number;

  private globalCache?: Cached<Awaited<ReturnType<OnlinePumpSdk['fetchGlobal']>>>;
  private feeConfigCache?: Cached<Awaited<ReturnType<OnlinePumpSdk['fetchFeeConfig']>>>;
  private ammGlobalCache?: Cached<Awaited<ReturnType<OnlinePumpAmmSdk['fetchGlobalConfigAccount']>>>;
  private ammFeeConfigCache?: Cached<Awaited<ReturnType<OnlinePumpAmmSdk['fetchFeeConfigAccount']>>>;
  private mintMetaCache = new Map<string, Cached<{ tokenProgram: PublicKey; decimals: number }>>();

  constructor(opts: SolanaAdapterOptions) {
    this.keypair = opts.keypair;
    this.commitment = opts.commitment ?? 'confirmed';
    this.priorityFeeMicroLamports = opts.priorityFeeMicroLamports;
    this.computeUnitLimit = opts.computeUnitLimit ?? 200_000;
    this.jupiter = opts.jupiter;
    this.cacheTtlMs = opts.cacheTtlMs ?? 15_000;

    const urls = (opts.rpcUrls ?? []).map((u) => u.trim()).filter((u) => u.length > 0);
    if (opts.connection) {
      this.endpoints.push(this.makeEndpoint('injected', opts.connection));
    }
    for (const url of urls) {
      if (this.endpoints.some((e) => e.url === url)) continue;
      this.endpoints.push(this.makeEndpoint(url, new Connection(url, this.commitment)));
    }
    if (this.endpoints.length === 0) {
      const url = DEFAULT_RPC_URL;
      this.endpoints.push(this.makeEndpoint(url, new Connection(url, this.commitment)));
    }
  }

  private makeEndpoint(url: string, connection: Connection): RpcEndpoint {
    return {
      url,
      connection,
      sdk: new OnlinePumpSdk(connection),
      amm: new OnlinePumpAmmSdk(connection),
      failures: 0,
      cooldownUntil: 0,
    };
  }

  /** The endpoint currently in use. */
  private get endpoint(): RpcEndpoint {
    return this.endpoints[this.activeIndex] ?? this.endpoints[0];
  }

  /**
   * Run `op` against the endpoint pool.
   *
   * A failing endpoint is parked for a cooldown (growing with its failure
   * count) and the next endpoint is tried. When every endpoint fails, the
   * collected errors are thrown together — a single flaky RPC must not look
   * like "this token has no route".
   */
  private async withRpc<T>(op: (ep: RpcEndpoint) => Promise<T>): Promise<T> {
    const errors: string[] = [];
    const total = this.endpoints.length;
    const now = Date.now();

    for (let i = 0; i < total; i++) {
      const idx = (this.activeIndex + i) % total;
      const ep = this.endpoints[idx];
      // Skip endpoints in cooldown, unless every endpoint is unhealthy.
      const anyHealthy = this.endpoints.some((e) => e.cooldownUntil <= now);
      if (ep.cooldownUntil > now && anyHealthy) continue;
      try {
        const result = await op(ep);
        ep.failures = 0;
        ep.cooldownUntil = 0;
        this.activeIndex = idx;
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ep.failures += 1;
        ep.cooldownUntil = Date.now() + Math.min(60_000, 5_000 * ep.failures);
        errors.push(`${ep.url}: ${msg}`);
      }
    }

    throw new Error(`all Solana RPC endpoints failed: ${errors.join('; ')}`);
  }

  walletAddress(): string {
    return this.keypair.publicKey.toBase58();
  }

  async nativeBalance(): Promise<bigint> {
    return this.withRpc((ep) => ep.connection.getBalance(this.keypair.publicKey, this.commitment)).then(
      (lamports) => BigInt(lamports),
    );
  }

  async tokenBalance(tokenAddress: string): Promise<bigint> {
    const mint = new PublicKey(tokenAddress);
    const { tokenProgram } = await this.resolveMintMeta(mint);
    return this.withRpc(async (ep) => {
      const accounts = await ep.connection.getTokenAccountsByOwner(
        this.keypair.publicKey,
        { mint },
        this.commitment,
      );
      let total = 0n;
      for (const entry of accounts.value) {
        const parsed = await ep.connection.getParsedAccountInfo(entry.pubkey, this.commitment);
        const info = (parsed.value?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } })?.parsed
          ?.info;
        if (info?.tokenAmount?.amount) total += BigInt(info.tokenAmount.amount);
      }
      return total;
    });
  }

  /** Decimals of a mint, used to interpret sell amounts. */
  async tokenDecimals(tokenAddress: string): Promise<number> {
    const { decimals } = await this.resolveMintMeta(new PublicKey(tokenAddress));
    return decimals;
  }

  /* ---------------------------------------------------------------- */
  /* Mint metadata                                                     */
  /* ---------------------------------------------------------------- */

  private async resolveMintMeta(mint: PublicKey): Promise<{ tokenProgram: PublicKey; decimals: number }> {
    const key = mint.toBase58();
    const cached = this.mintMetaCache.get(key);
    if (cached && Date.now() - cached.at < this.cacheTtlMs) return cached.value;
    const info = await this.withRpc((ep) => ep.connection.getAccountInfo(mint, this.commitment));
    if (!info) throw new Error(`mint account not found: ${key}`);
    const owner = info.owner;
    const tokenProgram = owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    const unpacked = unpackMint(mint, info, tokenProgram);
    const value = { tokenProgram, decimals: unpacked.decimals };
    this.mintMetaCache.set(key, { value, at: Date.now() });
    return value;
  }

  private async getGlobal(ep: RpcEndpoint) {
    const now = Date.now();
    if (this.globalCache && now - this.globalCache.at < this.cacheTtlMs) return this.globalCache.value;
    const value = await ep.sdk.fetchGlobal();
    this.globalCache = { value, at: now };
    return value;
  }

  private async getFeeConfig(ep: RpcEndpoint) {
    const now = Date.now();
    if (this.feeConfigCache && now - this.feeConfigCache.at < this.cacheTtlMs) return this.feeConfigCache.value;
    const value = await ep.sdk.fetchFeeConfig();
    this.feeConfigCache = { value, at: now };
    return value;
  }

  private async getAmmGlobal(ep: RpcEndpoint) {
    const now = Date.now();
    if (this.ammGlobalCache && now - this.ammGlobalCache.at < this.cacheTtlMs) return this.ammGlobalCache.value;
    const value = await ep.amm.fetchGlobalConfigAccount();
    this.ammGlobalCache = { value, at: now };
    return value;
  }

  private async getAmmFeeConfig(ep: RpcEndpoint) {
    const now = Date.now();
    if (this.ammFeeConfigCache && now - this.ammFeeConfigCache.at < this.cacheTtlMs) return this.ammFeeConfigCache.value;
    const value = await ep.amm.fetchFeeConfigAccount();
    this.ammFeeConfigCache = { value, at: now };
    return value;
  }

  /* ---------------------------------------------------------------- */
  /* Quoting                                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Quote the trade on every venue that can price it and keep the best one.
   *
   * The venues are asked in parallel so a slow (or failing) one does not
   * delay the others. A venue that cannot price the trade contributes
   * nothing; the reasons are collected and reported when nobody can.
   */
  async quote(params: SwapParams): Promise<Quote> {
    const mint = new PublicKey(params.token.address);
    const user = this.keypair.publicKey;
    const errors: string[] = [];

    const [curve, amm, jupiter] = await Promise.all([
      this.quoteVenue('pump bonding curve', errors, () => this.quoteCurve(params, mint, user)),
      this.quoteVenue('pump-swap pool', errors, () => this.quoteAmm(params, mint, user)),
      this.quoteVenue('jupiter', errors, () => this.quoteJupiter(params, mint)),
    ]);

    const candidates = [curve, amm, jupiter].filter((q): q is Quote => q !== null);
    if (candidates.length === 0) {
      const detail = errors.length ? ` (${errors.join('; ')})` : '';
      throw new Error(`no route found for ${mint.toBase58()} (${params.side})${detail}`);
    }

    // Best expected output wins. `expectedOut` is denominated in the same
    // token for every venue: the bought token for a buy, the quote token for
    // a sell.
    let best = candidates[0]!;
    for (const q of candidates) {
      if (q.expectedOut > best.expectedOut) best = q;
    }
    return best;
  }

  /** Quote one venue; failures are collected instead of being swallowed. */
  private async quoteVenue(
    name: string,
    errors: string[],
    fn: () => Promise<Quote | null>,
  ): Promise<Quote | null> {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${name}: ${msg}`);
      return null;
    }
  }

  private async quoteCurve(params: SwapParams, mint: PublicKey, user: PublicKey): Promise<Quote | null> {
    const t0 = Date.now();
    return this.withRpc(async (ep) => {
      const curvePda = bondingCurvePda(mint);
      const accountInfo = await ep.connection.getAccountInfo(curvePda, this.commitment);
      if (!accountInfo) return null;
      const bondingCurve = PUMP_SDK.decodeBondingCurveNullable(accountInfo);
      if (!bondingCurve || bondingCurve.complete) return null;

      const { tokenProgram } = await this.resolveMintMeta(mint);
      const global = await this.getGlobal(ep);
      const feeConfig = await this.getFeeConfig(ep);

      let expectedOut: bigint;
      let feeAmount = 0n;
      let feeDenominator: bigint;
      let routeExtra: Record<string, unknown> = {};

      if (params.side === 'buy') {
        const state = await ep.sdk.fetchBuyState(mint, user, tokenProgram);
        const amount = new BN(params.amount.toString());
        const out = getBuyV3TokenAmountFromQuoteAmount({
          global,
          feeConfig,
          mintSupply: state.bondingCurve.tokenTotalSupply,
          bondingCurve: state.bondingCurve,
          amount,
          curveBaseTokenBalance: state.curveBaseTokenBalance,
          quoteTransferFee: state.quoteTransferFee,
        });
        expectedOut = BigInt(out.toString());
        // The bonding curve charges a protocol fee plus (for a live creator) a
        // creator fee. `getFee` is the SDK's own ceil-rounded fee computation,
        // charged on the gross quote amount that leaves the wallet.
        const curveFee = curveGetFee({
          global,
          feeConfig,
          mintSupply: state.bondingCurve.tokenTotalSupply,
          bondingCurve: state.bondingCurve,
          amount: new BN(params.amount.toString()),
          isNewBondingCurve: false,
        });
        feeAmount = BigInt(curveFee.toString());
        feeDenominator = params.amount;
        routeExtra = {
          bondingCurve: state.bondingCurve,
          associatedUserAccountInfo: state.associatedUserAccountInfo,
          quoteMint: state.quoteMint,
          quoteTokenProgram: state.quoteTokenProgram,
          quoteTransferFee: state.quoteTransferFee,
          curveBaseTokenBalance: state.curveBaseTokenBalance,
        };
      } else {
        const state = await ep.sdk.fetchSellState(mint, user, tokenProgram);
        const out = getSellSolAmountFromTokenAmount({
          global,
          feeConfig,
          mintSupply: state.bondingCurve.tokenTotalSupply,
          bondingCurve: state.bondingCurve,
          amount: new BN(params.amount.toString()),
          quoteTransferFee: state.quoteTransferFee,
        });
        expectedOut = BigInt(out.toString());
        // The SDK charges the fee on the *gross* proceeds and hands out the
        // net. The gross is therefore not exposed, so it is solved for: the
        // fee is a small fraction of the gross, and the fixed point is
        // reached within a couple of iterations.
        const gross = this.solveCurveSellGross({
          global,
          feeConfig,
          mintSupply: state.bondingCurve.tokenTotalSupply,
          bondingCurve: state.bondingCurve,
          net: expectedOut,
        });
        feeAmount = gross - expectedOut;
        feeDenominator = gross;
        routeExtra = {
          bondingCurve: state.bondingCurve,
          quoteMint: state.quoteMint,
          quoteTokenProgram: state.quoteTokenProgram,
          quoteTransferFee: state.quoteTransferFee,
        };
      }

      if (expectedOut === 0n) return null;

      return {
        venue: 'pump-bonding-curve' as Venue,
        chain: 'solana' as const,
        quoteAmount: params.amount,
        expectedOut,
        minOut:
          params.side === 'buy'
            ? applySlippageFloor(expectedOut, params.slippageBps)
            : applySlippageFloor(expectedOut, params.slippageBps),
        feeAmount,
        feeBps: bpsOf(feeAmount, feeDenominator),
        route: {
          kind: 'curve',
          mint: mint.toBase58(),
          tokenProgram: tokenProgram.toBase58(),
          ...routeExtra,
        },
        quoteLatencyMs: Date.now() - t0,
      } satisfies Quote;
    });
  }

  /**
   * Solve `gross = net + fee(gross)` for the gross proceeds of a curve sell.
   */
  private solveCurveSellGross(args: {
    global: Awaited<ReturnType<OnlinePumpSdk['fetchGlobal']>>;
    feeConfig: Awaited<ReturnType<OnlinePumpSdk['fetchFeeConfig']>>;
    mintSupply: BN;
    bondingCurve: Parameters<typeof curveGetFee>[0]['bondingCurve'];
    net: bigint;
  }): bigint {
    let gross = args.net;
    for (let i = 0; i < 8; i++) {
      const fee = BigInt(
        curveGetFee({
          global: args.global,
          feeConfig: args.feeConfig,
          mintSupply: args.mintSupply,
          bondingCurve: args.bondingCurve,
          amount: new BN(gross.toString()),
          isNewBondingCurve: false,
        }).toString(),
      );
      const next = args.net + fee;
      if (next === gross) break;
      gross = next;
    }
    return gross;
  }

  private async quoteAmm(params: SwapParams, mint: PublicKey, user: PublicKey): Promise<Quote | null> {
    const t0 = Date.now();
    return this.withRpc(async (ep) => {
      const poolPda = canonicalPumpPoolPda(mint, NATIVE_MINT);
      let pool: Pool;
      try {
        pool = await ep.amm.fetchPool(poolPda);
      } catch {
        return null;
      }
      if (!pool) return null;

      const state = await ep.amm.swapSolanaState(poolPda, user);
      const { tokenProgram, decimals } = await this.resolveMintMeta(mint);
      const rawMint = state.baseMintAccount;

      let expectedOut: bigint;
      let feeAmount = 0n;
      let feeDenominator: bigint;

      if (params.side === 'buy') {
        // `buyQuoteInput` treats `quote` as the *total* debit (fees included) and
        // deducts them itself, so the budget is passed through untouched.
        const result = ammBuyQuoteInput({
          quote: new BN(params.amount.toString()),
          slippage: params.slippageBps / 100,
          baseReserve: state.poolBaseAmount,
          quoteReserve: state.poolQuoteAmount,
          virtualQuoteReserves: pool.virtualQuoteReserves,
          globalConfig: state.globalConfig,
          baseMintAccount: rawMint,
          baseMint: mint,
          coinCreator: pool.coinCreator,
          creator: pool.creator,
          feeConfig: state.feeConfig,
          quoteMint: pool.quoteMint,
          isMayhemMode: pool.isMayhemMode,
          creatorFeeBps: pool.creatorFeeBps,
          quoteTransferFee: state.quoteTransferFee,
        });
        expectedOut = BigInt(result.base.toString());
        // The fee is a slice of the quote budget, so the denominator is the
        // quote amount that left the wallet.
        feeAmount = params.amount - BigInt(result.internalQuoteWithoutFees.toString());
        feeDenominator = params.amount;
      } else {
        const result = ammSellBaseInput({
          base: new BN(params.amount.toString()),
          slippage: params.slippageBps / 100,
          baseReserve: state.poolBaseAmount,
          quoteReserve: state.poolQuoteAmount,
          virtualQuoteReserves: pool.virtualQuoteReserves,
          feeBucketsTotal: pool.protocolFees.add(pool.creatorFees),
          globalConfig: state.globalConfig,
          baseMintAccount: rawMint,
          baseMint: mint,
          coinCreator: pool.coinCreator,
          creator: pool.creator,
          feeConfig: state.feeConfig,
          quoteMint: pool.quoteMint,
          isMayhemMode: pool.isMayhemMode,
          creatorFeeBps: pool.creatorFeeBps,
          quoteTransferFee: state.quoteTransferFee,
        });
        expectedOut = BigInt(result.uiQuote.toString());
        // `internalQuoteAmountOut` is the gross quote amount the pool pays
        // out, `uiQuote` what the user keeps. The difference is the fee —
        // denominated in the quote token, so the fee rate is computed against
        // the gross quote amount and not against the token amount sold.
        const gross = BigInt(result.internalQuoteAmountOut.toString());
        feeAmount = gross - expectedOut;
        feeDenominator = gross;
      }

      if (expectedOut === 0n) return null;

      return {
        venue: 'pump-swap' as Venue,
        chain: 'solana' as const,
        quoteAmount: params.amount,
        expectedOut,
        minOut: applySlippageFloor(expectedOut, params.slippageBps),
        feeAmount,
        feeBps: bpsOf(feeAmount, feeDenominator),
        route: {
          kind: 'amm',
          mint: mint.toBase58(),
          pool: poolPda.toBase58(),
          poolState: pool,
          swapState: state,
          tokenProgram: tokenProgram.toBase58(),
          decimals,
        },
        quoteLatencyMs: Date.now() - t0,
      } satisfies Quote;
    });
  }

  private async quoteJupiter(params: SwapParams, mint: PublicKey): Promise<Quote | null> {
    if (!this.jupiter) {
      throw new Error('Jupiter routing is disabled');
    }
    const t0 = Date.now();
    const inputMint = params.side === 'buy' ? NATIVE_MINT : mint;
    const outputMint = params.side === 'buy' ? mint : NATIVE_MINT;
    const q = await this.jupiter.quote({
      inputMint: inputMint.toBase58(),
      outputMint: outputMint.toBase58(),
      amount: params.amount,
      slippageBps: params.slippageBps,
    });
    if (!q) {
      // A missing route is an answer, but the operator still deserves to know
      // *why* the venue could not price the trade.
      throw new Error(this.jupiter.lastError ?? 'no route');
    }
    const expectedOut = BigInt(q.outAmount);
    return {
      venue: 'jupiter',
      chain: 'solana',
      quoteAmount: params.amount,
      expectedOut,
      minOut:
        params.side === 'buy'
          ? applySlippageFloor(expectedOut, params.slippageBps)
          : BigInt(q.otherAmountThreshold || expectedOut.toString()),
      feeAmount: 0n,
      feeBps: 0,
      priceImpactBps: Math.round(Number(q.priceImpactPct || '0') * 100),
      route: { kind: 'jupiter', jupiterQuote: q, description: describeJupiterRoute(q) },
      quoteLatencyMs: Date.now() - t0,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Plan building                                                     */
  /* ---------------------------------------------------------------- */

  async buildPlan(params: SwapParams, quote: Quote): Promise<TxPlan[]> {
    const route = quote.route as Record<string, unknown>;
    const kind = route.kind as string;
    const slippagePercent = params.slippageBps / 100;

    if (kind === 'curve') {
      const mint = new PublicKey(params.token.address);
      const user = this.keypair.publicKey;
      const bondingCurve = route.bondingCurve as Parameters<typeof PUMP_SDK.buyExactQuoteInV3Instructions>[0]['bondingCurve'];
      const tokenProgram = new PublicKey(route.tokenProgram as string);
      const quoteTokenProgram = new PublicKey(route.quoteTokenProgram as string);
      let instructions: TransactionInstruction[];

      if (params.side === 'buy') {
        instructions = await PUMP_SDK.buyExactQuoteInV3Instructions({
          bondingCurve,
          associatedUserAccountInfo: (route.associatedUserAccountInfo as AccountInfo<Buffer> | null) ?? null,
          mint,
          user,
          amount: new BN(quote.expectedOut.toString()),
          quoteAmount: new BN(params.amount.toString()),
          slippage: slippagePercent,
          tokenProgram,
          quoteTokenProgram,
        });
      } else {
        instructions = await PUMP_SDK.sellV3Instructions({
          bondingCurve,
          mint,
          user,
          amount: new BN(params.amount.toString()),
          quoteAmount: new BN(quote.expectedOut.toString()),
          slippage: slippagePercent,
          tokenProgram,
          quoteTokenProgram,
        });
      }
      return [
        {
          chain: 'solana',
          kind: 'solana-tx',
          label: `${params.side} on pump bonding curve`,
          tx: this.wrapTx(instructions),
        },
      ];
    }

    if (kind === 'amm') {
      const state = route.swapState as SwapSolanaState;
      let instructions: TransactionInstruction[];
      if (params.side === 'buy') {
        instructions = await PUMP_AMM_SDK.buyQuoteInput(
          state,
          new BN(params.amount.toString()),
          slippagePercent,
        );
      } else {
        instructions = await PUMP_AMM_SDK.sellBaseInput(
          state,
          new BN(params.amount.toString()),
          slippagePercent,
        );
      }
      return [
        {
          chain: 'solana',
          kind: 'solana-tx',
          label: `${params.side} on pumpswap`,
          tx: this.wrapTx(instructions),
        },
      ];
    }

    if (kind === 'jupiter') {
      const jup = route.jupiterQuote as JupiterQuote;
      if (!this.jupiter) throw new Error('Jupiter routing is not configured');
      const tx = await this.jupiter.buildSwap({ quote: jup, userPublicKey: this.keypair.publicKey });
      if (!tx) throw new Error('Jupiter failed to build a swap transaction');
      return [{ chain: 'solana', kind: 'solana-tx', label: `${params.side} via Jupiter`, tx }];
    }

    throw new Error(`unknown route kind: ${kind}`);
  }

  /** Prepend the compute-budget instructions that carry the priority fee. */
  private wrapTx(instructions: TransactionInstruction[]): Transaction {
    const tx = new Transaction();
    if (this.priorityFeeMicroLamports && this.priorityFeeMicroLamports > 0) {
      tx.add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: this.computeUnitLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: this.priorityFeeMicroLamports,
        }),
      );
    }
    tx.add(...instructions);
    tx.feePayer = this.keypair.publicKey;
    // The blockhash is attached in `send()` so the transaction is as fresh as
    // possible at broadcast time.
    return tx;
  }

  /* ---------------------------------------------------------------- */
  /* Sending                                                           */
  /* ---------------------------------------------------------------- */

  async send(plan: TxPlan[], deadlineTs?: number): Promise<SendReceipt> {
    const signatures: string[] = [];
    let blockhash = '';
    let lastValidBlockHeight = 0;

    for (const step of plan) {
      if (step.kind !== 'solana-tx') throw new Error('unexpected non-Solana plan step');
      // The deadline is checked *before* the transaction is signed and
      // broadcast: a transaction that is already known to be expired must
      // not reach the chain, where it would waste fees on a doomed trade.
      if (deadlineTs && Date.now() > deadlineTs) {
        throw new Error('intent deadline passed before broadcasting');
      }
      const tx = step.tx;
      const bh = await this.withRpc((ep) => ep.connection.getLatestBlockhash(this.commitment));
      tx.recentBlockhash = bh.blockhash;
      tx.feePayer = this.keypair.publicKey;
      tx.sign(this.keypair);
      const raw = tx.serialize();
      const sig = await this.withRpc((ep) =>
        ep.connection.sendRawTransaction(raw, {
          skipPreflight: false,
          preflightCommitment: this.commitment,
          maxRetries: 3,
        }),
      );
      signatures.push(sig);
      blockhash = bh.blockhash;
      lastValidBlockHeight = bh.lastValidBlockHeight;
      if (deadlineTs && Date.now() > deadlineTs) {
        throw new Error('intent deadline passed while broadcasting');
      }
    }

    return {
      signature: signatures[signatures.length - 1] ?? '',
      signatures,
      feePaid: 0n,
      blockhash,
      lastValidBlockHeight,
    };
  }

  async waitForConfirmation(receipt: SendReceipt, timeoutMs: number): Promise<ConfirmOutcome> {
    const signature = receipt.signatures[receipt.signatures.length - 1];
    if (!signature) return { confirmed: false, signature: '', error: 'no signature' };
    const timeout = Date.now() + timeoutMs;
    while (Date.now() < timeout) {
      const status = await this.withRpc((ep) =>
        ep.connection.getSignatureStatuses([signature], {
          searchTransactionHistory: true,
        }),
      );
      const st = status.value[0];
      if (st) {
        if (st.err) return { confirmed: false, signature, error: `transaction failed: ${JSON.stringify(st.err)}` };
        if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') {
          return { confirmed: true, signature };
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return { confirmed: false, signature, error: 'timeout waiting for confirmation' };
  }
}
