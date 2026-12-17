/**
 * Market data client: discovery, liquidity/price extraction and the
 * conversion of a USD price into the chain's native coin.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DexScreenerClient, type FetchLike } from '../chains/market/marketData.js';

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function stubFetch(routes: Record<string, unknown>): FetchLike {
  return async (url) => {
    for (const [fragment, body] of Object.entries(routes)) {
      if (url.includes(fragment)) return jsonResponse(body);
    }
    return { ok: false, status: 404, json: async () => null, text: async () => 'not found' };
  };
}

test('recent tokens are filtered by chain, de-duplicated and limited', async () => {
  const client = new DexScreenerClient({
    fetchImpl: stubFetch({
      'token-profiles/latest/v1': [
        { chainId: 'solana', tokenAddress: 'AAA' },
        { chainId: 'bsc', tokenAddress: 'BBB' },
        { chainId: 'solana', tokenAddress: 'AAA' },
        { chainId: 'solana', tokenAddress: 'CCC' },
      ],
    }),
  });

  const tokens = await client.listRecentTokens('solana', 10);
  assert.deepEqual(
    tokens.map((t) => t.address),
    ['AAA', 'CCC'],
  );

  const limited = await client.listRecentTokens('solana', 1);
  assert.equal(limited.length, 1);
});

test('the deepest pool is used for the metrics', async () => {
  const client = new DexScreenerClient({
    fetchImpl: stubFetch({
      'latest/dex/tokens/TOKEN': [
        {
          chainId: 'solana',
          dexId: 'pumpswap',
          pairAddress: 'POOL1',
          baseToken: { address: 'TOKEN' },
          priceUsd: '0.5',
          liquidity: { usd: 1000 },
          pairCreatedAt: 1_700_000_000_000,
        },
        {
          chainId: 'solana',
          dexId: 'raydium',
          pairAddress: 'POOL2',
          baseToken: { address: 'TOKEN' },
          priceUsd: '0.4',
          liquidity: { usd: 50_000 },
          pairCreatedAt: 1_700_000_000_000,
        },
      ],
    }),
  });

  const metrics = await client.getTokenMetrics('solana', 'TOKEN');
  assert.equal(metrics?.pairAddress, 'POOL2');
  assert.equal(metrics?.liquidityUsd, 50_000);
  assert.equal(metrics?.priceUsd, 0.4);
});

test('a token without a pair has no metrics', async () => {
  const client = new DexScreenerClient({ fetchImpl: stubFetch({}) });
  assert.equal(await client.getTokenMetrics('solana', 'NOPE'), null);
});

test('the { pairs: [...] } envelope of the /latest endpoints is understood', async () => {
  // DexScreener answers the /latest/dex/... endpoints with an envelope while
  // /tokens/v1/... still returns a bare array. Reading only one of the two
  // shapes makes every real price look unknown.
  const client = new DexScreenerClient({
    fetchImpl: stubFetch({
      'latest/dex/tokens/TOKEN': {
        schemaVersion: '1.0.0',
        pairs: [
          {
            chainId: 'solana',
            dexId: 'pumpswap',
            pairAddress: 'POOL1',
            baseToken: { address: 'TOKEN' },
            priceUsd: '0.5',
            liquidity: { usd: 1000 },
          },
          {
            chainId: 'solana',
            dexId: 'raydium',
            pairAddress: 'POOL2',
            baseToken: { address: 'TOKEN' },
            priceUsd: '0.4',
            liquidity: { usd: 50_000 },
          },
        ],
      },
      'tokens/v1/solana/': {
        schemaVersion: '1.0.0',
        pairs: [
          {
            chainId: 'solana',
            baseToken: { address: 'So11111111111111111111111111111111111111112' },
            priceUsd: '150',
          },
        ],
      },
    }),
  });

  const metrics = await client.getTokenMetrics('solana', 'TOKEN');
  assert.equal(metrics?.pairAddress, 'POOL2');
  assert.equal(metrics?.priceUsd, 0.4);
  assert.equal(metrics?.liquidityUsd, 50_000);

  assert.equal(await client.nativePriceUsd('solana'), 150);
});

test('the native coin price comes from the reference pair', async () => {
  const client = new DexScreenerClient({
    fetchImpl: stubFetch({
      'tokens/v1/solana/': [
        {
          chainId: 'solana',
          baseToken: { address: 'So11111111111111111111111111111111111111112' },
          priceUsd: '150',
        },
      ],
    }),
  });

  assert.equal(await client.nativePriceUsd('solana'), 150);
  // A chain without a reference pair has no native price.
  assert.equal(await client.nativePriceUsd('avalanche'), null);
});

test('a token price is converted into the native coin', async () => {
  const client = new DexScreenerClient({
    fetchImpl: stubFetch({
      'latest/dex/tokens/TOKEN': [
        { chainId: 'solana', priceUsd: '3', liquidity: { usd: 10 } },
      ],
      'tokens/v1/solana/': [
        {
          chainId: 'solana',
          baseToken: { address: 'So11111111111111111111111111111111111111112' },
          priceUsd: '150',
        },
      ],
    }),
  });

  const price = await client.priceInNative('solana', 'TOKEN');
  assert.equal(price, 3 / 150);
});

test('a transport failure says what went wrong instead of "aborted"', async () => {
  const client = new DexScreenerClient({
    fetchImpl: async () => {
      throw new Error('getaddrinfo ENOTFOUND api.dexscreener.com');
    },
  });

  await assert.rejects(
    () => client.listRecentTokens('solana', 5),
    (err: Error) => {
      assert.match(err.message, /market data request failed/);
      assert.match(err.message, /ENOTFOUND/);
      assert.match(err.message, /token-profiles/);
      return true;
    },
  );
});

test('an HTTP error is reported with its status code', async () => {
  const client = new DexScreenerClient({
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => null, text: async () => '' }),
  });

  await assert.rejects(
    () => client.listRecentTokens('solana', 5),
    /market data request failed \(429\)/,
  );
});
