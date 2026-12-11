/**
 * Position management: take-profit and stop-loss exits.
 *
 * The bot's exit side is driven by the ledger, not by a separate state file:
 * every confirmed fill is in the ledger, so the open position is derived from
 * the fill history and the average entry price is exact (native paid divided
 * by tokens received — no market data needed for the entry).
 *
 * The current price comes from the market data client and is converted into
 * the chain's native coin, so the comparison is apples-to-apples even when
 * the native coin moved since the entry.
 */
import type { MarketDataClient } from '../chains/market/marketData.js';
import type { Ledger, LedgerPosition } from '../db.js';
import type { Logger } from '../logger.js';
import type { ExecutionResult, TokenRef } from '../types.js';
import type { TradeRouter } from './router.js';

export type PositionAction =
  | 'hold'
  | 'take-profit'
  | 'stop-loss'
  | 'no-price'
  | 'no-entry-price';

export interface PositionReport {
  chain: string;
  token: string;
  /** Token amount still held. */
  tokenAmount: bigint;
  /** Average entry price per whole token, in the native coin. */
  entryPriceNative?: number;
  /** Current price per whole token, in the native coin. */
  currentPriceNative?: number;
  /** Unrealised profit/loss in basis points. */
  pnlBps?: number;
  action: PositionAction;
  detail: string;
}

export interface PositionManagerDeps {
  ledger: Ledger;
  market: MarketDataClient;
  router: TradeRouter;
  logger: Logger;
  /** Sell at +N bps (0 disables). */
  takeProfitBps: number;
  /** Sell at -N bps (0 disables). */
  stopLossBps: number;
}

export interface ManageRunOptions {
  /** When true no sell is broadcast. */
  dryRun: boolean;
  /** Bypass the duplicate guard. */
  force?: boolean;
  /** Only manage this token. */
  token?: string;
}

export interface ManageRunResult {
  reports: PositionReport[];
  results: ExecutionResult[];
}

export class PositionManager {
  private ledger: Ledger;
  private market: MarketDataClient;
  private router: TradeRouter;
  private logger: Logger;
  private takeProfitBps: number;
  private stopLossBps: number;

  constructor(deps: PositionManagerDeps) {
    this.ledger = deps.ledger;
    this.market = deps.market;
    this.router = deps.router;
    this.logger = deps.logger;
    this.takeProfitBps = deps.takeProfitBps;
    this.stopLossBps = deps.stopLossBps;
  }

  /** Positions that are still open, according to the ledger. */
  positions(): LedgerPosition[] {
    return this.ledger.listPositions();
  }

  /**
   * Price every open position and decide what to do with it.
   *
   * A position whose price cannot be read is reported as `no-price` and is
   * never sold: acting on a missing price is how bots sell at the worst
   * possible moment.
   */
  async evaluate(): Promise<PositionReport[]> {
    const reports: PositionReport[] = [];
    for (const position of this.positions()) {
      reports.push(await this.evaluatePosition(position));
    }
    return reports;
  }

  private async evaluatePosition(position: LedgerPosition): Promise<PositionReport> {
    const base: PositionReport = {
      chain: position.chain,
      token: position.token,
      tokenAmount: position.tokenAmount,
      action: 'hold',
      detail: '',
    };

    const tokenRef = this.tokenRef(position);
    const nativeDecimals = this.router.nativeDecimals(tokenRef);
    let tokenDecimals = nativeDecimals;
    try {
      const { adapter } = await this.router.resolve(position.token, position.chain);
      tokenDecimals = (await adapter.tokenDecimals?.(position.token)) ?? nativeDecimals;
    } catch (err) {
      this.logger.warn('token metadata unavailable', {
        token: position.token,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const entry = entryPricePerToken(
      position.nativeSpent,
      position.tokensBought,
      nativeDecimals,
      tokenDecimals,
    );
    if (entry === undefined || entry <= 0) {
      return { ...base, action: 'no-entry-price', detail: 'the entry price is unknown' };
    }

    const current = await this.currentPrice(position.chain, position.token);
    if (current === undefined || current <= 0) {
      return { ...base, entryPriceNative: entry, action: 'no-price', detail: 'the current price is unknown' };
    }

    const pnlBps = Math.round((current / entry - 1) * 10_000);
    const report: PositionReport = {
      ...base,
      entryPriceNative: entry,
      currentPriceNative: current,
      pnlBps,
    };

    if (this.takeProfitBps > 0 && pnlBps >= this.takeProfitBps) {
      return {
        ...report,
        action: 'take-profit',
        detail: `+${(pnlBps / 100).toFixed(2)} % (take profit at +${(this.takeProfitBps / 100).toFixed(2)} %)`,
      };
    }
    if (this.stopLossBps > 0 && pnlBps <= -this.stopLossBps) {
      return {
        ...report,
        action: 'stop-loss',
        detail: `${(pnlBps / 100).toFixed(2)} % (stop loss at -${(this.stopLossBps / 100).toFixed(2)} %)`,
      };
    }
    return { ...report, action: 'hold', detail: `${(pnlBps / 100).toFixed(2)} %` };
  }

  /** Current price of one whole token, in the chain's native coin. */
  private async currentPrice(chain: string, token: string): Promise<number | undefined> {
    try {
      const metrics = await this.market.getTokenMetrics(chain, token);
      if (!metrics?.priceUsd) return undefined;
      const native = await this.market.nativePriceUsd(chain);
      if (!native || native <= 0) return undefined;
      return metrics.priceUsd / native;
    } catch (err) {
      this.logger.warn('price unavailable', {
        token,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Evaluate the positions and sell the ones that hit a threshold.
   *
   * The sell goes through the regular trade path, so it inherits every
   * safety mechanism: policy checks, the balance read before signing, the
   * slippage floor, the duplicate guard and the unknown-fill protection.
   */
  async run(opts: ManageRunOptions): Promise<ManageRunResult> {
    const reports = await this.evaluate();
    const results: ExecutionResult[] = [];
    for (const report of reports) {
      if (opts.token && report.token.toLowerCase() !== opts.token.toLowerCase()) continue;
      if (report.action !== 'take-profit' && report.action !== 'stop-loss') continue;
      if (opts.dryRun) {
        this.logger.info('would sell position', {
          token: report.token,
          action: report.action,
          pnlBps: report.pnlBps,
        });
        continue;
      }
      const result = await this.router.trade({
        address: report.token,
        side: 'sell',
        amountRaw: report.tokenAmount,
        chain: report.chain,
        force: opts.force,
      });
      results.push(result);
    }
    return { reports, results };
  }

  private tokenRef(position: LedgerPosition): TokenRef {
    const kind = position.chain === 'solana' ? 'solana' : 'evm';
    return {
      kind,
      chain: position.chain as TokenRef['chain'],
      address: position.token,
      nativeSymbol: kind === 'solana' ? 'SOL' : '',
    };
  }
}

/**
 * Average entry price per whole token, in the native coin.
 *
 * Both amounts are converted to human units first, so the token decimals
 * cancel out and the result is "native coin per whole token".
 */
export function entryPricePerToken(
  nativeSpent: bigint,
  tokensBought: bigint,
  nativeDecimals: number,
  tokenDecimals: number,
): number | undefined {
  if (tokensBought <= 0n || nativeSpent <= 0n) return undefined;
  const native = Number(nativeSpent) / 10 ** nativeDecimals;
  const tokens = Number(tokensBought) / 10 ** tokenDecimals;
  if (tokens <= 0) return undefined;
  return native / tokens;
}
