/**
 * Market data client.
 *
 * The bot needs three things that the chain itself does not answer:
 *   - which tokens are *new* (a discovery source),
 *   - how much liquidity a token has (entry filter),
 *   - what a token is worth right now (exit decisions).
 *
 * The default implementation reads the public DexScreener API. It is a
 * third-party index, not the chain: every number it returns is therefore
 * treated as *advisory*. A check whose data is missing is reported as
 * `unknown`, never as "passed" — a filter that silently passes when the
 * source is down is worse than no filter at all.
 *
 * The client is deliberately injectable so the logic around it (scan
 * filtering, take-profit / stop-loss) can be tested without network access.
 */

/** Minimal `fetch` shape, so tests can inject a stub. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export interface TokenMetrics {
  chain: string;
  address: string;
  /** Address of the pool/pair the metrics come from. */
  pairAddress?: string;
  dexId?: string;
  /** Price of one token in USD. */
  priceUsd?: number;
  /** Liquidity of the pool in USD. */
  liquidityUsd?: number;
  marketCapUsd?: number;
  fdvUsd?: number;
  volume24hUsd?: number;
  /** Creation time of the pool, in ms. */
  pairCreatedAt?: number;
  /** Age of the pool in minutes. */
  ageMinutes?: number;
  /** Where the numbers came from (kept in the report for auditability). */
  source: string;
}

export interface TokenCandidate {
  chain: string;
  address: string;
  /** Why the token is in the candidate list (e.g. "latest profile"). */
  reason: string;
}

export interface MarketDataClient {
  /** Tokens that recently appeared, newest first. */
  listRecentTokens(chain: string, limit: number): Promise<TokenCandidate[]>;
  /** Best metrics for a token, or null when the token is unknown. */
  getTokenMetrics(chain: string, address: string): Promise<TokenMetrics | null>;
  /** Price of one native coin in USD (used to convert prices into native units). */
  nativePriceUsd(chain: string): Promise<number | null>;
}

/** Reference tokens used to price the native coin in USD. */
export interface NativeReference {
  /** The wrapped native token (WSOL / WBNB / …). */
  base: string;
  /** A stablecoin to quote it against (USDC / USDT). */
  quote: string;
}

export const DEFAULT_NATIVE_REFERENCES: Record<string, NativeReference> = {
  solana: {
    base: 'So11111111111111111111111111111111111111112',
    quote: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  },
  bsc: {
    base: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    quote: '0x55d398326f99059fF775485246999027B3197955',
  },
  ethereum: {
    base: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    quote: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  },
  base: {
    base: '0x4200000000000000000000000000000000000006',
    quote: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  },
  arbitrum: {
    base: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    quote: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  },
  polygon: {
    base: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
    quote: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
  },
  avalanche: {
    base: '0xB31f66AA3C1e785363F0875A1B4E9bdf5c6F86C3',
    quote: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
  },
};

interface DexPair {
  chainId?: string;
  dexId?: string;
  url?: string;
  pairAddress?: string;
  baseToken?: { address?: string; symbol?: string; name?: string };
  quoteToken?: { address?: string; symbol?: string; name?: string };
  priceNative?: string;
  priceUsd?: string;
  liquidity?: { usd?: number };
  volume?: { h24?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
}

interface TokenProfile {
  chainId?: string;
  tokenAddress?: string;
}

export interface DexScreenerOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  references?: Record<string, NativeReference>;
  timeoutMs?: number;
}

/**
 * DexScreener-backed market data client.
 *
 * Every method throws on a transport error; callers decide whether a missing
 * number is fatal (entry filters fail closed) or merely informational.
 */
export class DexScreenerClient implements MarketDataClient {
  private baseUrl: string;
  private fetchImpl: FetchLike;
  private references: Record<string, NativeReference>;
  private timeoutMs: number;
  private nativePriceCache = new Map<string, { value: number | null; at: number }>();

  constructor(opts: DexScreenerOptions = {}) {
    this.baseUrl = opts.baseUrl ?? 'https://api.dexscreener.com';
    const injected = opts.fetchImpl;
    const globalFetch = (globalThis as { fetch?: FetchLike }).fetch;
    const impl = injected ?? globalFetch;
    if (!impl) throw new Error('no fetch implementation available (Node 18+ required)');
    this.fetchImpl = impl;
    this.references = opts.references ?? DEFAULT_NATIVE_REFERENCES;
    this.timeoutMs = opts.timeoutMs ?? 8_000;
  }

