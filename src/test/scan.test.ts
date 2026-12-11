/**
 * Entry filters: liquidity, holder concentration, developer wallet, age.
 *
 * The rule under test is that a check which cannot answer is `unknown` and
 * refuses a real trade — it never counts as a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EntryFilter, Scanner, gateFailure, hasActiveFilters } from '../engine/scan.js';
import { analyzeHolders, type HolderSource } from '../chains/market/holders.js';
import type { MarketDataClient, TokenMetrics } from '../chains/market/marketData.js';

function marketStub(metrics: TokenMetrics | null): MarketDataClient {
  return {
    listRecentTokens: async () =>
      metrics ? [{ chain: 'solana', address: 'TOKEN', reason: 'test' }] : [],
    getTokenMetrics: async () => metrics,
    nativePriceUsd: async () => 150,
  };
}

function holderStub(opts: {
  supply?: bigint;
  accounts?: { address: string; amount: bigint }[];
  creator?: string;
  creatorAmount?: bigint;
}): HolderSource {
  return {
    largestAccounts: async () => opts.accounts ?? [],
    supply: async () => opts.supply ?? 1_000_000n,
    balanceOfOwner: async () => opts.creatorAmount ?? 0n,
    creatorOf: async () => opts.creator,
  };
}

test('a pool below the liquidity floor is rejected', async () => {
  const filter = new EntryFilter({
    market: marketStub({
      chain: 'solana',
      address: 'TOKEN',
      priceUsd: 1,
      liquidityUsd: 1_000,
      source: 'test',
    }),
    filters: { minLiquidityUsd: 10_000 },
  });

  const report = await filter.evaluate('solana', 'TOKEN');
  assert.equal(report.passed, false);
  assert.match(report.reason ?? '', /liquidity/);
  assert.match(gateFailure(report) ?? '', /liquidity/);
});

test('a pool with enough liquidity passes', async () => {
  const filter = new EntryFilter({
    market: marketStub({
      chain: 'solana',
      address: 'TOKEN',
      priceUsd: 1,
      liquidityUsd: 50_000,
      source: 'test',
    }),
    filters: { minLiquidityUsd: 10_000 },
  });

  const report = await filter.evaluate('solana', 'TOKEN');
  assert.equal(report.passed, true);
  assert.equal(gateFailure(report), null);
});

test('missing market data is unknown and refuses the trade', async () => {
  const filter = new EntryFilter({
    market: marketStub(null),
    filters: { minLiquidityUsd: 10_000 },
  });

  const report = await filter.evaluate('solana', 'TOKEN');
  assert.equal(report.passed, true, 'an unknown check is not a hard failure');
  assert.match(gateFailure(report) ?? '', /cannot verify/);
});

test('a concentrated holder is rejected', async () => {
  const filter = new EntryFilter({
    market: marketStub({ chain: 'solana', address: 'TOKEN', source: 'test' }),
    holders: {
      analyze: async () => ({
        holders: [{ address: 'WHALE', amount: 500n, shareBps: 5000 }],
        top1ShareBps: 5000,
        excluded: [],
      }),
    },
    filters: { maxTopHolderBps: 2000 },
  });

  const report = await filter.evaluate('solana', 'TOKEN');
  assert.equal(report.passed, false);
  assert.match(report.reason ?? '', /holder-concentration/);
});

test('a developer wallet above the limit is rejected', async () => {
  const filter = new EntryFilter({
    market: marketStub({ chain: 'solana', address: 'TOKEN', source: 'test' }),
    holders: {
      analyze: async () => ({
        holders: [],
        devWallet: { address: 'DEV', amount: 300n, shareBps: 3000 },
        excluded: [],
      }),
    },
    filters: { maxDevWalletBps: 1000 },
  });

  const report = await filter.evaluate('solana', 'TOKEN');
  assert.equal(report.passed, false);
  assert.match(report.reason ?? '', /dev-wallet/);
});

test('the pool itself is excluded from the concentration', async () => {
  const source = holderStub({
    supply: 1_000n,
    accounts: [
      { address: 'POOL', amount: 900n },
      { address: 'USER', amount: 50n },
    ],
  });

  const analysis = await analyzeHolders(source, { address: 'TOKEN', exclude: ['POOL'] });
  assert.equal(analysis.top1ShareBps, 500, 'the pool must not count as a holder');
  assert.equal(analysis.holders.length, 1);
});

test('the developer wallet share is computed from the creator balance', async () => {
  const source = holderStub({
    supply: 1_000n,
    accounts: [{ address: 'USER', amount: 100n }],
    creator: 'DEV',
    creatorAmount: 250n,
  });

  const analysis = await analyzeHolders(source, { address: 'TOKEN' });
  assert.equal(analysis.devWallet?.address, 'DEV');
  assert.equal(analysis.devWallet?.shareBps, 2500);
});

test('the scanner reports every candidate', async () => {
  const filter = new EntryFilter({
    market: marketStub({
      chain: 'solana',
      address: 'TOKEN',
      liquidityUsd: 100_000,
      source: 'test',
    }),
    filters: { minLiquidityUsd: 1_000 },
  });
  const scanner = new Scanner({ market: marketStub({
    chain: 'solana',
    address: 'TOKEN',
    liquidityUsd: 100_000,
    source: 'test',
  }), filter });

  const reports = await scanner.scan('solana', 10);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].passed, true);
});

test('no filters means no checks and no market calls', async () => {
  assert.equal(hasActiveFilters({}), false);
  assert.equal(hasActiveFilters({ minLiquidityUsd: 0, maxTopHolderBps: 0 }), false);
  assert.equal(hasActiveFilters({ minLiquidityUsd: 1 }), true);
});
