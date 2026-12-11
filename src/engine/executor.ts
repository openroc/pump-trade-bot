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
 *
 * Money-safety rules that this module enforces (do not relax them):
 *   - The token balance is read *before* anything is signed. If that read
 *     fails the trade is aborted: without a known balance there is no way to
 *     tell a landed transaction from a lost one, and a retry could buy twice.
 *   - A retry is only allowed when the post-attempt balance is *known* and
 *     unchanged. An unknown balance aborts the intent.
 *   - When the fill state is unknown after a broadcast, the intent is parked
 *     as `unknown` and a "possible fill" marker is written, so the duplicate
 *     guard blocks a second trade of the same token until the operator had a
 *     chance to look at the chain.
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
  Side,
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
  /** Validity window of a single attempt in ms; refreshed before every attempt. */
  deadlineWindowMs?: number;
  /** After how long an untouched intent is considered abandoned. */
  staleIntentMs?: number;
}

/** Outcome of a balance-delta probe. */
type FillProbe =
  | { state: 'filled'; amount: bigint }
  | { state: 'not-filled' }
  | { state: 'unknown'; reason: string };

export class Executor {
  private ledger: Ledger;
  private logger: Logger;
  private opts: ExecutorOptions & {
    maxOpenIntents: number;
    deadlineWindowMs: number;
    staleIntentMs: number;
  };

