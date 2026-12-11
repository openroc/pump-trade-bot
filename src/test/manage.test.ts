/**
 * Take-profit / stop-loss management.
 *
 * The entry price is derived from the ledger (native paid divided by tokens
 * received), the current price from the market data client. A price that
 * cannot be read must never trigger a sell.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PositionManager, entryPricePerToken } from '../engine/manage.js';
import { Ledger } from '../db.js';
import { Logger } from '../logger.js';
import type { MarketDataClient } from '../chains/market/marketData.js';
import type { TradeRouter } from '../engine/router.js';
import type { ExecutionResult, TokenRef } from '../types.js';

const TOKEN = 'So111111111111111111111111111111111111111';

function fillLedger(): Ledger {
  const ledger = new Ledger(':memory:');
  // Bought 1 token (6 decimals) for 0.01 SOL -> entry price 0.01 SOL/token.
  ledger.recordFill({
    intentId: 'i1',
    chain: 'solana',
    token: TOKEN,
    side: 'buy',
    amount: '10000000', // 0.01 SOL in lamports
    outAmount: '1000000', // 1 token
    txSignature: 'sig1',
    createdAt: Date.now(),
  });
  return ledger;
}

function marketStub(priceUsd: number | null): MarketDataClient {
  return {
    listRecentTokens: async () => [],
    getTokenMetrics: async () =>
      priceUsd === null
        ? null
        : ({ chain: 'solana', address: TOKEN, priceUsd, source: 'test' } as never),
    nativePriceUsd: async () => 150,
  };
}

function routerStub(tradeCalls: { address: string; amountRaw?: bigint; side: string }[]): TradeRouter {
  const tokenRef: TokenRef = {
    kind: 'solana',
    chain: 'solana',
    address: TOKEN,
    nativeSymbol: 'SOL',
  };
  return {
    nativeDecimals: () => 9,
    resolve: async () => ({
      token: tokenRef,
      adapter: { tokenDecimals: async () => 6 },
    }),
    trade: async (req: { address: string; side: string; amountRaw?: bigint }): Promise<ExecutionResult> => {
      tradeCalls.push({ address: req.address, amountRaw: req.amountRaw, side: req.side });
      return {
        intent: {
          id: 'x',
          idempotencyKey: 'x',
          side: 'sell',
          token: tokenRef,
          amount: 0n,
          slippageBps: 500,
          status: 'confirmed',
          createdAt: Date.now(),
          attempts: [],
          txSignature: 'selltx',
        },
        ok: true,
      };
    },
  } as unknown as TradeRouter;
}

test('the average entry price is computed from the fill history', () => {
  const price = entryPricePerToken(10_000_000n, 1_000_000n, 9, 6);
  assert.equal(price, 0.01);
  assert.equal(entryPricePerToken(0n, 0n, 9, 6), undefined);
});

test('a position that gained is sold at the take-profit threshold', async () => {
  const ledger = fillLedger();
  const calls: { address: string; amountRaw?: bigint; side: string }[] = [];
  const manager = new PositionManager({
    ledger,
    market: marketStub(2.25), // 0.015 SOL per token -> +50 %
    router: routerStub(calls),
    logger: new Logger({ level: 'error' }),
    takeProfitBps: 3000,
    stopLossBps: 2000,
  });

  const reports = await manager.evaluate();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].action, 'take-profit');
  assert.equal(reports[0].pnlBps, 5000);

  const outcome = await manager.run({ dryRun: false });
  assert.equal(outcome.results.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].side, 'sell');
  assert.equal(calls[0].amountRaw, 1_000_000n);
  ledger.close();
});

test('a position that lost is sold at the stop-loss threshold', async () => {
  const ledger = fillLedger();
  const calls: { address: string; amountRaw?: bigint; side: string }[] = [];
  const manager = new PositionManager({
    ledger,
    market: marketStub(1.35), // 0.009 SOL per token -> -10 %
    router: routerStub(calls),
    logger: new Logger({ level: 'error' }),
    takeProfitBps: 3000,
    stopLossBps: 500,
  });

  const reports = await manager.evaluate();
  assert.equal(reports[0].action, 'stop-loss');

  await manager.run({ dryRun: false });
  assert.equal(calls.length, 1);
  ledger.close();
});

test('a position inside the band is held', async () => {
  const ledger = fillLedger();
  const calls: { address: string; amountRaw?: bigint; side: string }[] = [];
  const manager = new PositionManager({
    ledger,
    market: marketStub(1.8), // 0.012 SOL -> +20 %
    router: routerStub(calls),
    logger: new Logger({ level: 'error' }),
    takeProfitBps: 3000,
    stopLossBps: 2000,
  });

  const reports = await manager.evaluate();
  assert.equal(reports[0].action, 'hold');

  await manager.run({ dryRun: false });
  assert.equal(calls.length, 0, 'a position inside the band must not be sold');
  ledger.close();
});

test('a missing price never triggers a sell', async () => {
  const ledger = fillLedger();
  const calls: { address: string; amountRaw?: bigint; side: string }[] = [];
  const manager = new PositionManager({
    ledger,
    market: marketStub(null),
    router: routerStub(calls),
    logger: new Logger({ level: 'error' }),
    takeProfitBps: 3000,
    stopLossBps: 500,
  });

  const reports = await manager.evaluate();
  assert.equal(reports[0].action, 'no-price');

  await manager.run({ dryRun: false });
  assert.equal(calls.length, 0);
  ledger.close();
});

test('a dry run never broadcasts the sell', async () => {
  const ledger = fillLedger();
  const calls: { address: string; amountRaw?: bigint; side: string }[] = [];
  const manager = new PositionManager({
    ledger,
    market: marketStub(2.25),
    router: routerStub(calls),
    logger: new Logger({ level: 'error' }),
    takeProfitBps: 3000,
    stopLossBps: 2000,
  });

  const outcome = await manager.run({ dryRun: true });
  assert.equal(outcome.results.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(outcome.reports[0].action, 'take-profit');
  ledger.close();
});

test('a sold position is closed in the ledger', () => {
  const ledger = fillLedger();
  assert.equal(ledger.listPositions().length, 1);

  ledger.recordFill({
    intentId: 'i2',
    chain: 'solana',
    token: TOKEN,
    side: 'sell',
    amount: '1000000',
    outAmount: '12000000',
    txSignature: 'sig2',
    createdAt: Date.now(),
  });

  assert.equal(ledger.listPositions().length, 0, 'the position is fully sold');
  ledger.close();
});
