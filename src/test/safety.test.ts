/**
 * Money-safety regressions.
 *
 * Every test here guards one of the failure modes that were found in the
 * audit: a trade that must not be broadcast, an intent that must not stay
 * open forever, a duplicate guard that must cover sells, and a dry run that
 * must not eat the idempotency key of the live trade that follows it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Executor } from '../engine/executor.js';
import { Ledger } from '../db.js';
import { Logger } from '../logger.js';
import type { ChainAdapter, ConfirmOutcome, SendReceipt, TxPlan } from '../chains/adapter.js';
import type { Quote, SwapParams, Side } from '../types.js';

const TOKEN = '0x1111111111111111111111111111111111111111';

class ScriptedAdapter implements ChainAdapter {
  readonly kind = 'evm' as const;
  readonly chainKey = 'bsc';
  readonly nativeSymbol = 'BNB';
  readonly nativeDecimals = 18;

  sendCalls = 0;
  quoteCalls = 0;
  prepareCalls = 0;
  balance = 0n;
  /** When set, `tokenBalance` throws with this message. */
  balanceError?: string;
  /** Make the balance unreadable once the transaction has been broadcast. */
  breakBalanceAfterSend = false;
  /** The confirmation RPC result. */
  confirmed = true;
  confirmError?: string;

  constructor(private side: Side = 'buy') {}

  walletAddress(): string {
    return '0x' + '11'.repeat(20);
  }
  async nativeBalance(): Promise<bigint> {
    return 0n;
  }
  async tokenBalance(): Promise<bigint> {
    if (this.balanceError) throw new Error(this.balanceError);
    return this.balance;
  }
  async prepare(): Promise<void> {
    this.prepareCalls++;
  }
  async quote(params: SwapParams): Promise<Quote> {
    this.quoteCalls++;
    return {
      venue: 'uniswap-v3',
      chain: 'bsc',
      quoteAmount: params.amount,
      expectedOut: 1000n,
      minOut: 950n,
      feeAmount: 10n,
      feeBps: 100,
      route: {},
      quoteLatencyMs: 0,
    };
  }
  async buildPlan(): Promise<TxPlan[]> {
    return [{ chain: 'evm', kind: 'evm-call', label: 'swap', to: '0x' + '22'.repeat(20), data: '0x', value: 0n }];
  }
  async send(): Promise<SendReceipt> {
    this.sendCalls++;
    if (this.side === 'buy') this.balance += 1000n;
    else this.balance = this.balance > 1000n ? this.balance - 1000n : 0n;
    if (this.breakBalanceAfterSend) this.balanceError = 'rpc timeout';
    return { signature: '0xfeed', signatures: ['0xfeed'], feePaid: 1n };
  }
  async waitForConfirmation(receipt: SendReceipt): Promise<ConfirmOutcome> {
    return {
      confirmed: this.confirmed,
      signature: receipt.signature,
      error: this.confirmError,
    };
  }
}

function makeExecutor(ledger: Ledger) {
  return new Executor({
    ledger,
    logger: new Logger({ level: 'error' }),
    duplicateWindowMs: 60_000,
    maxAttempts: 3,
    retryDelayMs: 1,
    confirmTimeoutMs: 1_000,
  });
}

function params(amount: bigint, side: Side = 'buy'): SwapParams {
  return {
    side,
    token: { kind: 'evm', chain: 'bsc', address: TOKEN, nativeSymbol: 'BNB' },
    amount,
    slippageBps: 500,
  };
}

test('a trade is aborted before signing when the token balance cannot be read', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new ScriptedAdapter();
  adapter.balanceError = 'rpc timeout';
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n));
  assert.equal(result.ok, false);
  assert.equal(adapter.sendCalls, 0, 'nothing may be broadcast without a known balance');
  assert.equal(adapter.quoteCalls, 0, 'the trade must stop before it is even priced');
  assert.match(result.error ?? '', /balance/i);
  assert.equal(ledger.getIntent(result.intent.id)?.status, 'failed');
  ledger.close();
});

