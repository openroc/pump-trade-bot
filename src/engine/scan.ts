/**
 * Discovery and entry filtering.
 *
 * `scan` finds recently created tokens and prices the ones that survive the
 * configured entry filters. The same filter is applied to a real buy, so a
 * token that the scanner rejects can never be bought by accident.
 *
 * Rule that governs every check here: **a missing number is not a pass**.
 * When the market data source cannot answer, the check is `unknown` and a
 * real trade is refused — a filter that silently passes when its source is
 * down is worse than no filter at all.
 */
import type { HolderAnalyzer, HolderAnalysis } from '../chains/market/holders.js';
import { curveAddress } from '../chains/market/holders.js';
import type { MarketDataClient, TokenMetrics } from '../chains/market/marketData.js';
import type { Logger } from '../logger.js';

export type CheckStatus = 'pass' | 'fail' | 'unknown';

export interface FilterCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface CandidateReport {
  chain: string;
  address: string;
  metrics?: TokenMetrics;
  checks: FilterCheck[];
  /** True when no check failed. Unknown checks do not fail the candidate. */
  passed: boolean;
  /** The first failing check, if any. */
  reason?: string;
}

export interface EntryFilterOptions {
  /** Minimum pool liquidity in USD (0 disables the check). */
  minLiquidityUsd?: number;
  /** Largest share of the supply a single wallet may hold, in bps (0 disables). */
  maxTopHolderBps?: number;
  /** Largest share the developer wallet may hold, in bps (0 disables). */
  maxDevWalletBps?: number;
  /** Skip pools younger than this many minutes (0 disables). */
  minPairAgeMinutes?: number;
  /** Skip pools older than this many minutes (0 disables). */
  maxPairAgeMinutes?: number;
}

export interface EntryFilterDeps {
  market: MarketDataClient;
  holders?: HolderAnalyzer;
  logger?: Logger;
  filters: EntryFilterOptions;
}

/** True when at least one entry filter is active. */
export function hasActiveFilters(f: EntryFilterOptions): boolean {
  return Boolean(
    (f.minLiquidityUsd ?? 0) > 0 ||
      (f.maxTopHolderBps ?? 0) > 0 ||
      (f.maxDevWalletBps ?? 0) > 0 ||
      (f.minPairAgeMinutes ?? 0) > 0 ||
      (f.maxPairAgeMinutes ?? 0) > 0,
  );
}

/**
 * Applies the entry filters to a token.
 *
 * The checks are independent: each one is either `pass`, `fail` or `unknown`.
 */
export class EntryFilter {
  private market: MarketDataClient;
  private holders?: HolderAnalyzer;
  private logger?: Logger;
  private filters: EntryFilterOptions;

  constructor(deps: EntryFilterDeps) {
    this.market = deps.market;
    this.holders = deps.holders;
    this.logger = deps.logger;
    this.filters = deps.filters;
  }