  constructor(opts: ExecutorOptions) {
    this.ledger = opts.ledger;
    this.logger = opts.logger;
    this.opts = {
      ...opts,
      maxOpenIntents: opts.maxOpenIntents ?? 1,
      deadlineWindowMs: opts.deadlineWindowMs ?? 120_000,
      staleIntentMs: opts.staleIntentMs ?? 10 * 60_000,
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
    const dryRun = opts.dryRun ?? this.opts.dryRun ?? false;
    const key = Executor.idempotencyKey(params, duplicateWindowMs);

    // A dry run must never consume the idempotency key of a real trade:
    // otherwise the first live trade right after a simulation is rejected as
    // a duplicate. Dry-run intents live in their own key namespace.
    const idempotencyKey = dryRun ? `dry-run:${key}` : key;

    const intent: TradeIntent = {
      id: randomUUID(),
      idempotencyKey,
      side: params.side,
      token: params.token,
      amount: params.amount,
      slippageBps: params.slippageBps,
      status: 'created',
      createdAt: Date.now(),
      attempts: [],
    };

    // 0. Reclaim intents abandoned by a crashed process. Without this a
    //    leftover `created` row blocks the token forever.
    this.reapStale(adapter, params, duplicateWindowMs);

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

    // 2. Duplicate guard: a recent trade of this token in the same direction
    //    blocks a new one. It applies to sells too — repeating a sell would
    //    sell the same position twice.
    if (!opts.force && this.hasRecentTrade(params, duplicateWindowMs)) {
      this.ledger.updateIntent(intent.id, {
        status: 'skipped-duplicate',
        error: `recent ${params.side} within duplicate window`,
      });
      this.emit(opts, { type: 'status', status: 'skipped-duplicate', detail: `recent ${params.side} in ledger` });
      return {
        intent: { ...intent, status: 'skipped-duplicate' },
        ok: false,
        skipped: 'duplicate',
        error: `a ${params.side} of this token already landed within ${duplicateWindowMs}ms`,
      };
    }

    // 3. Open-intent guard: don't stack the same trade on top of itself.
    //    The intent just written above is already counted by the ledger, so
    //    the limit is "how many open intents may exist in total, this one
    //    included".
    if (this.ledger.countOpenIntents(params.token.chain, params.token.address, this.opts.staleIntentMs) > this.opts.maxOpenIntents) {
      this.ledger.updateIntent(intent.id, { status: 'blocked', error: 'too many open intents' });
      this.emit(opts, { type: 'status', status: 'blocked', detail: 'too many open intents' });
      return {
        intent: { ...intent, status: 'blocked' },
        ok: false,
        skipped: 'policy',
        error: 'too many open intents for this token',
      };
    }

    // 4. Read the balance *before* signing anything. A failed read means the
    //    fill state can never be established, so the trade must not run:
    //    this is the difference between "maybe bought twice" and "never
    //    bought at all".
    const balanceBefore = await this.readBalance(adapter, params.token);
    if (balanceBefore.state === 'unknown') {
      this.ledger.updateIntent(intent.id, {
        status: 'failed',
        error: `token balance unavailable (${balanceBefore.reason}); trade aborted before signing`,
      });
      this.logger.error('token balance unavailable, aborting trade', {
        token: params.token.address,
        reason: balanceBefore.reason,
      });
      this.emit(opts, { type: 'status', status: 'failed', detail: 'balance unavailable' });
      return {
        intent: { ...intent, status: 'failed', error: balanceBefore.reason },
        ok: false,
        error: `token balance unavailable (${balanceBefore.reason}); nothing was signed or broadcast`,
      };
    }

    let lastError = 'unknown error';
    let lastQuote: Quote | undefined;

    for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
      // Every attempt gets a fresh validity window: reusing an expired
      // deadline would build transactions that are already too old to be
      // accepted on chain.
      const attemptParams: SwapParams = {
        ...params,
        deadlineTs: Date.now() + this.opts.deadlineWindowMs,
        dryRun,
      };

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
        // ---- optional preparatory step (e.g. ERC-20 approval) ----
        await adapter.prepare?.(attemptParams);

        // ---- quote ----
        const qStart = Date.now();
        const quote = await adapter.quote(attemptParams);
        attempt.quoteLatencyMs = Date.now() - qStart;
        lastQuote = quote;
        this.ledger.updateIntent(intent.id, { status: 'quoted' });
        this.emit(opts, { type: 'quote', quote });

        // ---- build ----
        const bStart = Date.now();
        const plan: TxPlan[] = await adapter.buildPlan(attemptParams, quote);
        attempt.buildLatencyMs = Date.now() - bStart;

        if (dryRun) {
          attempt.status = 'success';
          attempt.startedAt = Date.now();
          this.ledger.recordAttempt(intent.id, attempt);
          this.ledger.updateIntent(intent.id, { status: 'dry-run', outAmount: quote.expectedOut });
          this.emit(opts, { type: 'attempt-result', attempt });
          return {
            intent: { ...intent, status: 'dry-run', outAmount: quote.expectedOut },
            quote,
            spentAmount: params.amount,
            receivedAmount: quote.expectedOut,
            ok: true,
            skipped: 'dry-run',
          };
        }

        // ---- sign + submit ----
        const sStart = Date.now();
        receipt = await adapter.send(plan, attemptParams.deadlineTs);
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
          const probe = await this.probeFill(adapter, params.token, balanceBefore.amount);
          if (probe.state === 'filled') {
            attempt.status = 'success';
            attempt.error = outcome.error;
            this.recordFill(intent, params, receipt, this.received(params.side, probe.amount, quote.expectedOut), quote.expectedOut);
            this.ledger.recordAttempt(intent.id, attempt);
            this.ledger.updateIntent(intent.id, {
              status: 'confirmed',
              txSignature: receipt.signature,
              outAmount: this.received(params.side, probe.amount, quote.expectedOut),
            });
            this.emit(opts, { type: 'attempt-result', attempt });
            return {
              intent: {
                ...intent,
                status: 'confirmed',
                txSignature: receipt.signature,
                outAmount: this.received(params.side, probe.amount, quote.expectedOut),
              },
              quote,
              spentAmount: params.amount,
              receivedAmount: this.received(params.side, probe.amount, quote.expectedOut),
              ok: true,
              error: outcome.error,
            };
          }
          if (probe.state === 'unknown') {
            // We do not know whether the trade landed. Retrying could double
            // it, so the intent is parked for a manual review instead.
            return this.parkUnknown(intent, params, receipt, probe.reason, attempt, lastQuote, opts);
          }
          throw new Error(outcome.error ?? 'confirmation failed');
        }

        attempt.status = 'success';
        this.ledger.recordAttempt(intent.id, attempt);
        const probe = await this.probeFill(adapter, params.token, balanceBefore.amount);
        const received = this.received(params.side, probe.state === 'filled' ? probe.amount : undefined, quote.expectedOut);
        this.recordFill(intent, params, receipt, received, quote.expectedOut);
        this.ledger.updateIntent(intent.id, {
          status: 'confirmed',
          txSignature: receipt.signature,
          outAmount: received,
        });
        this.emit(opts, { type: 'attempt-result', attempt });
        return {
          intent: {
            ...intent,
            status: 'confirmed',
            txSignature: receipt.signature,
            outAmount: received,
          },
          quote,
          spentAmount: params.amount,
          receivedAmount: received,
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
        const probe = await this.probeFill(adapter, params.token, balanceBefore.amount);
        if (probe.state === 'filled') {
          const signature = this.recordFill(
            intent,
            params,
            receipt,
            this.received(params.side, probe.amount, lastQuote?.expectedOut ?? probe.amount),
            lastQuote?.expectedOut ?? probe.amount,
          );
          this.ledger.updateIntent(intent.id, {
            status: 'confirmed',
            txSignature: signature,
            outAmount: this.received(params.side, probe.amount, lastQuote?.expectedOut ?? probe.amount),
          });
          return {
            intent: {
              ...intent,
              status: 'confirmed',
              txSignature: signature,
              outAmount: this.received(params.side, probe.amount, lastQuote?.expectedOut ?? probe.amount),
            },
            quote: lastQuote,
            spentAmount: params.amount,
            receivedAmount: this.received(params.side, probe.amount, lastQuote?.expectedOut ?? probe.amount),
            ok: true,
            error: lastError,
          };
        }
        if (probe.state === 'unknown') {
          // Fail closed: an unknown fill state must never be retried.
          return this.parkUnknown(intent, params, receipt, probe.reason, attempt, lastQuote, opts);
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
   * Park an intent whose fill state could not be established.
   *
   * The intent is marked `unknown` (it is not counted as open any more, so it
   * does not lock the token forever) and a "possible fill" marker is written
   * so the duplicate guard blocks another trade of the same token for the
   * duplicate window.
   */
  private parkUnknown(
    intent: TradeIntent,
    params: SwapParams,
    receipt: SendReceipt | undefined,
    reason: string,
    attempt: Attempt,
    quote: Quote | undefined,
    opts: ExecutionOptions,
  ): ExecutionResult {
    const signature = receipt?.signature ?? `unknown:${intent.id}`;
    this.ledger.recordFill({
      intentId: intent.id,
      chain: params.token.chain,
      token: params.token.address,
      side: params.side,
      amount: params.amount.toString(),
      outAmount: '0',
      txSignature: signature,
      createdAt: Date.now(),
    });
    this.ledger.updateIntent(intent.id, {
      status: 'unknown',
      txSignature: signature,
      error: `fill state unknown (${reason}); the trade may or may not have landed — review it on chain`,
    });
    attempt.status = 'failed';
    attempt.error = reason;
    this.ledger.recordAttempt(intent.id, attempt);
    this.logger.error('fill state unknown, not retrying', { token: params.token.address, reason });
    this.emit(opts, { type: 'status', status: 'unknown', detail: reason });
    return {
      intent: {
        ...intent,
        status: 'unknown',
        txSignature: signature,
        error: reason,
      },
      quote,
      spentAmount: undefined,
      receivedAmount: undefined,
      ok: false,
      error: `fill state unknown (${reason}); the trade may or may not have landed — review it on chain`,
    };
  }

  /** Reclaim intents left behind by a crashed process. */
  private reapStale(adapter: ChainAdapter, params: SwapParams, duplicateWindowMs: number): void {
    const reaped = this.ledger.reapStaleIntents(
      params.token.chain,
      params.token.address,
      this.opts.staleIntentMs,
    );
    for (const r of reaped) {
      this.logger.warn('reclaimed stale intent', { id: r.id, side: r.side, wasSubmitted: r.wasSubmitted });
      if (r.wasSubmitted) {
        // The transaction may have landed: leave a marker so the duplicate
        // guard blocks another trade of this token for a while.
        this.ledger.recordFill({
          intentId: r.id,
          chain: params.token.chain,
          token: params.token.address,
          side: r.side,
          amount: '0',
          outAmount: '0',
          txSignature: `unknown:${r.id}`,
          createdAt: Date.now(),
        });
      }
    }
    void adapter;
    void duplicateWindowMs;
  }

  /** True when a trade of the same side for this token landed recently. */
  private hasRecentTrade(params: SwapParams, duplicateWindowMs: number): boolean {
    return this.ledger.hasRecentFill(
      params.token.chain,
      params.token.address,
      duplicateWindowMs,
      params.side,
    );
  }

  /**
   * The amount actually received, denominated in the quote token.
   *
   * For a buy the balance delta is the token amount received; for a sell the
   * delta is the token amount that left the wallet, while the proceeds are
   * the quote amount.
   */
  private received(side: Side, measured: bigint | undefined, expected: bigint): bigint {
    if (side === 'sell') return expected;
    return measured ?? expected;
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

  /** Read the token balance, distinguishing "unavailable" from "zero". */
  private async readBalance(
    adapter: ChainAdapter,
    token: TokenRef,
  ): Promise<{ state: 'ok'; amount: bigint } | { state: 'unknown'; reason: string }> {
    try {
      return { state: 'ok', amount: await adapter.tokenBalance(token.address) };
    } catch (err) {
      return { state: 'unknown', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Detect a fill by balance delta (works even when the confirmation RPC
   * fails). Returns `unknown` when the balance cannot be read — the caller
   * must then treat the trade as "may have landed".
   */
  private async probeFill(
    adapter: ChainAdapter,
    token: TokenRef,
    before: bigint,
  ): Promise<FillProbe> {
    let after: bigint;
    try {
      after = await adapter.tokenBalance(token.address);
    } catch (err) {
      return { state: 'unknown', reason: err instanceof Error ? err.message : String(err) };
    }
    const delta = after - before;
    if (delta > 0n) return { state: 'filled', amount: delta };
    if (delta < 0n) return { state: 'filled', amount: -delta }; // a sell: the delta is the amount sold out
    return { state: 'not-filled' };
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
