/**
 * EVM adapter.
 *
 * Quotes are produced by *simulating the router call itself* with `eth_call`
 * rather than by trusting an off-chain quote API. That means:
 *   - the quoted amount is exactly what the router would return right now,
 *   - no third-party quote service is a required dependency,
 *   - pool selection (fee tier / router) is a real comparison of simulated
 *     outputs instead of a heuristic.
 *
 * Router families supported: Uniswap-V3 ABI family (Uniswap V3, PancakeSwap
 * V3, Trader Joe V2.1, ...) and Uniswap-V2 ABI family.
 */
import {
  JsonRpcProvider,
  FallbackProvider,
  Wallet,
  Interface,
  Network,
  getAddress,
  parseUnits,
  type TransactionRequest,
  type Provider,
} from 'ethers';
import type { ChainAdapter, ConfirmOutcome, SendReceipt, TxPlan } from '../adapter.js';
import type { EvmChainConfig, EvmRouterConfig } from '../../config.js';
import type { Quote, SwapParams } from '../../types.js';
import { applySlippageFloor, formatUnits } from '../../util/decimal.js';

const V3_ABI = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];
const V2_ABI = [
  'function swapExactETHForTokens(uint amountOutMin,address[] path,address to,uint deadline) payable returns (uint[] amounts)',
  'function swapExactTokensForETH(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline) returns (uint[] amounts)',
  'function swapExactTokensForTokens(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline) returns (uint[] amounts)',
];
const ERC20_ABI = [
  'function approve(address spender,uint256 value) returns (bool)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
];
const WETH_ABI = ['function withdraw(uint256 amount) payable'];
const WETH_DEPOSIT_ABI = ['function deposit() payable'];

export interface EvmAdapterOptions {
  chain: EvmChainConfig;
  /** Raw private key (hex, with or without 0x). */
  privateKey: string;
  /** Hard cap for `maxFeePerGas`, in gwei (decimal string). */
  maxFeeGwei?: string;
  /** Multiplier applied to the network base fee when building maxFeePerGas. */
  gasMultiplier?: number;
  /** EIP-1559 priority fee in gwei (decimal string). */
  priorityFeeGwei?: string;
}

interface Candidate {
  router: EvmRouterConfig;
  feeTier?: number;
  outAmount: bigint;
  kind: 'v3' | 'v2';
}

export class EvmChainAdapter implements ChainAdapter {
  readonly kind = 'evm' as const;
  readonly chainKey: string;
  readonly nativeSymbol: string;
  readonly nativeDecimals: number;

  private provider: Provider;
  private wallet: Wallet;
  private chain: EvmChainConfig;
  private wrappedNative: string;
  private nonceOffset = 0;
  private readonly maxFeeCapWei: bigint | undefined;
  private readonly gasMultiplier: number;
  private readonly priorityFeeWei: bigint | undefined;
  private readonly ifaceV3 = new Interface(V3_ABI);
  private readonly ifaceV2 = new Interface(V2_ABI);
  private readonly ifaceErc20 = new Interface(ERC20_ABI);
  private readonly ifaceWeth = new Interface(WETH_ABI);
  private readonly ifaceDeposit = new Interface(WETH_DEPOSIT_ABI);

  constructor(opts: EvmAdapterOptions) {
    this.chain = opts.chain;
    this.chainKey = opts.chain.chainId.toString();
    this.nativeSymbol = opts.chain.nativeSymbol;
    this.nativeDecimals = opts.chain.nativeDecimals;
    this.wrappedNative = getAddress(opts.chain.wrappedNative);
    this.maxFeeCapWei = opts.maxFeeGwei ? parseUnits(opts.maxFeeGwei, 'gwei') : undefined;
    this.gasMultiplier = opts.gasMultiplier && opts.gasMultiplier > 0 ? opts.gasMultiplier : 1;
    this.priorityFeeWei = opts.priorityFeeGwei ? parseUnits(opts.priorityFeeGwei, 'gwei') : undefined;

    const network = new Network(opts.chain.nativeSymbol + ' chain', opts.chain.chainId);
    const providers = opts.chain.rpcUrls.map(
      (url) => new JsonRpcProvider(url, network, { staticNetwork: network, batchMaxCount: 1 }),
    );
    this.provider =
      providers.length === 1
        ? providers[0]
        : new FallbackProvider(providers, 1, { cacheTimeout: -1 });

    this.wallet = new Wallet(normalizePrivateKey(opts.privateKey), this.provider);
  }

