/**
 * Solana adapter.
 *
 * Venue selection order for a pasted mint:
 *   1. live Pump bonding curve  -> pump program (buy_exact_quote_in_v3 / sell_v3)
 *   2. canonical PumpSwap pool  -> pump-amm program (buy_exact_quote_in_v2 / sell_v2)
 *   3. Jupiter route            -> any other Solana token
 *
 * Pricing comes from the official SDKs' own curve/AMM math, so the quoted
 * amount is the amount the on-chain program will book, not a guess.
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
import { applySlippageCeiling, applySlippageFloor } from '../../util/decimal.js';
import { JupiterRouter, describeJupiterRoute, type JupiterQuote } from './jupiter.js';

export interface SolanaAdapterOptions {
  connection: Connection;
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

export class SolanaChainAdapter implements ChainAdapter {
  readonly kind = 'solana' as const;
  readonly chainKey = 'solana';
  readonly nativeSymbol = 'SOL';
  readonly nativeDecimals = 9;

  private connection: Connection;
  private keypair: Keypair;
  private commitment: Commitment;
  private priorityFeeMicroLamports?: number;
  private computeUnitLimit: number;
  private jupiter?: JupiterRouter;
  private cacheTtlMs: number;

  private onlineSdk: OnlinePumpSdk;
  private onlineAmm: OnlinePumpAmmSdk;

  private globalCache?: Cached<Awaited<ReturnType<OnlinePumpSdk['fetchGlobal']>>>;
  private feeConfigCache?: Cached<Awaited<ReturnType<OnlinePumpSdk['fetchFeeConfig']>>>;
  private ammGlobalCache?: Cached<Awaited<ReturnType<OnlinePumpAmmSdk['fetchGlobalConfigAccount']>>>;
  private ammFeeConfigCache?: Cached<Awaited<ReturnType<OnlinePumpAmmSdk['fetchFeeConfigAccount']>>>;
  private mintMetaCache = new Map<string, Cached<{ tokenProgram: PublicKey; decimals: number }>>();

  constructor(opts: SolanaAdapterOptions) {
    this.connection = opts.connection;
    this.keypair = opts.keypair;
    this.commitment = opts.commitment ?? 'confirmed';
    this.priorityFeeMicroLamports = opts.priorityFeeMicroLamports;
    this.computeUnitLimit = opts.computeUnitLimit ?? 200_000;
    this.jupiter = opts.jupiter;
    this.cacheTtlMs = opts.cacheTtlMs ?? 15_000;
    this.onlineSdk = new OnlinePumpSdk(this.connection);
    this.onlineAmm = new OnlinePumpAmmSdk(this.connection);
  }

  walletAddress(): string {
    return this.keypair.publicKey.toBase58();
  }

  async nativeBalance(): Promise<bigint> {
    return BigInt(await this.connection.getBalance(this.keypair.publicKey, this.commitment));
  }

  async tokenBalance(tokenAddress: string): Promise<bigint> {
    const mint = new PublicKey(tokenAddress);
    const { tokenProgram } = await this.resolveMintMeta(mint);
    const accounts = await this.connection.getTokenAccountsByOwner(this.keypair.publicKey, { mint }, this.commitment);
    let total = 0n;
    for (const entry of accounts.value) {
      const parsed = await this.connection.getParsedAccountInfo(entry.pubkey, this.commitment);
      const info = (parsed.value?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } })?.parsed?.info;
      if (info?.tokenAmount?.amount) total += BigInt(info.tokenAmount.amount);
    }
    return total;
  }

  /* ---------------------------------------------------------------- */
  /* Mint metadata                                                     */
  /* ---------------------------------------------------------------- */

  private async resolveMintMeta(mint: PublicKey): Promise<{ tokenProgram: PublicKey; decimals: number }> {
    const key = mint.toBase58();
    const cached = this.mintMetaCache.get(key);
    if (cached && Date.now() - cached.at < this.cacheTtlMs) return cached.value;
    const info = await this.connection.getAccountInfo(mint, this.commitment);
    if (!info) throw new Error(`mint account not found: ${key}`);
    const owner = info.owner;
    const tokenProgram = owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    const unpacked = unpackMint(mint, info, tokenProgram);
    const value = { tokenProgram, decimals: unpacked.decimals };
    this.mintMetaCache.set(key, { value, at: Date.now() });
    return value;
  }

  private async getGlobal() {
    const now = Date.now();
    if (this.globalCache && now - this.globalCache.at < this.cacheTtlMs) return this.globalCache.value;
    const value = await this.onlineSdk.fetchGlobal();
    this.globalCache = { value, at: now };
    return value;
  }

  private async getFeeConfig() {
    const now = Date.now();
    if (this.feeConfigCache && now - this.feeConfigCache.at < this.cacheTtlMs) return this.feeConfigCache.value;
    const value = await this.onlineSdk.fetchFeeConfig();
    this.feeConfigCache = { value, at: now };
    return value;
  }

  private async getAmmGlobal() {
    const now = Date.now();
    if (this.ammGlobalCache && now - this.ammGlobalCache.at < this.cacheTtlMs) return this.ammGlobalCache.value;
    const value = await this.onlineAmm.fetchGlobalConfigAccount();
    this.ammGlobalCache = { value, at: now };
    return value;
  }

  private async getAmmFeeConfig() {
    const now = Date.now();
    if (this.ammFeeConfigCache && now - this.ammFeeConfigCache.at < this.cacheTtlMs) return this.ammFeeConfigCache.value;
    const value = await this.onlineAmm.fetchFeeConfigAccount();
    this.ammFeeConfigCache = { value, at: now };
    return value;
  }

  /* ---------------------------------------------------------------- */
  /* Quoting                                                           */
  /* ---------------------------------------------------------------- */

  async quote(params: SwapParams): Promise<Quote> {
    const mint = new PublicKey(params.token.address);
    const user = this.keypair.publicKey;

    const curveQuote = await this.quoteCurve(params, mint, user).catch(() => null);
    if (curveQuote) return curveQuote;

    const ammQuote = await this.quoteAmm(params, mint, user).catch(() => null);
    if (ammQuote) return ammQuote;

    return this.quoteJupiter(params, mint);
  }

  private async quoteCurve(params: SwapParams, mint: PublicKey, user: PublicKey): Promise<Quote | null> {
    const t0 = Date.now();
    const curvePda = bondingCurvePda(mint);
    const accountInfo = await this.connection.getAccountInfo(curvePda, this.commitment);
    if (!accountInfo) return null;
    const bondingCurve = PUMP_SDK.decodeBondingCurveNullable(accountInfo);
    if (!bondingCurve || bondingCurve.complete) return null;

    const { tokenProgram } = await this.resolveMintMeta(mint);
    const global = await this.getGlobal();
    const feeConfig = await this.getFeeConfig();

    let expectedOut: bigint;
    let feeAmount = 0n;
    let venue: Venue = 'pump-bonding-curve';
    let routeExtra: Record<string, unknown> = {};

    if (params.side === 'buy') {
      const state = await this.onlineSdk.fetchBuyState(mint, user, tokenProgram);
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
      // creator fee. `getFee` is the SDK's own ceil-rounded fee computation.
      const curveFee = curveGetFee({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: new BN(params.amount.toString()),
        isNewBondingCurve: false,
      });
      feeAmount = BigInt(curveFee.toString());
      routeExtra = {
        bondingCurve: state.bondingCurve,
        associatedUserAccountInfo: state.associatedUserAccountInfo,
        quoteMint: state.quoteMint,
        quoteTokenProgram: state.quoteTokenProgram,
        quoteTransferFee: state.quoteTransferFee,
        curveBaseTokenBalance: state.curveBaseTokenBalance,
      };
    } else {
      const state = await this.onlineSdk.fetchSellState(mint, user, tokenProgram);
      const out = getSellSolAmountFromTokenAmount({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: new BN(params.amount.toString()),
        quoteTransferFee: state.quoteTransferFee,
      });
      expectedOut = BigInt(out.toString());
      // The SDK subtracts the fee from the proceeds, so the exact gross is not
      // exposed; charging the same bps on the net amount is a close estimate.
      const curveFee = curveGetFee({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: new BN(expectedOut.toString()),
        isNewBondingCurve: false,
      });
      feeAmount = BigInt(curveFee.toString());
      routeExtra = {
        bondingCurve: state.bondingCurve,
        quoteMint: state.quoteMint,
        quoteTokenProgram: state.quoteTokenProgram,
        quoteTransferFee: state.quoteTransferFee,
      };
    }

    if (expectedOut === 0n) return null;

    return {
      venue,
      chain: 'solana',
      quoteAmount: params.amount,
      expectedOut,
      minOut:
        params.side === 'buy'
          ? applySlippageFloor(expectedOut, params.slippageBps)
          : expectedOut,
      feeAmount,
      feeBps: params.amount === 0n ? 0 : Number((feeAmount * 10000n) / params.amount),
      route: {
        kind: 'curve',
        mint: mint.toBase58(),
        tokenProgram: tokenProgram.toBase58(),
        ...routeExtra,
      },
      quoteLatencyMs: Date.now() - t0,
    };
  }

  private async quoteAmm(params: SwapParams, mint: PublicKey, user: PublicKey): Promise<Quote | null> {
    const t0 = Date.now();
    const poolPda = canonicalPumpPoolPda(mint, NATIVE_MINT);
    let pool: Pool;
    try {
      pool = await this.onlineAmm.fetchPool(poolPda);
    } catch {
      return null;
    }
    if (!pool) return null;

    const state = await this.onlineAmm.swapSolanaState(poolPda, user);
    const globalConfig = state.globalConfig;
    const feeConfig = state.feeConfig;
    const { tokenProgram, decimals } = await this.resolveMintMeta(mint);
    const rawMint = state.baseMintAccount;

    let expectedOut: bigint;
    let feeAmount = 0n;

    if (params.side === 'buy') {
      // `buyQuoteInput` treats `quote` as the *total* debit (fees included) and
      // deducts them itself, so the budget is passed through untouched.
      const result = ammBuyQuoteInput({
        quote: new BN(params.amount.toString()),
        slippage: params.slippageBps / 100,
        baseReserve: state.poolBaseAmount,
        quoteReserve: state.poolQuoteAmount,
        virtualQuoteReserves: pool.virtualQuoteReserves,
        globalConfig,
        baseMintAccount: rawMint,
        baseMint: mint,
        coinCreator: pool.coinCreator,
        creator: pool.creator,
        feeConfig,
        quoteMint: pool.quoteMint,
        isMayhemMode: pool.isMayhemMode,
        creatorFeeBps: pool.creatorFeeBps,
        quoteTransferFee: state.quoteTransferFee,
      });
      expectedOut = BigInt(result.base.toString());
      feeAmount = params.amount - BigInt(result.internalQuoteWithoutFees.toString());
    } else {
      const result = ammSellBaseInput({
        base: new BN(params.amount.toString()),
        slippage: params.slippageBps / 100,
        baseReserve: state.poolBaseAmount,
        quoteReserve: state.poolQuoteAmount,
        virtualQuoteReserves: pool.virtualQuoteReserves,
        feeBucketsTotal: pool.protocolFees.add(pool.creatorFees),
        globalConfig,
        baseMintAccount: rawMint,
        baseMint: mint,
        coinCreator: pool.coinCreator,
        creator: pool.creator,
        feeConfig,
        quoteMint: pool.quoteMint,
        isMayhemMode: pool.isMayhemMode,
        creatorFeeBps: pool.creatorFeeBps,
        quoteTransferFee: state.quoteTransferFee,
      });
      expectedOut = BigInt(result.uiQuote.toString());
      feeAmount = BigInt(result.internalQuoteAmountOut.toString()) - expectedOut;
    }

    if (expectedOut === 0n) return null;

    return {
      venue: 'pump-swap',
      chain: 'solana',
      quoteAmount: params.amount,
      expectedOut,
      minOut:
        params.side === 'buy'
          ? applySlippageFloor(expectedOut, params.slippageBps)
          : applySlippageFloor(expectedOut, params.slippageBps),
      feeAmount,
      feeBps: params.amount === 0n ? 0 : Number((feeAmount * 10000n) / params.amount),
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
    };
  }

  private async quoteJupiter(params: SwapParams, mint: PublicKey): Promise<Quote> {
    if (!this.jupiter) {
      throw new Error(
        `no pump curve, no pump-swap pool, and Jupiter routing is disabled for ${mint.toBase58()}`,
      );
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
    if (!q) throw new Error(`no Jupiter route for ${mint.toBase58()}`);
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
      const tx = step.tx;
      const bh = await this.connection.getLatestBlockhash(this.commitment);
      tx.recentBlockhash = bh.blockhash;
      tx.feePayer = this.keypair.publicKey;
      tx.sign(this.keypair);
      const raw = tx.serialize();
      const sig = await this.connection.sendRawTransaction(raw, {
        skipPreflight: false,
        preflightCommitment: this.commitment,
        maxRetries: 3,
      });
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
      const status = await this.connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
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