  async evaluate(chain: string, address: string): Promise<CandidateReport> {
    const checks: FilterCheck[] = [];
    let metrics: TokenMetrics | undefined;
    try {
      metrics = (await this.market.getTokenMetrics(chain, address)) ?? undefined;
    } catch (err) {
      this.logger?.warn('market data unavailable', {
        chain,
        token: address,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const needsMetrics =
      (this.filters.minLiquidityUsd ?? 0) > 0 ||
      (this.filters.minPairAgeMinutes ?? 0) > 0 ||
      (this.filters.maxPairAgeMinutes ?? 0) > 0;

    if (needsMetrics) {
      if (!metrics) {
        checks.push({
          name: 'market-data',
          status: 'unknown',
          detail: 'no market data for this token',
        });
      } else {
        checks.push(this.liquidityCheck(metrics));
        checks.push(...this.ageChecks(metrics));
      }
    }

    if ((this.filters.maxTopHolderBps ?? 0) > 0 || (this.filters.maxDevWalletBps ?? 0) > 0) {
      checks.push(...(await this.holderChecks(chain, address, metrics)));
    }

    const failed = checks.find((c) => c.status === 'fail');
    return {
      chain,
      address,
      metrics,
      checks,
      passed: !failed,
      reason: failed ? `${failed.name}: ${failed.detail}` : undefined,
    };
  }

  private liquidityCheck(metrics: TokenMetrics): FilterCheck {
    const min = this.filters.minLiquidityUsd ?? 0;
    if (min <= 0) return { name: 'liquidity', status: 'pass', detail: 'check disabled' };
    const liq = metrics.liquidityUsd;
    if (liq === undefined) {
      return { name: 'liquidity', status: 'unknown', detail: 'liquidity is unknown' };
    }
    if (liq < min) {
      return {
        name: 'liquidity',
        status: 'fail',
        detail: `$${liq.toFixed(0)} is below the required $${min.toFixed(0)}`,
      };
    }
    return { name: 'liquidity', status: 'pass', detail: `$${liq.toFixed(0)}` };
  }

  private ageChecks(metrics: TokenMetrics): FilterCheck[] {
    const out: FilterCheck[] = [];
    const min = this.filters.minPairAgeMinutes ?? 0;
    const max = this.filters.maxPairAgeMinutes ?? 0;
    if (min <= 0 && max <= 0) return out;
    if (metrics.ageMinutes === undefined) {
      out.push({ name: 'pair-age', status: 'unknown', detail: 'pair age is unknown' });
      return out;
    }
    const age = metrics.ageMinutes;
    if (min > 0 && age < min) {
      out.push({
        name: 'pair-age',
        status: 'fail',
        detail: `${age.toFixed(1)} min old, needs at least ${min} min`,
      });
      return out;
    }
    if (max > 0 && age > max) {
      out.push({
        name: 'pair-age',
        status: 'fail',
        detail: `${age.toFixed(1)} min old, older than the allowed ${max} min`,
      });
      return out;
    }
    out.push({ name: 'pair-age', status: 'pass', detail: `${age.toFixed(1)} min old` });
    return out;
  }

  private async holderChecks(
    chain: string,
    address: string,
    metrics: TokenMetrics | undefined,
  ): Promise<FilterCheck[]> {
    const out: FilterCheck[] = [];
    if (!this.holders) {
      out.push({
        name: 'holder-concentration',
        status: 'unknown',
        detail: 'no holder data source configured',
      });
      return out;
    }
    const exclude: string[] = [];
    if (metrics?.pairAddress) exclude.push(metrics.pairAddress);
    const curve = chain === 'solana' ? curveAddress(address) : undefined;
    if (curve) exclude.push(curve);

    let analysis: HolderAnalysis;
    try {
      analysis = await this.holders.analyze({ chain, address, exclude });
    } catch (err) {
      out.push({
        name: 'holder-concentration',
        status: 'unknown',
        detail: err instanceof Error ? err.message : String(err),
      });
      return out;
    }

    const maxTop = this.filters.maxTopHolderBps ?? 0;
    if (maxTop > 0) {
      if (analysis.error || analysis.top1ShareBps === undefined) {
        out.push({
          name: 'holder-concentration',
          status: 'unknown',
          detail: analysis.error ?? 'holder data is unavailable',
        });
      } else if (analysis.top1ShareBps > maxTop) {
        out.push({
          name: 'holder-concentration',
          status: 'fail',
          detail: `largest holder owns ${(analysis.top1ShareBps / 100).toFixed(2)} %, limit ${(maxTop / 100).toFixed(2)} %`,
        });
      } else {
        out.push({
          name: 'holder-concentration',
          status: 'pass',
          detail: `largest holder owns ${(analysis.top1ShareBps / 100).toFixed(2)} %`,
        });
      }
    }

    const maxDev = this.filters.maxDevWalletBps ?? 0;
    if (maxDev > 0) {
      if (!analysis.devWallet) {
        out.push({
          name: 'dev-wallet',
          status: 'unknown',
          detail: analysis.error
            ? `creator unknown (${analysis.error})`
            : 'creator wallet could not be determined',
        });
      } else if (analysis.devWallet.shareBps > maxDev) {
        out.push({
          name: 'dev-wallet',
          status: 'fail',
          detail: `developer holds ${(analysis.devWallet.shareBps / 100).toFixed(2)} %, limit ${(maxDev / 100).toFixed(2)} %`,
        });
      } else {
        out.push({
          name: 'dev-wallet',
          status: 'pass',
          detail: `developer holds ${(analysis.devWallet.shareBps / 100).toFixed(2)} %`,
        });
      }
    }
    return out;
  }
}

export interface ScannerDeps {
  market: MarketDataClient;
  filter: EntryFilter;
  logger?: Logger;
}

/** Finds recently created tokens and reports which ones pass the filters. */
export class Scanner {
  private market: MarketDataClient;
  private filter: EntryFilter;
  private logger?: Logger;

  constructor(deps: ScannerDeps) {
    this.market = deps.market;
    this.filter = deps.filter;
    this.logger = deps.logger;
  }

  async scan(chain: string, limit: number): Promise<CandidateReport[]> {
    const candidates = await this.market.listRecentTokens(chain, limit);
    const reports: CandidateReport[] = [];
    for (const candidate of candidates) {
      try {
        reports.push(await this.filter.evaluate(candidate.chain, candidate.address));
      } catch (err) {
        this.logger?.warn('candidate evaluation failed', {
          token: candidate.address,
          error: err instanceof Error ? err.message : String(err),
        });
        reports.push({
          chain: candidate.chain,
          address: candidate.address,
          checks: [
            {
              name: 'evaluation',
              status: 'unknown',
              detail: err instanceof Error ? err.message : String(err),
            },
          ],
          passed: false,
          reason: 'evaluation failed',
        });
      }
    }
    return reports;
  }
}

/**
 * Turn a report into a refusal reason for a real trade.
 *
 * Returns `null` when the trade may proceed. Every `unknown` check is a
 * refusal as well: the operator asked for the check, so a missing answer
 * must not be treated as a pass.
 */
export function gateFailure(report: CandidateReport): string | null {
  const failed = report.checks.find((c) => c.status === 'fail');
  if (failed) return `${failed.name}: ${failed.detail}`;
  const unknown = report.checks.find((c) => c.status === 'unknown');
  if (unknown) return `${unknown.name}: ${unknown.detail} (cannot verify, refusing to trade)`;
  return null;
}
