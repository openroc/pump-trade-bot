/**
 * Trade execution engine.
 *
 * Responsibilities:
 *   - deterministic idempotency keys (a retried or double-clicked trade can
 *     never create a second intent),
 *   - a duplicate guard that survives restarts (ledger-backed),
 *   - a retry loop that re-checks the chain before retrying so a "failed"
 *     attempt that actually landed is never re-broadcast,
 *   - balance-delta accounting so a fill is recorded even when the
 *     confirmation RPC call itself fails.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ChainAdapter, SendReceipt, TxPlan } from '../chains/adapter.js';
import type { Ledger } from '../db.js';
import type {
  Attempt,
  ExecutionEvent,
  ExecutionOptions,
  ExecutionResult,
  Quote,
  SwapParams,
  TokenRef,
  TradeIntent,
} from '../types.js';
import type { Logger } from '../logger.js';

export interface ExecutorOptions {
  ledger: Ledger;
  logger: Logger;
  /** Duplicate-guard window in ms. */
  duplicateWindowMs: number;
  /** Maximum attempts per intent. */
  maxAttempts: number;
  /** Delay between attempts in ms. */
  retryDelayMs: number;
  /** How long to wait for confirmation. */
  confirmTimeoutMs: number;
  /** How many open intents per token may exist at the same time (this one included). */
  maxOpenIntents?: number;
  /** Emit the intent to the ledger before touching the network. */
  dryRun?: boolean;
}

export class Executor {
  private ledger: Ledger;
  private logger: Logger;
  private opts: ExecutorOptions & { maxOpenIntents: number };

  constructor(opts: ExecutorOptions) {
    this.ledger = opts.ledger;
    this.logger = opts.logger;
    this.opts = {
      ...opts,
      maxOpenIntents: opts.maxOpenIntents ?? 1,
    };
  }

  /** Stable key for "the same logical trade" inside the duplicate window. */
  static idempotencyKey(params: SwapParams, windowMs: number, now = Date.now()): string {
    const bucket = Math.floor(now / Math.max(1, windowMs));
    const material = [
      params.token.kind,
      params.token.chain,
      params.token.address,
      params.side,
      params.amount.toString(),
      String(params.slippageBps),
      String(bucket),
    ].join('|');
    return createHash('sha256').update(material).digest('hex').slice(0, 32);
  }

  private emit(opts: ExecutionOptions, event: ExecutionEvent): void {
    opts.onEvent?.(event);
  }

