/**
 * EVM adapter regressions.
 *
 * The EVM side is driven by a stub provider (there is no chain available in
 * the test environment), so these tests assert the *shape* of what the
 * adapter sends to the node: the nonce sequence, the slippage floor that is
 * encoded into the swap call, the approval steps, and the way a reverted
 * transaction is reported.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AbiCoder,
  Interface,
  Transaction,
  type TransactionReceipt,
} from 'ethers';
import { EvmChainAdapter } from '../chains/evm/evmChain.js';
import type { EvmChainConfig } from '../config.js';
import type { SwapParams } from '../types.js';

const V3_ABI = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];
const ERC20_ABI = [
  'function approve(address spender,uint256 value) returns (bool)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
];
const WETH_ABI = ['function withdraw(uint256 amount) payable'];

const ifaceV3 = new Interface(V3_ABI);
const ifaceErc20 = new Interface(ERC20_ABI);
const ifaceWeth = new Interface(WETH_ABI);
const coder = AbiCoder.defaultAbiCoder();

const SEL = {
  exactInputSingle: ifaceV3.getFunction('exactInputSingle')!.selector,
  allowance: ifaceErc20.getFunction('allowance')!.selector,
  approve: ifaceErc20.getFunction('approve')!.selector,
  withdraw: ifaceWeth.getFunction('withdraw')!.selector,
};

const ROUTER_A = '0x' + '33'.repeat(20);
const ROUTER_B = '0x' + '44'.repeat(20);
const WBNB = '0x' + 'ee'.repeat(20);
const TOKEN = '0x' + '55'.repeat(20);
const PRIVATE_KEY = '0x' + '11'.repeat(32);

interface RecordedCall {
  to?: string;
  data: string;
  value?: bigint;
  from?: string;
  override?: unknown;
}

class StubProvider {
  calls: RecordedCall[] = [];
  broadcasts: { nonce: number; hash: string; to?: string; data: string }[] = [];
  pendingNonce = 0;
  allowanceValue = 0n;
  /** Output per router address. */
  outByRouter: Record<string, bigint> = {};
  defaultOut = 1000n;
  /** Make a simulation that carries `msg.value` fail. */
  failValueSwap = false;
  receiptStatus = 1;

  async call(tx: RecordedCall): Promise<string> {
    this.calls.push({ ...tx });
    const data = tx.data ?? '0x';
    const sel = data.slice(0, 10);
    if (sel === SEL.allowance) return coder.encode(['uint256'], [this.allowanceValue]);
    if (sel === SEL.exactInputSingle) {
      const value = BigInt(tx.value ?? 0n);
      if (this.failValueSwap && value > 0n) throw new Error('execution reverted: not payable');
      const out = this.outByRouter[(tx.to ?? '').toLowerCase()] ?? this.defaultOut;
      return coder.encode(['uint256'], [out]);
    }
    return '0x01';
  }

  async estimateGas(): Promise<bigint> {
    return 200_000n;
  }

  async getFeeData() {
    return { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, gasPrice: 1_000_000_000n };
  }

  async getTransactionCount(): Promise<number> {
    return this.pendingNonce;
  }

  async broadcastTransaction(signed: string): Promise<{ hash: string }> {
    const parsed = Transaction.from(signed);
    const hash = '0x' + (this.broadcasts.length + 1).toString(16).padStart(64, '0');
    this.broadcasts.push({
      nonce: parsed.nonce,
      hash,
      to: parsed.to ?? undefined,
      data: parsed.data ?? '0x',
    });
    return { hash };
  }

  async waitForTransaction(): Promise<TransactionReceipt> {
    return { status: this.receiptStatus } as TransactionReceipt;
  }

  async getBalance(): Promise<bigint> {
    return 0n;
  }

  destroy(): void {
    /* nothing to clean up */
  }
}

function chain(withSecondRouter = false): EvmChainConfig {
  const routers = [{ kind: 'uniswap-v3' as const, address: ROUTER_A, feeTiers: [3000] }];
  if (withSecondRouter) {
    routers.push({ kind: 'uniswap-v3' as const, address: ROUTER_B, feeTiers: [3000] });
  }
  return {
    chainId: 56,
    rpcUrls: ['http://127.0.0.1:1'],
    nativeSymbol: 'BNB',
    nativeDecimals: 18,
    wrappedNative: WBNB,
    routers,
  };
}

function adapter(cfg: EvmChainConfig, provider: StubProvider): EvmChainAdapter {
  return new EvmChainAdapter({ chain: cfg, privateKey: PRIVATE_KEY, provider: provider as never });
}

function buyParams(amount = 1000n): SwapParams {
  return {
    side: 'buy',
    token: { kind: 'evm', chain: 'bsc', address: TOKEN, nativeSymbol: 'BNB' },
    amount,
    slippageBps: 500,
    deadlineTs: Date.now() + 120_000,
  };
}

function sellParams(amount = 1000n): SwapParams {
  return { ...buyParams(amount), side: 'sell' };
}

test('every simulation carries the wallet as the sender', async () => {
  const provider = new StubProvider();
  const evm = adapter(chain(), provider);
  await evm.quote(buyParams());
  assert.ok(provider.calls.length > 0);
  for (const c of provider.calls) {
    assert.equal(c.from, evm.walletAddress(), 'the router must see the wallet as the sender');
  }
});

