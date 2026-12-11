/**
 * Solana adapter regressions.
 *
 * The venue selection is the interesting part: the adapter used to take the
 * first venue that answered instead of the best one, and it used to swallow
 * every venue error, which made an RPC outage look like "this token has no
 * route". These tests stub the venue pricing methods, so no RPC is needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Transaction } from '@solana/web3.js';
import { SolanaChainAdapter } from '../chains/solana/solanaChain.js';
import type { Quote, SwapParams } from '../types.js';

const MINT = 'So11111111111111111111111111111111111111112';

const keypair = Keypair.generate();

function makeAdapter(rpcUrls = ['http://127.0.0.1:1']): SolanaChainAdapter {
  return new SolanaChainAdapter({ rpcUrls, keypair });
}

function fakeQuote(venue: Quote['venue'], expectedOut: bigint): Quote {
  return {
    venue,
    chain: 'solana',
    quoteAmount: 1000n,
    expectedOut,
    minOut: expectedOut,
    feeAmount: 1n,
    feeBps: 10,
    route: { kind: venue },
    quoteLatencyMs: 0,
  };
}

function params(): SwapParams {
  return {
    side: 'buy',
    token: { kind: 'solana', chain: 'solana', address: MINT, nativeSymbol: 'SOL' },
    amount: 1000n,
    slippageBps: 500,
  };
}

type VenueStub = (() => Promise<Quote | null>) | undefined;

/** Replace the venue pricing methods for the duration of `fn`. */
async function withStubs(
  stubs: { curve?: VenueStub; amm?: VenueStub; jupiter?: VenueStub },
  fn: (adapter: SolanaChainAdapter) => Promise<void>,
): Promise<void> {
  const proto = SolanaChainAdapter.prototype as unknown as Record<string, VenueStub>;
  const saved = {
    quoteCurve: proto.quoteCurve,
    quoteAmm: proto.quoteAmm,
    quoteJupiter: proto.quoteJupiter,
  };
  if (stubs.curve) proto.quoteCurve = stubs.curve;
  if (stubs.amm) proto.quoteAmm = stubs.amm;
  if (stubs.jupiter) proto.quoteJupiter = stubs.jupiter;
  try {
    await fn(makeAdapter());
  } finally {
    proto.quoteCurve = saved.quoteCurve;
    proto.quoteAmm = saved.quoteAmm;
    proto.quoteJupiter = saved.quoteJupiter;
  }
}

test('the venue with the best expected output wins', async () => {
  await withStubs(
    {
      curve: async () => fakeQuote('pump-bonding-curve', 1000n),
      amm: async () => fakeQuote('pump-swap', 5000n),
      jupiter: async () => fakeQuote('jupiter', 2000n),
    },
    async (adapter) => {
      const quote = await adapter.quote(params());
      assert.equal(quote.expectedOut, 5000n);
      assert.equal(quote.venue, 'pump-swap');
    },
  );
});

test('a venue that cannot price the trade does not hide the others', async () => {
  await withStubs(
    {
      curve: async () => null,
      amm: async () => fakeQuote('pump-swap', 4000n),
      jupiter: async () => null,
    },
    async (adapter) => {
      const quote = await adapter.quote(params());
      assert.equal(quote.venue, 'pump-swap');
      assert.equal(quote.expectedOut, 4000n);
    },
  );
});

test('the reasons of every failing venue are reported instead of being swallowed', async () => {
  await withStubs(
    {
      curve: async () => {
        throw new Error('rpc down');
      },
      amm: async () => {
        throw new Error('pool account missing');
      },
      jupiter: async () => null,
    },
    async (adapter) => {
      await assert.rejects(
        () => adapter.quote(params()),
        (err: Error) => {
          assert.match(err.message, /no route found/i);
          assert.match(err.message, /rpc down/);
          assert.match(err.message, /pool account missing/);
          return true;
        },
      );
    },
  );
});

test('every failing RPC endpoint is named in the error', async () => {
  const adapter = makeAdapter(['http://127.0.0.1:1', 'http://127.0.0.1:2']);
  await assert.rejects(
    () => adapter.nativeBalance(),
    (err: Error) => {
      assert.match(err.message, /all Solana RPC endpoints failed/i);
      assert.match(err.message, /127\.0\.0\.1:1/);
      assert.match(err.message, /127\.0\.0\.1:2/);
      return true;
    },
  );
});

test('an expired intent is not broadcast', async () => {
  const adapter = makeAdapter();
  const tx = new Transaction();
  await assert.rejects(
    () =>
      adapter.send(
        [{ chain: 'solana', kind: 'solana-tx', label: 'swap', tx }],
        Date.now() - 1_000,
      ),
    /deadline/i,
  );
});