  walletAddress(): string {
    return this.wallet.address;
  }

  async nativeBalance(): Promise<bigint> {
    return this.provider.getBalance(this.wallet.address);
  }

  async tokenBalance(tokenAddress: string): Promise<bigint> {
    const data = this.ifaceErc20.encodeFunctionData('balanceOf', [this.wallet.address]);
    const res = await this.provider.call({ to: getAddress(tokenAddress), data });
    const [balance] = this.ifaceErc20.decodeFunctionResult('balanceOf', res);
    return BigInt(balance);
  }

  /* ---------------------------------------------------------------- */
  /* Quoting                                                           */
  /* ---------------------------------------------------------------- */

  async quote(params: SwapParams): Promise<Quote> {
    const t0 = Date.now();
    const candidates = await this.findBestCandidate(params);
    if (!candidates.length) {
      throw new Error(
        `no routable pool for ${params.token.address} on ${this.chain.nativeSymbol} chain ` +
          `(tried ${this.chain.routers.length} router(s))`,
      );
    }
    const best = candidates[0];
    const fee = await this.estimateFee(params, best);
    const minOut =
      params.side === 'buy'
        ? applySlippageFloor(best.outAmount, params.slippageBps)
        : best.outAmount;

    return {
      venue: best.kind === 'v3' ? 'uniswap-v3' : 'uniswap-v2',
      chain: params.token.chain,
      quoteAmount: params.amount,
      expectedOut: best.outAmount,
      minOut,
      feeAmount: fee,
      feeBps: 0,
      priceImpactBps: undefined,
      route: { candidate: best, deadline: params.deadlineTs ?? Date.now() + 120_000 },
      quoteLatencyMs: Date.now() - t0,
    };
  }

  /** Simulate every router/fee-tier combination and keep the best output. */
  private async findBestCandidate(params: SwapParams): Promise<Candidate[]> {
    const tokenIn =
      params.side === 'buy' ? this.wrappedNative : getAddress(params.token.address);
    const tokenOut =
      params.side === 'buy' ? getAddress(params.token.address) : this.wrappedNative;

    const sims: Promise<Candidate[]>[] = [];
    for (const router of this.chain.routers) {
      if (router.kind === 'uniswap-v3') {
        const tiers = router.feeTiers?.length ? router.feeTiers : [3000];
        sims.push(
          (async () => {
            const rows: (Candidate | null)[] = await Promise.all(
              tiers.map(async (feeTier): Promise<Candidate | null> => {
                const out = await this.simulateV3(router, tokenIn, tokenOut, feeTier, params);
                return out === null
                  ? null
                  : { router, feeTier, outAmount: out, kind: 'v3' as const };
              }),
            );
            return rows.filter((r): r is Candidate => r !== null);
          })(),
        );
      } else {
        sims.push(
          this.simulateV2(router, tokenIn, tokenOut, params).then((out): Candidate[] =>
            out === null ? [] : [{ router, outAmount: out, kind: 'v2' as const }],
          ),
        );
      }
    }
    const settled = await Promise.allSettled(sims);
    const all: Candidate[] = [];
    for (const s of settled) if (s.status === 'fulfilled') all.push(...s.value);
    return all.sort((a, b) => (b.outAmount > a.outAmount ? 1 : b.outAmount < a.outAmount ? -1 : 0));
  }

