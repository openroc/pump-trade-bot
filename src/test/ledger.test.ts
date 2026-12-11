import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../db.js';
import type { TradeIntent } from '../types.js';

function intent(id: string, key: string, over: Partial<TradeIntent> = {}): TradeIntent {
  return {
    id,
    idempotencyKey: key,
    side: 'buy',
    token: { kind: 'evm', chain: 'bsc', address: '0xtoken', nativeSymbol: 'BNB' },
    amount: 1_000n,
    slippageBps: 500,
    status: 'created',
    createdAt: Date.now(),
    attempts: [],
    ...over,
  };
}

test('ledger keeps one intent per idempotency key', () => {
  const ledger = new Ledger(':memory:');
  const first = ledger.upsertIntent(intent('id-1', 'key-1'));
  assert.equal(first.created, true);

  const second = ledger.upsertIntent(intent('id-2', 'key-1', { status: 'submitted' }));
  assert.equal(second.created, false, 'the second insert must not create a new intent');
  assert.equal(second.intent.id, 'id-1');
  assert.equal(ledger.listIntents().length, 1);

  ledger.close();
});

test('ledger updates intent status, signature and out amount', () => {
  const ledger = new Ledger(':memory:');
  ledger.upsertIntent(intent('id-1', 'key-1'));
  ledger.updateIntent('id-1', { status: 'confirmed', txSignature: '0xdead', outAmount: 42n });
  const stored = ledger.getIntent('id-1');
  assert.ok(stored);
  assert.equal(stored!.status, 'confirmed');
  assert.equal(stored!.txSignature, '0xdead');
  assert.equal(stored!.outAmount, 42n);
  ledger.close();
});

test('ledger records attempts and reads them back in order', () => {
  const ledger = new Ledger(':memory:');
  ledger.upsertIntent(intent('id-1', 'key-1'));
  for (const attemptNo of [1, 2]) {
    ledger.recordAttempt('id-1', {
      attemptNo,
      startedAt: Date.now(),
      quoteLatencyMs: 1,
      buildLatencyMs: 2,
      signLatencyMs: 3,
      submitLatencyMs: 4,
      confirmLatencyMs: 5,
      status: attemptNo === 1 ? 'failed' : 'success',
      error: attemptNo === 1 ? 'boom' : undefined,
    });
  }
  const attempts = ledger.listAttempts('id-1');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].attemptNo, 1);
  assert.equal(attempts[0].error, 'boom');
  assert.equal(attempts[1].status, 'success');
  ledger.close();
});

test('duplicate guard sees recent buys only', () => {
  const ledger = new Ledger(':memory:');
  ledger.recordFill({
    intentId: 'id-1',
    chain: 'bsc',
    token: '0xtoken',
    side: 'buy',
    amount: '1000',
    outAmount: '2000',
    txSignature: '0xabc',
    createdAt: Date.now(),
  });
  assert.equal(ledger.hasRecentBuy('bsc', '0xtoken', 60_000), true);
  assert.equal(ledger.hasRecentBuy('bsc', 'other-token', 60_000), false);
  // Outside the window the fill no longer blocks a new buy.
  assert.equal(ledger.hasRecentBuy('bsc', '0xtoken', 0), false);
  assert.equal(ledger.hasSignature('0xabc'), true);
  assert.equal(ledger.hasSignature('0xdef'), false);
  ledger.close();
});

test('open intents are counted per token and chain', () => {
  const ledger = new Ledger(':memory:');
  ledger.upsertIntent(intent('id-1', 'key-1'));
  ledger.upsertIntent(intent('id-2', 'key-2'));
  assert.equal(ledger.countOpenIntents('bsc', '0xtoken'), 2);
  ledger.updateIntent('id-2', { status: 'confirmed' });
  assert.equal(ledger.countOpenIntents('bsc', '0xtoken'), 1);
  ledger.close();
});

test('open intents that went stale are not counted', () => {
  const ledger = new Ledger(':memory:');
  ledger.upsertIntent(
    intent('id-old', 'key-old', { createdAt: Date.now() - 2 * 60 * 60_000 }),
  );
  assert.equal(ledger.countOpenIntents('bsc', '0xtoken', 10 * 60_000), 0);
  assert.equal(ledger.countOpenIntents('bsc', '0xtoken', 10 * 60 * 60_000), 1);
  ledger.close();
});

test('stale intents are reclaimed: unsent becomes failed, sent becomes unknown', () => {
  const ledger = new Ledger(':memory:');
  const old = Date.now() - 2 * 60 * 60_000;
  ledger.upsertIntent(intent('id-created', 'key-created', { createdAt: old }));
  ledger.upsertIntent(
    intent('id-submitted', 'key-submitted', { status: 'submitted', createdAt: old }),
  );

  const reaped = ledger.reapStaleIntents('bsc', '0xtoken', 10 * 60_000);
  assert.equal(reaped.length, 2);
  assert.equal(ledger.getIntent('id-created')?.status, 'failed');
  assert.equal(ledger.getIntent('id-submitted')?.status, 'unknown');
  assert.equal(reaped.find((r) => r.id === 'id-submitted')?.wasSubmitted, true);
  assert.equal(reaped.find((r) => r.id === 'id-created')?.wasSubmitted, false);
  // The reclaimed intents no longer block the token.
  assert.equal(ledger.countOpenIntents('bsc', '0xtoken', 10 * 60_000), 0);
  ledger.close();
});

test('the duplicate guard is side aware even when a newer fill has the other side', () => {
  const ledger = new Ledger(':memory:');
  ledger.recordFill({
    intentId: 'id-sell',
    chain: 'bsc',
    token: '0xtoken',
    side: 'sell',
    amount: '1000',
    outAmount: '2000',
    txSignature: '0xsell',
    createdAt: Date.now() - 1_000,
  });
  ledger.recordFill({
    intentId: 'id-buy',
    chain: 'bsc',
    token: '0xtoken',
    side: 'buy',
    amount: '1000',
    outAmount: '2000',
    txSignature: '0xbuy',
    createdAt: Date.now(),
  });
  assert.equal(ledger.hasRecentFill('bsc', '0xtoken', 60_000, 'sell'), true);
  assert.equal(ledger.hasRecentFill('bsc', '0xtoken', 60_000, 'buy'), true);
  assert.equal(ledger.hasRecentFill('bsc', '0xtoken', 60_000, 'other' as never), false);
  ledger.close();
});