test('an unknown fill state is parked and never retried', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new ScriptedAdapter();
  adapter.breakBalanceAfterSend = true;
  adapter.confirmed = false;
  adapter.confirmError = 'confirmation timeout';
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n));
  assert.equal(adapter.sendCalls, 1, 'an unknown fill must not be bought a second time');
  assert.equal(result.intent.status, 'unknown');
  assert.equal(ledger.getIntent(result.intent.id)?.status, 'unknown');
  assert.match(result.error ?? '', /unknown/i);
  ledger.close();
});

test('an unknown intent does not lock the token forever but blocks a repeat trade', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new ScriptedAdapter();
  adapter.breakBalanceAfterSend = true;
  adapter.confirmed = false;
  const executor = makeExecutor(ledger);

  const first = await executor.execute(adapter, params(1000n));
  assert.equal(first.intent.status, 'unknown');

  // The parked intent must not count as open any more.
  assert.equal(ledger.countOpenIntents('bsc', TOKEN, 10 * 60_000), 0);

  // ...but a second trade of the same token is still blocked by the marker.
  const second = await executor.execute(new ScriptedAdapter(), params(2000n));
  assert.equal(second.skipped, 'duplicate');
  ledger.close();
});

test('a landed trade whose confirmation was lost is stored as confirmed', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new ScriptedAdapter();
  adapter.confirmed = false;
  adapter.confirmError = 'lost confirmation';
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n));
  assert.equal(result.ok, true, 'the fill is detected from the balance delta');
  assert.equal(adapter.sendCalls, 1);
  const stored = ledger.getIntent(result.intent.id);
  assert.equal(stored?.status, 'confirmed', 'the intent must not stay stuck at submitted');
  assert.equal(stored?.txSignature, '0xfeed');
  ledger.close();
});

test('a dry run does not consume the idempotency key of the next live trade', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new ScriptedAdapter();
  const executor = makeExecutor(ledger);

  const dry = await executor.execute(adapter, params(1000n), { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.skipped, 'dry-run');
  assert.equal(adapter.sendCalls, 0);

  const live = await executor.execute(adapter, params(1000n));
  assert.equal(live.skipped, undefined, 'the live trade must not be seen as a duplicate');
  assert.equal(live.ok, true);
  assert.equal(adapter.sendCalls, 1);
  ledger.close();
});

test('the duplicate guard covers sells and stays side aware', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new ScriptedAdapter('sell');
  const executor = makeExecutor(ledger);

  const first = await executor.execute(adapter, params(1000n, 'sell'));
  assert.equal(first.ok, true);

  const second = await executor.execute(new ScriptedAdapter('sell'), params(2000n, 'sell'));
  assert.equal(second.skipped, 'duplicate', 'a second sell of the same position is blocked');

  const buy = await executor.execute(new ScriptedAdapter('buy'), params(1000n, 'buy'));
  assert.equal(buy.skipped, undefined, 'a buy is not blocked by an earlier sell');
  ledger.close();
});

test('an intent abandoned by a crashed process is reclaimed', async () => {
  const ledger = new Ledger(':memory:');
  // An intent that was created two hours ago and never finished.
  ledger.upsertIntent({
    id: 'stale-intent',
    idempotencyKey: 'stale-key',
    side: 'buy',
    token: { kind: 'evm', chain: 'bsc', address: TOKEN, nativeSymbol: 'BNB' },
    amount: 1000n,
    slippageBps: 500,
    status: 'created',
    createdAt: Date.now() - 2 * 60 * 60_000,
    attempts: [],
  });
  assert.equal(
    ledger.countOpenIntents('bsc', TOKEN, 10 * 60_000),
    0,
    'a stale row must not count as an open intent',
  );

  const adapter = new ScriptedAdapter();
  const executor = makeExecutor(ledger);
  const result = await executor.execute(adapter, params(1000n));

  assert.equal(ledger.getIntent('stale-intent')?.status, 'failed');
  assert.notEqual(result.skipped, 'policy', 'the stale intent must not block the new trade');
  assert.equal(adapter.sendCalls, 1);
  ledger.close();
});