  async execute(
    adapter: ChainAdapter,
    params: SwapParams,
    opts: ExecutionOptions = {},
  ): Promise<ExecutionResult> {
    const duplicateWindowMs = opts.duplicateWindowMs ?? this.opts.duplicateWindowMs;
    const maxAttempts = opts.maxAttempts ?? this.opts.maxAttempts;
    const key = Executor.idempotencyKey(params, duplicateWindowMs);

    const intent: TradeIntent = {
      id: randomUUID(),
      idempotencyKey: key,
      side: params.side,
      token: params.token,
      amount: params.amount,
      slippageBps: params.slippageBps,
      status: 'created',
      createdAt: Date.now(),
      attempts: [],
    };

    // 1. Idempotency: an identical intent inside the window is already known.
    const { intent: stored, created } = this.ledger.upsertIntent(intent);
    if (!created) {
      this.logger.info('intent already exists, not re-submitting', {
        key,
        status: stored.status,
        txSignature: stored.txSignature,
      });
      this.emit(opts, { type: 'status', status: 'skipped-duplicate', detail: 'idempotency key already used' });
      // This invocation did not execute anything, so it is not "ok" even when
      // the stored intent already confirmed — the prior intent keeps its own
      // status and signature for the caller to inspect.
      return {
        intent: stored,
        ok: false,
        skipped: 'duplicate',
        error: `duplicate intent (existing status: ${stored.status})`,
      };
    }

    // 2. Duplicate guard: a recent buy of this token blocks a new one.
    if (
      params.side === 'buy' &&
      !opts.force &&
      this.ledger.hasRecentBuy(params.token.chain, params.token.address, duplicateWindowMs)
    ) {
      this.ledger.updateIntent(intent.id, { status: 'skipped-duplicate', error: 'recent buy within duplicate window' });
      this.emit(opts, { type: 'status', status: 'skipped-duplicate', detail: 'recent buy in ledger' });
      return {
        intent: { ...intent, status: 'skipped-duplicate' },
        ok: false,
        skipped: 'duplicate',
        error: `a buy of this token already landed within ${duplicateWindowMs}ms`,
      };
    }

    // 3. Open-intent guard: don't stack the same trade on top of itself.
    //    The intent just written above is already counted by the ledger, so
    //    the limit is "how many open intents may exist in total, this one
    //    included".
    if (this.ledger.countOpenIntents(params.token.chain, params.token.address) > this.opts.maxOpenIntents) {
      this.ledger.updateIntent(intent.id, { status: 'blocked', error: 'too many open intents' });
      this.emit(opts, { type: 'status', status: 'blocked', detail: 'too many open intents' });
      return {
        intent: { ...intent, status: 'blocked' },
        ok: false,
        skipped: 'policy',
        error: 'too many open intents for this token',
      };
    }

    const balanceBefore = await this.safeTokenBalance(adapter, params.token);

    let lastError = 'unknown error';
    let lastQuote: Quote | undefined;

    for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
      this.emit(opts, { type: 'attempt-start', attemptNo });
      const attempt: Attempt = {
        attemptNo,
        startedAt: Date.now(),
        quoteLatencyMs: 0,
        buildLatencyMs: 0,
        signLatencyMs: 0,
        submitLatencyMs: 0,
        confirmLatencyMs: 0,
        status: 'failed',
      };

      let receipt: SendReceipt | undefined;
      try {
        // ---- quote ----
        const qStart = Date.now();
        const quote = await adapter.quote(params);
        attempt.quoteLatencyMs = Date.now() - qStart;
        lastQuote = quote;
        this.ledger.updateIntent(intent.id, { status: 'quoted' });
        this.emit(opts, { type: 'quote', quote });

        // ---- build ----
        const bStart = Date.now();
        const plan: TxPlan[] = await adapter.buildPlan(params, quote);
        attempt.buildLatencyMs = Date.now() - bStart;

        if (opts.dryRun || this.opts.dryRun) {
          attempt.status = 'success';
          attempt.startedAt = Date.now();
          this.ledger.recordAttempt(intent.id, attempt);
          this.ledger.updateIntent(intent.id, { status: 'confirmed', outAmount: quote.expectedOut });
          this.emit(opts, { type: 'attempt-result', attempt });
          return {
            intent: { ...intent, status: 'confirmed', outAmount: quote.expectedOut },
            quote,
            spentAmount: params.amount,
            receivedAmount: quote.expectedOut,
            ok: true,
            skipped: 'dry-run',
          };
        }

        // ---- sign + submit ----
        const sStart = Date.now();
        receipt = await adapter.send(plan, params.deadlineTs);
        attempt.signLatencyMs = Date.now() - sStart;
        attempt.txSignature = receipt.signature;
        this.ledger.updateIntent(intent.id, { status: 'submitted', txSignature: receipt.signature });
        this.emit(opts, { type: 'status', status: 'submitted', detail: receipt.signature });

        // ---- confirm ----
        const cStart = Date.now();
        const outcome = await adapter.waitForConfirmation(receipt, this.opts.confirmTimeoutMs);
        attempt.confirmLatencyMs = Date.now() - cStart;

        if (!outcome.confirmed) {
          // The transaction may still have landed: check the balance delta
          // before deciding to retry, so we never buy twice.
          const filled = await this.detectFill(adapter, params.token, balanceBefore);
          if (filled) {
            attempt.status = 'success';
            attempt.error = outcome.error;
            this.recordFill(intent, params, receipt, filled, quote.expectedOut);
            this.ledger.recordAttempt(intent.id, attempt);
            this.emit(opts, { type: 'attempt-result', attempt });
            return {
              intent: { ...intent, status: 'confirmed', txSignature: receipt.signature, outAmount: filled },
              quote,
              spentAmount: params.amount,
              receivedAmount: filled,
              ok: true,
              error: outcome.error,
            };
          }
          throw new Error(outcome.error ?? 'confirmation failed');
        }

        attempt.status = 'success';
        this.ledger.recordAttempt(intent.id, attempt);
        const received = await this.detectFill(adapter, params.token, balanceBefore);
        this.recordFill(intent, params, receipt, received ?? quote.expectedOut, quote.expectedOut);
        this.ledger.updateIntent(intent.id, {
          status: 'confirmed',
          txSignature: receipt.signature,
          outAmount: received ?? quote.expectedOut,
        });
        this.emit(opts, { type: 'attempt-result', attempt });
        return {
          intent: {
            ...intent,
            status: 'confirmed',
            txSignature: receipt.signature,
            outAmount: received ?? quote.expectedOut,
          },
          quote,
          spentAmount: params.amount,
          receivedAmount: received ?? quote.expectedOut,
          ok: true,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        attempt.error = lastError;
        attempt.status = 'failed';
        this.ledger.recordAttempt(intent.id, attempt);
        this.emit(opts, { type: 'attempt-result', attempt });
        this.logger.warn('attempt failed', { attemptNo, error: lastError });

        // Before retrying: did the previous attempt actually land?
        const filled = await this.detectFill(adapter, params.token, balanceBefore);
        if (filled) {
          const signature = this.recordFill(intent, params, receipt, filled, lastQuote?.expectedOut ?? filled);
          this.ledger.updateIntent(intent.id, {
            status: 'confirmed',
            txSignature: signature,
            outAmount: filled,
          });
          return {
            intent: {
              ...intent,
              status: 'confirmed',
              txSignature: signature,
              outAmount: filled,
            },
            quote: lastQuote,
            spentAmount: params.amount,
            receivedAmount: filled,
            ok: true,
            error: lastError,
          };
        }

        const shouldRetry = opts.shouldRetry
          ? await opts.shouldRetry(err, attempt)
          : attemptNo < maxAttempts;
        if (!shouldRetry) break;
        await sleep(this.opts.retryDelayMs * attemptNo);
      }
    }

    this.ledger.updateIntent(intent.id, { status: 'failed', error: lastError });
    this.emit(opts, { type: 'status', status: 'failed', detail: lastError });
    return {
      intent: { ...intent, status: 'failed', error: lastError },
      quote: lastQuote,
      ok: false,
      error: lastError,
    };
  }