  private async simulateV3(
    router: EvmRouterConfig,
    tokenIn: string,
    tokenOut: string,
    feeTier: number,
    params: SwapParams,
  ): Promise<bigint | null> {
    const deadline = BigInt(Math.floor((params.deadlineTs ?? Date.now() + 120_000) / 1000));
    const data = this.ifaceV3.encodeFunctionData('exactInputSingle', [
      {
        tokenIn,
        tokenOut,
        fee: feeTier,
        recipient: this.wallet.address,
        deadline,
        amountIn: params.amount,
        amountOutMinimum: 0n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    const value = params.side === 'buy' ? params.amount : 0n;
    try {
      const raw = await this.provider.call({ to: getAddress(router.address), data, value });
      const [out] = this.ifaceV3.decodeFunctionResult('exactInputSingle', raw);
      return BigInt(out);
    } catch {
      return null;
    }
  }

  private async simulateV2(
    router: EvmRouterConfig,
    tokenIn: string,
    tokenOut: string,
    params: SwapParams,
  ): Promise<bigint | null> {
    const deadline = BigInt(Math.floor((params.deadlineTs ?? Date.now() + 120_000) / 1000));
    const path = [tokenIn, tokenOut];
    let data: string;
    if (params.side === 'buy') {
      data = this.ifaceV2.encodeFunctionData('swapExactETHForTokens', [0n, path, this.wallet.address, deadline]);
    } else {
      data = this.ifaceV2.encodeFunctionData('swapExactTokensForETH', [
        params.amount,
        0n,
        path,
        this.wallet.address,
        deadline,
      ]);
    }
    const value = params.side === 'buy' ? params.amount : 0n;
    try {
      const raw = await this.provider.call({ to: getAddress(router.address), data, value });
      const decoded = this.ifaceV2.decodeFunctionResult(
        params.side === 'buy' ? 'swapExactETHForTokens' : 'swapExactTokensForETH',
        raw,
      );
      const amounts = decoded[0] as bigint[];
      return BigInt(amounts[amounts.length - 1]);
    } catch {
      return null;
    }
  }

  private async estimateFee(params: SwapParams, candidate: Candidate): Promise<bigint> {
    try {
      const { data, value } = this.buildSwapCall(params, candidate, 0n);
      const gasLimit = await this.provider.estimateGas({
        to: getAddress(candidate.router.address),
        data,
        value,
        from: this.wallet.address,
      });
      const feeData = await this.provider.getFeeData();
      const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
      return BigInt(gasLimit) * gasPrice;
    } catch {
      return 0n;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Plan building                                                     */
  /* ---------------------------------------------------------------- */

  async buildPlan(params: SwapParams, quote: Quote): Promise<TxPlan[]> {
    const route = quote.route as { candidate: Candidate; deadline: number };
    const candidate = route.candidate;
    const deadlineTs = route.deadline ?? Date.now() + 120_000;

    if (params.side === 'buy') {
      const { data, value } = this.buildSwapCall(params, candidate, quote.minOut, deadlineTs);
      const plan: TxPlan[] = [
        {
          chain: 'evm',
          kind: 'evm-call',
          label: `buy ${params.token.address} via ${candidate.router.kind}`,
          to: getAddress(candidate.router.address),
          data,
          value,
        },
      ];
      // Some V3 deployments reject `msg.value` with a WETH input; fall back to
      // an explicit wrap + swap.
      const ok = await this.simulatePlan(plan[0], params);
      if (!ok) {
        plan.length = 0;
        plan.push({
          chain: 'evm',
          kind: 'evm-call',
          label: 'wrap native',
          to: this.wrappedNative,
          data: this.ifaceDeposit.encodeFunctionData('deposit'),
          value: params.amount,
        });
        const { data: swapData, value: swapValue } = this.buildSwapCall(
          params,
          candidate,
          quote.minOut,
          deadlineTs,
          0n,
          candidate.kind === 'v2',
        );
        plan.push({
          chain: 'evm',
          kind: 'evm-call',
          label: 'buy',
          to: getAddress(candidate.router.address),
          data: swapData,
          value: swapValue,
        });
      }
      return plan;
    }

    // Sell: approve (if needed) -> swap -> unwrap wrapper to native.
    const plan: TxPlan[] = [];
    const tokenAddress = getAddress(params.token.address);
    const allowance = await this.currentAllowance(tokenAddress, candidate.router.address);
    if (allowance < params.amount) {
      plan.push({
        chain: 'evm',
        kind: 'evm-call',
        label: `approve ${candidate.router.kind} router`,
        to: tokenAddress,
        data: this.ifaceErc20.encodeFunctionData('approve', [candidate.router.address, params.amount]),
        value: 0n,
      });
    }
    const { data, value } = this.buildSwapCall(params, candidate, 0n, deadlineTs);
    plan.push({
      chain: 'evm',
      kind: 'evm-call',
      label: `sell ${tokenAddress}`,
      to: getAddress(candidate.router.address),
      data,
      value,
    });
    if (candidate.kind === 'v3') {
      // V3 returns the wrapped token; unwrap it back to native.
      plan.push({
        chain: 'evm',
        kind: 'evm-call',
        label: 'unwrap to native',
        to: this.wrappedNative,
        data: this.ifaceWeth.encodeFunctionData('withdraw', [quote.minOut]),
        value: 0n,
      });
    }
    return plan;
  }

  private buildSwapCall(
    params: SwapParams,
    candidate: Candidate,
    minOut: bigint,
    deadlineTs?: number,
    valueOverride?: bigint,
    wrappedInput = false,
  ): { data: string; value: bigint } {
    const deadline = BigInt(Math.floor((deadlineTs ?? Date.now() + 120_000) / 1000));
    const tokenIn =
      params.side === 'buy' ? this.wrappedNative : getAddress(params.token.address);
    const tokenOut =
      params.side === 'buy' ? getAddress(params.token.address) : this.wrappedNative;

    if (candidate.kind === 'v3') {
      const data = this.ifaceV3.encodeFunctionData('exactInputSingle', [
        {
          tokenIn,
          tokenOut,
          fee: candidate.feeTier ?? 3000,
          recipient: this.wallet.address,
          deadline,
          amountIn: params.amount,
          amountOutMinimum: minOut,
          sqrtPriceLimitX96: 0n,
        },
      ]);
      return { data, value: valueOverride ?? (params.side === 'buy' ? params.amount : 0n) };
    }

    const path = [tokenIn, tokenOut];
    if (params.side === 'buy') {
      // `wrappedInput` means native was already wrapped in a previous plan
      // step, so the router must be called with an ERC20 input instead of
      // `msg.value`.
      if (wrappedInput) {
        return {
          data: this.ifaceV2.encodeFunctionData('swapExactTokensForTokens', [
            params.amount,
            minOut,
            path,
            this.wallet.address,
            deadline,
          ]),
          value: 0n,
        };
      }
      return {
        data: this.ifaceV2.encodeFunctionData('swapExactETHForTokens', [
          minOut,
          path,
          this.wallet.address,
          deadline,
        ]),
        value: valueOverride ?? params.amount,
      };
    }
    return {
      data: this.ifaceV2.encodeFunctionData('swapExactTokensForETH', [
        params.amount,
        minOut,
        path,
        this.wallet.address,
        deadline,
      ]),
      value: 0n,
    };
  }

  private async simulatePlan(plan: TxPlan, params: SwapParams): Promise<boolean> {
    if (plan.kind !== 'evm-call') return true;
    try {
      await this.provider.call({
        to: plan.to,
        data: plan.data,
        value: plan.value,
        from: this.wallet.address,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async currentAllowance(token: string, spender: string): Promise<bigint> {
    try {
      const data = this.ifaceErc20.encodeFunctionData('allowance', [this.wallet.address, spender]);
      const res = await this.provider.call({ to: getAddress(token), data });
      const [value] = this.ifaceErc20.decodeFunctionResult('allowance', res);
      return BigInt(value);
    } catch {
      return 0n;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Sending                                                           */
  /* ---------------------------------------------------------------- */

  async send(plan: TxPlan[], deadlineTs?: number): Promise<SendReceipt> {
    const signatures: string[] = [];
    let feePaid = 0n;
    let nonce = await this.provider.getTransactionCount(this.wallet.address, 'pending');
    nonce += this.nonceOffset;

    for (const step of plan) {
      if (step.kind !== 'evm-call') throw new Error('unexpected non-EVM plan step');
      const gasLimit = await this.provider.estimateGas({
        to: step.to,
        data: step.data,
        value: step.value,
        from: this.wallet.address,
      });
      const fees = await this.buildFees();
      const gasLimitWei = (BigInt(gasLimit) * 120n) / 100n;
      const tx: TransactionRequest = {
        chainId: this.chain.chainId,
        to: step.to,
        data: step.data,
        value: step.value,
        nonce: nonce++,
        gasLimit: gasLimitWei,
        ...fees,
      };
      const signed = await this.wallet.signTransaction(tx);
      const resp = await this.provider.broadcastTransaction(signed);
      const hash = resp.hash;
      signatures.push(hash);
      const effectiveGasPrice = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
      feePaid += effectiveGasPrice * gasLimitWei;
      this.nonceOffset += 1;
      if (deadlineTs && Date.now() > deadlineTs) {
        throw new Error('intent deadline passed while broadcasting');
      }
    }
    return { signature: signatures[signatures.length - 1] ?? '', signatures, feePaid };
  }

  /**
   * Builds the EIP-1559 fee triple (falling back to legacy `gasPrice`).
   *
   * - `maxFeePerGas` = baseFee * multiplier, clamped by the optional cap.
   * - `maxPriorityFeePerGas` = configured priority fee, or the node's value.
   */
  private async buildFees(): Promise<{
    maxFeePerGas?: bigint;
    maxPriorityFeePerGas?: bigint;
    gasPrice?: bigint;
  }> {
    const feeData = await this.provider.getFeeData();
    const baseFee = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
    const scaled = (baseFee * BigInt(Math.round(this.gasMultiplier * 1000))) / 1000n;
    let maxFee = scaled > 0n ? scaled : baseFee;
    if (this.maxFeeCapWei !== undefined && maxFee > this.maxFeeCapWei) {
      maxFee = this.maxFeeCapWei;
    }
    if (feeData.maxFeePerGas && feeData.maxPriorityFeePerGas !== null) {
      const priority = this.priorityFeeWei ?? feeData.maxPriorityFeePerGas;
      // maxFeePerGas must stay >= maxPriorityFeePerGas or the node rejects it.
      if (maxFee < priority) maxFee = priority;
      return { maxFeePerGas: maxFee, maxPriorityFeePerGas: priority };
    }
    if (feeData.gasPrice) return { gasPrice: feeData.gasPrice };
    return { maxFeePerGas: maxFee };
  }

  async waitForConfirmation(receipt: SendReceipt, timeoutMs: number): Promise<ConfirmOutcome> {
    const last = receipt.signatures[receipt.signatures.length - 1];
    if (!last) return { confirmed: false, signature: '', error: 'no signature' };
    try {
      const res = await this.provider.waitForTransaction(last, 1, timeoutMs);
      if (!res) return { confirmed: false, signature: last, error: 'timeout waiting for receipt' };
      if (res.status !== 1) {
        return { confirmed: false, signature: last, error: `transaction reverted (status ${res.status})` };
      }
      return { confirmed: true, signature: last };
    } catch (err) {
      return { confirmed: false, signature: last, error: (err as Error).message };
    }
  }

  /** Human readable summary used by the CLI. */
  describeBalance(): string {
    return `${formatUnits(0n, this.nativeDecimals)} ${this.nativeSymbol}`;
  }

  close(): void {
    try {
      this.provider.destroy();
    } catch {
      /* ignore */
    }
  }
}

function normalizePrivateKey(pk: string): string {
  const trimmed = pk.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error('EVM private key must be 32-byte hex');
  }
  return trimmed.startsWith('0x') ? trimmed : '0x' + trimmed;
}
