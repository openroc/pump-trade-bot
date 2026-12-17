/**
 * Jupiter venue: a missing route is an ordinary answer, but the reason for it
 * has to survive, otherwise "no route found" says nothing about the venue that
 * was actually asked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JupiterRouter } from '../chains/solana/jupiter.js';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const PARAMS = {
  inputMint: 'So11111111111111111111111111111111111111112',
  outputMint: 'TOKEN',
  amount: 1_000_000n,
  slippageBps: 500,
};

test('a successful quote carries no error', async () => {
  const router = new JupiterRouter({
    fetchImpl: async () =>
      jsonResponse({
        inputMint: PARAMS.inputMint,
        outputMint: PARAMS.outputMint,
        inAmount: '1000000',
        outAmount: '42',
        otherAmountThreshold: '40',
        priceImpactPct: '0',
        routePlan: [],
      }),
  });

  const quote = await router.quote(PARAMS);
  assert.equal(quote?.outAmount, '42');
  assert.equal(router.lastError, undefined);
});

test('an HTTP failure is reported with its status code', async () => {
  const router = new JupiterRouter({ fetchImpl: async () => jsonResponse({}, 404) });
  assert.equal(await router.quote(PARAMS), null);
  assert.match(router.lastError ?? '', /HTTP 404/);
});

test('an error in the answer body is reported', async () => {
  const router = new JupiterRouter({
    fetchImpl: async () => jsonResponse({ error: 'Token not found' }),
  });
  assert.equal(await router.quote(PARAMS), null);
  assert.match(router.lastError ?? '', /Token not found/);
});

test('a transport failure is reported instead of being swallowed', async () => {
  const router = new JupiterRouter({
    fetchImpl: async () => {
      throw new Error('Client network socket disconnected before secure TLS connection was established');
    },
  });
  assert.equal(await router.quote(PARAMS), null);
  assert.match(router.lastError ?? '', /network socket disconnected/);
});

test('a timeout is reported as a timeout', async () => {
  const router = new JupiterRouter({
    timeoutMs: 20,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  assert.equal(await router.quote(PARAMS), null);
  assert.match(router.lastError ?? '', /timed out/);
});