  /**
   * Record a fill.
   *
   * `receipt` is missing when the broadcast itself failed *after* the
   * transaction had already landed (the "landed but unconfirmed" case). The
   * fill is still real, so it must reach the ledger and block a re-buy; the
   * signature is then a deterministic placeholder derived from the intent.
   */
  private recordFill(
    intent: TradeIntent,
    params: SwapParams,
    receipt: SendReceipt | undefined,
    outAmount: bigint,
    expected: bigint,
  ): string {
    const signature = receipt?.signature ?? `unknown:${intent.id}`;
    this.ledger.recordFill({
      intentId: intent.id,
      chain: params.token.chain,
      token: params.token.address,
      side: params.side,
      amount: params.amount.toString(),
      outAmount: (outAmount || expected).toString(),
      txSignature: signature,
      createdAt: Date.now(),
    });
    return signature;
  }

  private async safeTokenBalance(adapter: ChainAdapter, token: TokenRef): Promise<bigint | null> {
    try {
      return await adapter.tokenBalance(token.address);
    } catch {
      return null;
    }
  }

  /** Detect a fill by balance delta (works even when the confirmation RPC fails). */
  private async detectFill(
    adapter: ChainAdapter,
    token: TokenRef,
    before: bigint | null,
  ): Promise<bigint | null> {
    if (before === null) return null;
    try {
      const after = await adapter.tokenBalance(token.address);
      const delta = after - before;
      if (delta > 0n) return delta;
      if (delta < 0n) return -delta; // a sell: the delta is the amount sold out
      return null;
    } catch {
      return null;
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