test('the quote keeps the router with the best simulated output', async () => {
  const provider = new StubProvider();
  provider.outByRouter[ROUTER_A.toLowerCase()] = 1000n;
  provider.outByRouter[ROUTER_B.toLowerCase()] = 5000n;
  const evm = adapter(chain(true), provider);

  const quote = await evm.quote(buyParams());
  assert.equal(quote.expectedOut, 5000n);
  assert.equal((quote.route as { candidate: { router: { address: string } } }).candidate.router.address, ROUTER_B);
});

test('a sell encodes a slippage floor instead of a zero minimum', async () => {
  const provider = new StubProvider();
  provider.defaultOut = 1000n;
  const evm = adapter(chain(), provider);
  const params = sellParams();

  const quote = await evm.quote(params);
  assert.equal(quote.minOut, 950n, 'the minimum proceeds must be protected by the slippage');

  const plan = await evm.buildPlan(params, quote);
  const swap = plan.find((s) => s.kind === 'evm-call' && s.label.startsWith('sell'));
  assert.ok(swap, 'the sell plan must contain the swap');
  const decoded = ifaceV3.decodeFunctionData('exactInputSingle', (swap as { data: string }).data);
  const minOut = (decoded[0] as unknown as { amountOutMinimum: bigint }).amountOutMinimum;
  assert.equal(minOut, 950n, 'the swap must carry the slippage floor, not zero');
});

test('a sell plan approves the router and unwraps exactly the guaranteed minimum', async () => {
  const provider = new StubProvider();
  provider.allowanceValue = 0n;
  const evm = adapter(chain(), provider);
  const params = sellParams();

  const quote = await evm.quote(params);
  const plan = await evm.buildPlan(params, quote);

  const approve = plan.find((s) => s.kind === 'evm-call' && s.label.startsWith('approve'));
  assert.ok(approve, 'the approval must be part of the plan');
  assert.equal((approve as { data: string }).data.slice(0, 10), SEL.approve);

  const unwrap = plan.find((s) => s.kind === 'evm-call' && s.label === 'unwrap to native');
  assert.ok(unwrap, 'a V3 sell must unwrap the wrapper');
  const withdraw = ifaceWeth.decodeFunctionData('withdraw', (unwrap as { data: string }).data);
  assert.equal(withdraw[0] as bigint, quote.minOut, 'the unwrap must not exceed the guaranteed amount');
});

test('a buy falls back to wrap + approve + swap when the direct swap is not payable', async () => {
  const provider = new StubProvider();
  provider.failValueSwap = true;
  const evm = adapter(chain(), provider);
  const params = buyParams();

  const quote = await evm.quote(params);
  const plan = await evm.buildPlan(params, quote);

  assert.equal(plan.length, 3, 'the fallback plan wraps, approves and swaps');
  assert.equal(plan[0]?.kind === 'evm-call' ? plan[0].label : '', 'wrap native');
  assert.equal(plan[1]?.kind === 'evm-call' ? plan[1].label : '', 'approve uniswap-v3 router for wrapped native');
  const swap = plan[2];
  assert.equal(swap?.kind === 'evm-call' ? swap.value : 0n, 0n, 'the wrapped input is paid as an ERC-20');
});

test('a reverted transaction is reported as not confirmed', async () => {
  const provider = new StubProvider();
  provider.receiptStatus = 0;
  const evm = adapter(chain(), provider);

  const outcome = await evm.waitForConfirmation(
    { signature: '0xdead', signatures: ['0xdead'], feePaid: 0n },
    1_000,
  );
  assert.equal(outcome.confirmed, false);
  assert.match(outcome.error ?? '', /reverted/i);
});

test('a plan is broadcast with a gapless nonce sequence', async () => {
  const provider = new StubProvider();
  provider.pendingNonce = 7;
  const evm = adapter(chain(), provider);

  const step = {
    chain: 'evm' as const,
    kind: 'evm-call' as const,
    label: 'step',
    to: ROUTER_A,
    data: '0x',
    value: 0n,
  };
  await evm.send([step, step, step], Date.now() + 60_000);

  assert.equal(provider.broadcasts.length, 3);
  assert.deepEqual(
    provider.broadcasts.map((b) => b.nonce),
    [7, 8, 9],
    'the nonce sequence must not contain a hole',
  );
});

test('an expired intent is not broadcast', async () => {
  const provider = new StubProvider();
  const evm = adapter(chain(), provider);

  await assert.rejects(
    evm.send(
      [
        {
          chain: 'evm',
          kind: 'evm-call',
          label: 'step',
          to: ROUTER_A,
          data: '0x',
          value: 0n,
        },
      ],
      Date.now() - 1_000,
    ),
    /deadline/i,
  );
  assert.equal(provider.broadcasts.length, 0, 'an expired intent must never reach the chain');
});

test('prepare approves the router for a live sell and stays silent in dry-run', async () => {
  const provider = new StubProvider();
  provider.allowanceValue = 0n;
  const evm = adapter(chain(), provider);

  await evm.prepare(sellParams());
  assert.equal(provider.broadcasts.length, 1, 'the approval must be broadcast in live mode');
  assert.equal(provider.broadcasts[0]?.data.slice(0, 10), SEL.approve);

  await evm.prepare({ ...sellParams(), dryRun: true });
  assert.equal(provider.broadcasts.length, 1, 'a dry run must never broadcast');
});
