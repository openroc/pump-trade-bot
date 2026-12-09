import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Executor } from '../engine/executor.js';
import { Ledger } from '../db.js';
import { Logger } from '../logger.js';
import type { ChainAdapter, ConfirmOutcome, SendReceipt, TxPlan } from '../chains/adapter.js';
import type { Quote, SwapParams } from '../types.js';

const TOKEN = '0x1111111111111111111111111111111111111111';

type Behaviour = 'ok' | 'fail-before-land' | 'land-then-fail';

class FakeAdapter implements ChainAdapter {
  readonly kind = 'evm' as const;
  readonly chainKey = 'bsc';
  readonly nativeSymbol = 'BNB';
  readonly nativeDecimals = 18;

  balance = 0n;
  sendCalls = 0;
  quoteCalls = 0;

  constructor(private behaviour: Behaviour) {}

  walletAddress(): string {
    return '0x' + '11'.repeat(20);
  }
  async nativeBalance(): Promise<bigint> {
    return 0n;
  }
  async tokenBalance(): Promise<bigint> {
    return this.balance;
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
    if (this.behaviour === 'fail-before-land') throw new Error('rpc unavailable');
    if (this.behaviour === 'land-then-fail') {
      // The transaction landed, but the client never saw the confirmation.
      this.balance += 1000n;
      throw new Error('connection reset after broadcast');
    }
    this.balance += 1000n;
    return { signature: '0xfeed', signatures: ['0xfeed'], feePaid: 1n };
  }
  async waitForConfirmation(receipt: SendReceipt): Promise<ConfirmOutcome> {
    return { confirmed: true, signature: receipt.signature };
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

function params(amount: bigint): SwapParams {
  return {
    side: 'buy',
    token: { kind: 'evm', chain: 'bsc', address: TOKEN, nativeSymbol: 'BNB' },
    amount,
    slippageBps: 500,
  };
}

test('a successful trade is executed once and recorded', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('ok');
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n));
  assert.equal(result.ok, true);
  assert.equal(adapter.sendCalls, 1);
  assert.equal(result.receivedAmount, 1000n);
  assert.equal(ledger.hasRecentBuy('bsc', TOKEN, 60_000), true);
  ledger.close();
});

test('the same trade twice is not executed twice', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('ok');
  const executor = makeExecutor(ledger);

  const first = await executor.execute(adapter, params(1000n));
  assert.equal(first.ok, true);

  const second = await executor.execute(adapter, params(1000n));
  assert.equal(second.skipped, 'duplicate');
  assert.equal(second.ok, false);
  assert.equal(adapter.sendCalls, 1, 'the second identical trade must not be broadcast');
  ledger.close();
});

test('a different amount for the same token inside the window is blocked as a duplicate', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('ok');
  const executor = makeExecutor(ledger);

  await executor.execute(adapter, params(1000n));
  const second = await executor.execute(adapter, params(2000n));
  assert.equal(second.skipped, 'duplicate');
  assert.equal(adapter.sendCalls, 1);
  ledger.close();
});

test('the duplicate guard can be overridden with force', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('ok');
  const executor = makeExecutor(ledger);

  await executor.execute(adapter, params(1000n));
  const forced = await executor.execute(adapter, params(2000n), { force: true });
  assert.notEqual(forced.skipped, 'duplicate');
  assert.equal(adapter.sendCalls, 2);
  ledger.close();
});

test('a trade that landed but whose confirmation was lost is never re-broadcast', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('land-then-fail');
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n));
  assert.equal(result.ok, true, 'the fill must be detected from the balance delta');
  assert.equal(adapter.sendCalls, 1, 'a landed trade must not be bought a second time');
  assert.equal(ledger.hasRecentBuy('bsc', TOKEN, 60_000), true);
  ledger.close();
});

test('a trade that never landed is retried up to maxAttempts', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('fail-before-land');
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n));
  assert.equal(result.ok, false);
  assert.equal(adapter.sendCalls, 3, 'each attempt is retried until maxAttempts');
  assert.equal(ledger.hasRecentBuy('bsc', TOKEN, 60_000), false, 'nothing landed, so nothing is recorded');
  ledger.close();
});

test('dry-run never broadcasts', async () => {
  const ledger = new Ledger(':memory:');
  const adapter = new FakeAdapter('ok');
  const executor = makeExecutor(ledger);

  const result = await executor.execute(adapter, params(1000n), { dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, 'dry-run');
  assert.equal(adapter.sendCalls, 0);
  ledger.close();
});

test('the idempotency key is stable inside a window and changes across windows', () => {
  const p = params(1000n);
  const t0 = 1_000_000;
  const a = Executor.idempotencyKey(p, 60_000, t0);
  const b = Executor.idempotencyKey(p, 60_000, t0 + 1_000);
  const c = Executor.idempotencyKey(p, 60_000, t0 + 120_000);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('different tokens and sides get different idempotency keys', () => {
  const p = params(1000n);
  const other = { ...p, token: { ...p.token, address: '0x2222222222222222222222222222222222222222' } };
  const sell = { ...p, side: 'sell' as const };
  const base = Executor.idempotencyKey(p, 60_000, 1_000_000);
  assert.notEqual(base, Executor.idempotencyKey(other, 60_000, 1_000_000));
  assert.notEqual(base, Executor.idempotencyKey(sell, 60_000, 1_000_000));
});