  async listRecentTokens(chain: string, limit: number): Promise<TokenCandidate[]> {
    const profiles = (await this.getJson(
      `${this.baseUrl}/token-profiles/latest/v1`,
    )) as TokenProfile[] | null;
    if (!Array.isArray(profiles)) return [];
    const out: TokenCandidate[] = [];
    const seen = new Set<string>();
    for (const p of profiles) {
      if (!p?.tokenAddress || !p.chainId) continue;
      if (p.chainId !== chain) continue;
      const key = p.tokenAddress.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ chain, address: p.tokenAddress, reason: 'latest token profile' });
      if (out.length >= limit) break;
    }
    return out;
  }

  async getTokenMetrics(chain: string, address: string): Promise<TokenMetrics | null> {
    const pairs = asPairs(await this.getJson(
      `${this.baseUrl}/latest/dex/tokens/${encodeURIComponent(address)}`,
    ));
    if (!pairs || pairs.length === 0) return null;
    const usable = pairs.filter((p) => !p.chainId || p.chainId === chain);
    if (usable.length === 0) return null;
    // The token may be listed on several pools: the deepest one is the one
    // that can actually absorb a trade.
    const best = usable.reduce((a, b) =>
      (b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a,
    );
    return toMetrics(chain, address, best);
  }

  async nativePriceUsd(chain: string): Promise<number | null> {
    const cached = this.nativePriceCache.get(chain);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    const ref = this.references[chain];
    let value: number | null = null;
    if (ref) {
      const pairs = asPairs(await this.getJson(
        `${this.baseUrl}/tokens/v1/${chain}/${ref.base},${ref.quote}`,
      ));
      const pair = pairs
        ? pairs.find((p) => (p.baseToken?.address ?? '').toLowerCase() === ref.base.toLowerCase())
        : undefined;
      const price = pair ? Number(pair.priceUsd) : NaN;
      if (Number.isFinite(price) && price > 0) value = price;
    }
    this.nativePriceCache.set(chain, { value, at: Date.now() });
    return value;
  }

  /** Price of one token expressed in the chain's native coin. */
  async priceInNative(chain: string, address: string): Promise<number | null> {
    const metrics = await this.getTokenMetrics(chain, address);
    if (!metrics?.priceUsd) return null;
    const native = await this.nativePriceUsd(chain);
    if (!native || native <= 0) return null;
    return metrics.priceUsd / native;
  }

  private async getJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      // 404 means "this token/chain has no data", which is an ordinary
      // answer, not a transport failure.
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`market data request failed (${res.status}): ${url}`);
      return await res.json();
    } catch (err) {
      // A transport failure is not an answer: the caller must see *why* the
      // data is missing, otherwise "unknown" reasons are unreadable.
      if (timedOut) {
        throw new Error(`market data request timed out after ${this.timeoutMs} ms: ${url}`);
      }
      if (err instanceof Error && err.message.startsWith('market data request failed')) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`market data request failed (${reason}): ${url}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

function toMetrics(chain: string, address: string, pair: DexPair): TokenMetrics {
  const createdAt = pair.pairCreatedAt ? Number(pair.pairCreatedAt) : undefined;
  return {
    chain,
    address,
    pairAddress: pair.pairAddress,
    dexId: pair.dexId,
    priceUsd: numOrUndefined(pair.priceUsd),
    liquidityUsd: numOrUndefined(pair.liquidity?.usd),
    marketCapUsd: numOrUndefined(pair.marketCap),
    fdvUsd: numOrUndefined(pair.fdv),
    volume24hUsd: numOrUndefined(pair.volume?.h24),
    pairCreatedAt: createdAt,
    ageMinutes: createdAt ? Math.max(0, (Date.now() - createdAt) / 60_000) : undefined,
    source: 'dexscreener',
  };
}

function numOrUndefined(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * DexScreener answers with a bare array on the `/tokens/v1/...` endpoint but
 * with a `{ schemaVersion, pairs: [...] }` envelope on the `/latest/...`
 * endpoints. Accept both shapes: silently reading the wrong one would make
 * every price look "unknown" instead of failing loudly.
 */
function asPairs(value: unknown): DexPair[] | null {
  if (Array.isArray(value)) return value as DexPair[];
  if (value && typeof value === 'object') {
    const pairs = (value as { pairs?: unknown }).pairs;
    if (Array.isArray(pairs)) return pairs as DexPair[];
  }
  return null;
}
