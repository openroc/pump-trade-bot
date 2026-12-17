/**
 * Jupiter routing fallback (Solana).
 *
 * Used for tokens that are neither on a live Pump bonding curve nor on a
 * canonical PumpSwap pool. Every network failure degrades to `null` so the
 * caller can report "no route" instead of crashing.
 */
import { Transaction, TransactionInstruction, PublicKey, Keypair } from '@solana/web3.js';

const QUOTE_BASE = 'https://quote-api.jup.ag/v6';

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  routePlan: Array<{ swapInfo: { label?: string; ammKey?: string } }>;
  contextSlot?: number;
}

export interface JupiterRouterOptions {
  /** API key for higher rate limits (optional). */
  apiKey?: string;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
  baseUrl?: string;
  /** Injectable `fetch`, so the failure handling can be tested offline. */
  fetchImpl?: typeof fetch;
}

export class JupiterRouter {
  private apiKey?: string;
  private timeoutMs: number;
  private baseUrl: string;
  private fetchImpl: typeof fetch;

  /**
   * Why the last quote attempt failed.
   *
   * The quote itself still degrades to `null` (a missing route is an ordinary
   * answer), but the *reason* has to survive: without it the caller cannot
   * tell "this token has no jupiter route" from "the jupiter API was
   * unreachable", and the error it reports to the operator says nothing.
   */
  lastError?: string;

  constructor(opts: JupiterRouterOptions = {}) {
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 4000;
    this.baseUrl = opts.baseUrl ?? QUOTE_BASE;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json' };
    if (this.apiKey) h['x-api-key'] = this.apiKey;
    return h;
  }

  async quote(params: {
    inputMint: string;
    outputMint: string;
    amount: bigint;
    slippageBps: number;
  }): Promise<JupiterQuote | null> {
    const url = new URL(`${this.baseUrl}/quote`);
    url.searchParams.set('inputMint', params.inputMint);
    url.searchParams.set('outputMint', params.outputMint);
    url.searchParams.set('amount', params.amount.toString());
    url.searchParams.set('slippageBps', String(Math.round(params.slippageBps)));
    url.searchParams.set('onlyDirectRoutes', 'false');
    url.searchParams.set('maxAccounts', '32');

    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, this.timeoutMs);
    this.lastError = undefined;
    try {
      const res = await this.fetchImpl(url, { headers: this.headers(), signal: ctrl.signal });
      if (!res.ok) {
        this.lastError = `quote request failed (HTTP ${res.status})`;
        return null;
      }
      const json = (await res.json()) as JupiterQuote & { error?: string };
      if (json?.error) {
        this.lastError = `the api refused the quote: ${json.error}`;
        return null;
      }
      if (!json || !json.outAmount) {
        this.lastError = 'the quote carries no output amount';
        return null;
      }
      return json;
    } catch (err) {
      const reason = describeError(err);
      this.lastError = timedOut
        ? `the request timed out after ${this.timeoutMs} ms (${reason})`
        : `the request failed (${reason})`;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Build the swap transaction Jupiter wants us to sign. */
  async buildSwap(params: {
    quote: JupiterQuote;
    userPublicKey: PublicKey;
    wrapAndUnwrapSol?: boolean;
    useSharedAccounts?: boolean;
  }): Promise<Transaction | null> {
    const body = {
      quoteResponse: params.quote,
      userPublicKey: params.userPublicKey.toBase58(),
      wrapAndUnwrapSol: params.wrapAndUnwrapSol ?? true,
      useSharedAccounts: params.useSharedAccounts ?? true,
      dynamicComputeUnitLimit: true,
      skipUserAccountsRpcCalls: false,
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/swap`, {
        method: 'POST',
        headers: { ...this.headers(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { swapTransaction?: string };
      if (!json.swapTransaction) return null;
      return Transaction.from(Buffer.from(json.swapTransaction, 'base64'));
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function isJupiterInstruction(ix: TransactionInstruction): boolean {
  return !!ix.programId && ix.programId.toBase58().length > 0;
}

/**
 * The reason of a failed request, including the cause.
 *
 * `fetch` reports almost every transport problem as "fetch failed"; the real
 * reason (a closed socket, a TLS handshake that never finished) is in the
 * cause, and that is the part worth reading.
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  if (cause instanceof Error && cause.message && cause.message !== err.message) {
    return `${err.message}: ${cause.message}`;
  }
  if (cause instanceof AggregateError && cause.errors.length) {
    const parts = cause.errors
      .map((e) => (e instanceof Error ? e.message : String(e)))
      .filter(Boolean);
    if (parts.length) return `${err.message}: ${parts.join('; ')}`;
  }
  return err.message;
}

export function describeJupiterRoute(q: JupiterQuote): string {
  const venues = (q.routePlan ?? [])
    .map((r) => r?.swapInfo?.label ?? r?.swapInfo?.ammKey ?? 'unknown')
    .filter(Boolean);
  return venues.length ? venues.join(' -> ') : 'jupiter';
}

/** Helper kept for symmetry with the rest of the codebase. */
export function jupiterSignerFromKeypair(kp: Keypair): Keypair {
  return kp;
}
