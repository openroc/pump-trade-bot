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
 *
 * Safety rules that this module enforces:
 *   - every simulation carries `from: wallet`, otherwise the router sees a
 *     zero-address sender that owns no tokens and the quote is meaningless,
 *   - a sell is always priced with a slippage floor (`minOut`), never with a
 *     zero minimum,
 *   - a plan is simulated before it is broadcast, and the ERC-20 approval
 *     that a wrapped-native route needs is part of the plan,
 *   - nonces are handed out sequentially; the chain's pending nonce is never
 *     skipped, so a transaction can never end up in a nonce hole.
 */
import {
  JsonRpcProvider,
  FallbackProvider,
  Wallet,
  Interface,
  Network,
  getAddress,
  parseUnits,
  toBeHex,
  keccak256,
  AbiCoder,
  type TransactionRequest,
  type Provider,
} from 'ethers';
import type { ChainAdapter, ConfirmOutcome, SendReceipt, TxPlan } from '../adapter.js';
import type { EvmChainConfig, EvmRouterConfig } from '../../config.js';
import type { Quote, SwapParams } from '../../types.js';
import { applySlippageFloor, bpsOf, formatUnits } from '../../util/decimal.js';

const V3_ABI = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];
const V2_ABI = [
  'function swapExactETHForTokens(uint amountOutMin,address[] path,address to,uint deadline) payable returns (uint[] amounts)',
  'function swapExactTokensForETH(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline) returns (uint[] amounts)',
  'function swapExactTokensForTokens(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline) returns (uint[] amounts)',
  'function getAmountsOut(uint amountIn,address[] path) view returns (uint[] amounts)',
];
const ERC20_ABI = [
  'function approve(address spender,uint256 value) returns (bool)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
];
const WETH_ABI = ['function withdraw(uint256 amount) payable'];
const WETH_DEPOSIT_ABI = ['function deposit() payable'];

/** Storage slots that may hold the `allowances` mapping of an ERC-20. */
const ALLOWANCE_SLOTS = [1, 0, 2, 3, 4];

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
  /** Inject a provider (used by the tests). */
  provider?: Provider;
}

interface Candidate {
  router: EvmRouterConfig;
  feeTier?: number;
  outAmount: bigint;
  kind: 'v3' | 'v2';
  /**
   * True when the router only accepts an ERC-20 input (the native token has to
   * be wrapped and approved first).
   */
  wrappedInput: boolean;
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
  /** Highest nonce this adapter has handed out (keeps the sequence gapless). */
  private reservedNonce = 0;
  private readonly maxFeeCapWei: bigint | undefined;
  private readonly gasMultiplier: number;
  private readonly priorityFeeWei: bigint | undefined;
  private readonly ifaceV3 = new Interface(V3_ABI);
  private readonly ifaceV2 = new Interface(V2_ABI);
  private readonly ifaceErc20 = new Interface(ERC20_ABI);
  private readonly ifaceWeth = new Interface(WETH_ABI);
  private readonly ifaceDeposit = new Interface(WETH_DEPOSIT_ABI);
  private readonly coder = AbiCoder.defaultAbiCoder();

  constructor(opts: EvmAdapterOptions) {
    this.chain = opts.chain;
    this.chainKey = opts.chain.chainId.toString();
    this.nativeSymbol = opts.chain.nativeSymbol;
    this.nativeDecimals = opts.chain.nativeDecimals;
    this.wrappedNative = getAddress(opts.chain.wrappedNative);
    this.maxFeeCapWei = opts.maxFeeGwei ? parseUnits(opts.maxFeeGwei, 'gwei') : undefined;
    this.gasMultiplier = opts.gasMultiplier && opts.gasMultiplier > 0 ? opts.gasMultiplier : 1;
    this.priorityFeeWei = opts.priorityFeeGwei ? parseUnits(opts.priorityFeeGwei, 'gwei') : undefined;

    if (opts.provider) {
      this.provider = opts.provider;
    } else {
      const network = new Network(opts.chain.nativeSymbol + ' chain', opts.chain.chainId);
      const providers = opts.chain.rpcUrls.map(
        (url) => new JsonRpcProvider(url, network, { staticNetwork: network, batchMaxCount: 1 }),
      );
      this.provider =
        providers.length === 1
          ? providers[0]
          : new FallbackProvider(providers, 1, { cacheTimeout: -1 });
    }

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
    const res = await this.provider.call({
      to: getAddress(tokenAddress),
      data,
      from: this.wallet.address,
    });
    const [balance] = this.ifaceErc20.decodeFunctionResult('balanceOf', res);
    return BigInt(balance);
  }

  /** Decimals of an ERC-20 (18 when the token does not implement it). */
  async tokenDecimals(tokenAddress: string): Promise<number> {
    try {
      const data = this.ifaceErc20.encodeFunctionData('decimals');
      const res = await this.provider.call({
        to: getAddress(tokenAddress),
        data,
        from: this.wallet.address,
      });
      const [decimals] = this.ifaceErc20.decodeFunctionResult('decimals', res);
      return Number(decimals);
    } catch {
      return 18;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Preparation (ERC-20 approvals)                                   */
  /* ---------------------------------------------------------------- */

  /**
   * A sell cannot be priced by the router before the router is allowed to
   * pull the tokens. In live mode the approval is broadcast here; in dry-run
   * mode nothing is broadcast and the quote falls back to a state override
   * (see `callWithAllowance`).
   */
  async prepare(params: SwapParams): Promise<void> {
    if (params.side !== 'sell') return;
    if (params.dryRun) return;
    const token = getAddress(params.token.address);
    for (const router of this.chain.routers) {
      const spender = getAddress(router.address);
      const allowance = await this.currentAllowance(token, spender);
      if (allowance >= params.amount) continue;
      const data = this.ifaceErc20.encodeFunctionData('approve', [spender, params.amount]);
      const receipt = await this.broadcastOne({
        chain: 'evm',
        kind: 'evm-call',
        label: `approve ${router.kind} router`,
        to: token,
        data,
        value: 0n,
      });
      if (!receipt) throw new Error(`failed to approve ${spender} for the sell`);
    }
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
          `(tried ${this.chain.routers.length} router(s); the token balance, the router ` +
          `allowance or the liquidity may be insufficient)`,
      );
    }
    const best = candidates[0];
    const fee = await this.estimateFee(params, best);
    // Both sides are protected by the slippage floor: for a buy it is the
    // minimum token amount out, for a sell the minimum native proceeds.
    const minOut = applySlippageFloor(best.outAmount, params.slippageBps);

    return {
      venue: best.kind === 'v3' ? 'uniswap-v3' : 'uniswap-v2',
      chain: params.token.chain,
      quoteAmount: params.amount,
      expectedOut: best.outAmount,
      minOut,
      feeAmount: fee,
      feeBps: bpsOf(fee, params.side === 'buy' ? params.amount : best.outAmount),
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
                const out = await this.simulateCandidate(router, tokenIn, tokenOut, feeTier, params);
                return out === null
                  ? null
                  : { router, feeTier, outAmount: out.outAmount, kind: 'v3' as const, wrappedInput: out.wrappedInput };
              }),
            );
            return rows.filter((r): r is Candidate => r !== null);
          })(),
        );
      } else {
        sims.push(
          this.simulateCandidate(router, tokenIn, tokenOut, undefined, params).then(
            (out): Candidate[] =>
              out === null
                ? []
                : [{ router, outAmount: out.outAmount, kind: 'v2' as const, wrappedInput: out.wrappedInput }],
          ),
        );
      }
    }
    const settled = await Promise.allSettled(sims);
    const all: Candidate[] = [];
    for (const s of settled) if (s.status === 'fulfilled') all.push(...s.value);
    return all.sort((a, b) => (b.outAmount > a.outAmount ? 1 : b.outAmount < a.outAmount ? -1 : 0));
  }

  /**
   * Price one router.
   *
   * A buy is first simulated with `msg.value` (the cheap path). When the
   * router refuses that — some V3 routers do not accept a native input — the
   * wrapped path is simulated instead: the native token is wrapped and
   * approved, and the router is called with an ERC-20 input.
   */
  private async simulateCandidate(
    router: EvmRouterConfig,
    tokenIn: string,
    tokenOut: string,
    feeTier: number | undefined,
    params: SwapParams,
  ): Promise<{ outAmount: bigint; wrappedInput: boolean } | null> {
    const direct = await this.simulateRouter(router, tokenIn, tokenOut, feeTier, params, false);
    if (direct !== null) return { outAmount: direct, wrappedInput: false };
    const wrapped = await this.simulateRouter(router, tokenIn, tokenOut, feeTier, params, true);
    if (wrapped !== null) return { outAmount: wrapped, wrappedInput: true };
    return null;
  }

  private async simulateRouter(
    router: EvmRouterConfig,
    tokenIn: string,
    tokenOut: string,
    feeTier: number | undefined,
    params: SwapParams,
    wrappedInput: boolean,
  ): Promise<bigint | null> {
    if (router.kind === 'uniswap-v3') {
      return this.simulateV3(router, tokenIn, tokenOut, feeTier ?? 3000, params, wrappedInput);
    }
    return this.simulateV2(router, tokenIn, tokenOut, params, wrappedInput);
  }

  private async simulateV3(
    router: EvmRouterConfig,
    tokenIn: string,
    tokenOut: string,
    feeTier: number,
    params: SwapParams,
    wrappedInput = false,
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
    // A wrapped input is paid for with an ERC-20 transfer, not with
    // `msg.value` — that is what the approval step is for.
    const value = params.side === 'buy' && !wrappedInput ? params.amount : 0n;
    const raw = await this.callWithAllowance({
      to: getAddress(router.address),
      data,
      value,
      token:
        params.side === 'buy'
          ? wrappedInput
            ? this.wrappedNative
            : undefined
          : getAddress(params.token.address),
      spender: getAddress(router.address),
      amount: params.amount,
    });
    if (!raw) return null;
    try {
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
    wrappedInput = false,
  ): Promise<bigint | null> {
    const deadline = BigInt(Math.floor((params.deadlineTs ?? Date.now() + 120_000) / 1000));
    const path = [tokenIn, tokenOut];
    let data: string;
    if (params.side === 'buy') {
      if (wrappedInput) {
        data = this.ifaceV2.encodeFunctionData('swapExactTokensForTokens', [
          params.amount,
          0n,
          path,
          this.wallet.address,
          deadline,
        ]);
      } else {
        data = this.ifaceV2.encodeFunctionData('swapExactETHForTokens', [
          0n,
          path,
          this.wallet.address,
          deadline,
        ]);
      }
    } else {
      data = this.ifaceV2.encodeFunctionData('swapExactTokensForETH', [
        params.amount,
        0n,
        path,
        this.wallet.address,
        deadline,
      ]);
    }
    const value = params.side === 'buy' && !wrappedInput ? params.amount : 0n;
    const raw = await this.callWithAllowance({
      to: getAddress(router.address),
      data,
      value,
      token:
        params.side === 'buy'
          ? wrappedInput
            ? this.wrappedNative
            : undefined
          : getAddress(params.token.address),
      spender: getAddress(router.address),
      amount: params.amount,
    });
    if (raw) {
      try {
        const fn =
          params.side === 'buy'
            ? wrappedInput
              ? 'swapExactTokensForTokens'
              : 'swapExactETHForTokens'
            : 'swapExactTokensForETH';
        const decoded = this.ifaceV2.decodeFunctionResult(fn, raw);
        const amounts = decoded[0] as bigint[];
        return BigInt(amounts[amounts.length - 1]);
      } catch {
        /* fall through to the view fallback */
      }
    }
    if (params.side === 'sell') {
      // `getAmountsOut` is a pure view function: it needs no allowance, so a
      // sell can still be priced when the approval has not been made yet.
      try {
        const viewData = this.ifaceV2.encodeFunctionData('getAmountsOut', [params.amount, path]);
        const viewRaw = await this.provider.call({
          to: getAddress(router.address),
          data: viewData,
          from: this.wallet.address,
        });
        const decoded = this.ifaceV2.decodeFunctionResult('getAmountsOut', viewRaw);
        const amounts = decoded[0] as bigint[];
        return BigInt(amounts[amounts.length - 1]);
      } catch {
        return null;
      }
    }
    return null;
  }

  private async estimateFee(params: SwapParams, candidate: Candidate): Promise<bigint> {
    try {
      const { data, value } = this.buildSwapCall(
        params,
        candidate,
        0n,
        undefined,
        undefined,
        candidate.wrappedInput,
      );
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
    const route = quote.route as { candidate: Candidate; deadline?: number };
    const candidate = route.candidate;
    // The deadline of *this* attempt wins: a quote may have been produced in
    // an earlier attempt whose window has already expired.
    const deadlineTs = params.deadlineTs ?? route.deadline ?? Date.now() + 120_000;

    if (params.side === 'buy') {
      // The quote already knows which input shape the router accepts, so the
      // plan starts with that shape and only falls back to the other one when
      // the plan itself does not simulate.
      const primary = await this.buildBuyPlan(
        params,
        quote,
        candidate,
        deadlineTs,
        candidate.wrappedInput,
      );
      const primaryOk = await this.simulatePlan(primary, params);
      if (primaryOk) return primary;

      // Some routers reject `msg.value` for a wrapped-native input. Fall back
      // to an explicit wrap + approve + swap sequence (and vice versa).
      const fallback = await this.buildBuyPlan(
        params,
        quote,
        candidate,
        deadlineTs,
        !candidate.wrappedInput,
      );
      const fallbackOk = await this.simulatePlan(fallback, params);
      if (fallbackOk) return fallback;

      throw new Error(
        `no viable swap plan for ${params.token.address}: the direct swap and the ` +
          `wrap+approve+swap fallback both failed to simulate`,
      );
    }

    // Sell: approve (if needed) -> swap -> unwrap the wrapper to native.
    const plan: TxPlan[] = [];
    const tokenAddress = getAddress(params.token.address);
    const allowance = await this.currentAllowance(tokenAddress, candidate.router.address);
    if (allowance < params.amount) {
      plan.push({
        chain: 'evm',
        kind: 'evm-call',
        label: `approve ${candidate.router.kind} router`,
        to: tokenAddress,
        data: this.ifaceErc20.encodeFunctionData('approve', [
          candidate.router.address,
          params.amount,
        ]),
        value: 0n,
      });
    }
    const { data, value } = this.buildSwapCall(params, candidate, quote.minOut, deadlineTs);
    plan.push({
      chain: 'evm',
      kind: 'evm-call',
      label: `sell ${tokenAddress}`,
      to: getAddress(candidate.router.address),
      data,
      value,
      allowance: { token: tokenAddress, amount: params.amount },
    });
    if (candidate.kind === 'v3') {
      // V3 returns the wrapped token; unwrap exactly the guaranteed minimum
      // back to native. Withdrawing more than that could revert.
      plan.push({
        chain: 'evm',
        kind: 'evm-call',
        label: 'unwrap to native',
        to: this.wrappedNative,
        data: this.ifaceWeth.encodeFunctionData('withdraw', [quote.minOut]),
        value: 0n,
      });
    }

    const ok = await this.simulatePlan(plan, params);
    if (!ok) {
      throw new Error(
        `the sell plan for ${tokenAddress} failed to simulate — the token balance, ` +
          `the router allowance or the pool liquidity is insufficient`,
      );
    }
    return plan;
  }

  /**
   * Build the buy plan. With `wrappedInput` the native token is wrapped and
   * approved first, so the router is called with an ERC-20 input and no
   * `msg.value`.
   */
  private buildBuyPlan(
    params: SwapParams,
    quote: Quote,
    candidate: Candidate,
    deadlineTs: number,
    wrappedInput: boolean,
  ): TxPlan[] {
    const plan: TxPlan[] = [];
    if (wrappedInput) {
      plan.push({
        chain: 'evm',
        kind: 'evm-call',
        label: 'wrap native',
        to: this.wrappedNative,
        data: this.ifaceDeposit.encodeFunctionData('deposit'),
        value: params.amount,
      });
      plan.push({
        chain: 'evm',
        kind: 'evm-call',
        label: `approve ${candidate.router.kind} router for wrapped native`,
        to: this.wrappedNative,
        data: this.ifaceErc20.encodeFunctionData('approve', [
          candidate.router.address,
          params.amount,
        ]),
        value: 0n,
      });
    }
    const { data, value } = this.buildSwapCall(
      params,
      candidate,
      quote.minOut,
      deadlineTs,
      wrappedInput ? 0n : undefined,
      wrappedInput,
    );
    plan.push({
      chain: 'evm',
      kind: 'evm-call',
      label: `buy ${params.token.address} via ${candidate.router.kind}`,
      to: getAddress(candidate.router.address),
      data,
      value,
      allowance: wrappedInput
        ? { token: this.wrappedNative, amount: params.amount }
        : undefined,
    });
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
      // A wrapped input must be paid for with an ERC-20 transfer, not with
      // `msg.value` — that is what the approval step is for.
      const value =
        valueOverride ?? (params.side === 'buy' && !wrappedInput ? params.amount : 0n);
      return { data, value };
    }

    const path = [tokenIn, tokenOut];
    if (params.side === 'buy') {
      // `wrappedInput` means native was already wrapped in a previous plan
      // step, so the router must be called with an ERC-20 input instead of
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

  /**
   * Simulate a plan. A step that pulls tokens needs an allowance that may not
   * exist yet, so its simulation falls back to a state override.
   */
  private async simulatePlan(plan: TxPlan[], params: SwapParams): Promise<boolean> {
    void params;
    for (const step of plan) {
      if (step.kind !== 'evm-call') continue;
      const raw = step.allowance
        ? await this.callWithAllowance({
            to: step.to,
            data: step.data,
            value: step.value,
            token: step.allowance.token,
            spender: step.to,
            amount: step.allowance.amount,
          })
        : await this.simulatePlanStep(step);
      if (!raw) return false;
    }
    return true;
  }

  private async simulatePlanStep(step: TxPlan): Promise<string | null> {
    if (step.kind !== 'evm-call') return null;
    try {
      return await this.provider.call({
        to: step.to,
        data: step.data,
        value: step.value,
        from: this.wallet.address,
      });
    } catch {
      return null;
    }
  }

  /**
   * `eth_call` with the wallet as the sender.
   *
   * When the router needs an allowance that does not exist yet (dry-run, or
   * a sell whose approval was not broadcast), the call is retried with a
   * state override that grants the allowance. The override is only accepted
   * when the simulation actually succeeds, so a wrong storage slot is
   * rejected by the node itself.
   */
  private async callWithAllowance(args: {
    to: string;
    data: string;
    value: bigint;
    token?: string;
    spender?: string;
    amount?: bigint;
  }): Promise<string | null> {
    const plain = await this.simulatePlanStep({
      chain: 'evm',
      kind: 'evm-call',
      label: 'simulate',
      to: args.to,
      data: args.data,
      value: args.value,
    });
    if (plain) return plain;
    if (!args.token || !args.spender || args.amount === undefined) return null;

    for (const slot of ALLOWANCE_SLOTS) {
      const key = this.allowanceStorageKey(args.token, args.spender, slot);
      const override = {
        [args.token]: { stateDiff: { [key]: toBeHex(args.amount, 32) } },
      };
      try {
        const raw = (await this.rpcSend('eth_call', [
          {
            to: args.to,
            data: args.data,
            value: toBeHex(args.value),
            from: this.wallet.address,
          },
          'latest',
          override,
        ])) as string;
        if (typeof raw === 'string' && raw.length > 0) return raw;
      } catch {
        /* try the next slot */
      }
    }
    return null;
  }

  /** `keccak256(spender . keccak256(owner . slot))` — the ERC-20 allowance slot. */
  private allowanceStorageKey(token: string, spender: string, slot: number): string {
    const ownerWord = this.coder.encode(['address', 'uint256'], [this.wallet.address, slot]);
    const inner = keccak256(ownerWord);
    const outer = this.coder.encode(['address', 'bytes32'], [spender, inner]);
    return keccak256(outer);
  }

  private async currentAllowance(token: string, spender: string): Promise<bigint> {
    try {
      const data = this.ifaceErc20.encodeFunctionData('allowance', [this.wallet.address, spender]);
      const res = await this.provider.call({
        to: getAddress(token),
        data,
        from: this.wallet.address,
      });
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
    let nonce = await this.nextNonce();

    for (const step of plan) {
      if (step.kind !== 'evm-call') throw new Error('unexpected non-EVM plan step');
      // The deadline is checked *before* broadcasting: a transaction that is
      // already expired must never be sent.
      if (deadlineTs && Date.now() > deadlineTs) {
        throw new Error('intent deadline passed before broadcasting');
      }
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
      this.reservedNonce = nonce;
    }
    return { signature: signatures[signatures.length - 1] ?? '', signatures, feePaid };
  }

  /**
   * The next nonce to use.
   *
   * The chain's pending nonce is the source of truth, but it can lag behind
   * transactions this adapter has already broadcast (they may still be in the
   * mempool). Taking the maximum of both keeps the sequence contiguous — a
   * skipped nonce would leave the transaction un-minable forever.
   */
  private async nextNonce(): Promise<number> {
    const pending = await this.provider.getTransactionCount(this.wallet.address, 'pending');
    return Math.max(pending, this.reservedNonce);
  }

  /** Broadcast a single call and wait for it to be mined. */
  private async broadcastOne(step: Extract<TxPlan, { kind: 'evm-call' }>): Promise<string | null> {
    const gasLimit = await this.provider.estimateGas({
      to: step.to,
      data: step.data,
      value: step.value,
      from: this.wallet.address,
    });
    const fees = await this.buildFees();
    const nonce = await this.nextNonce();
    const tx: TransactionRequest = {
      chainId: this.chain.chainId,
      to: step.to,
      data: step.data,
      value: step.value,
      nonce,
      gasLimit: (BigInt(gasLimit) * 120n) / 100n,
      ...fees,
    };
    this.reservedNonce = nonce + 1;
    const signed = await this.wallet.signTransaction(tx);
    const resp = await this.provider.broadcastTransaction(signed);
    const receipt = await this.provider.waitForTransaction(resp.hash, 1, 120_000);
    if (!receipt || receipt.status !== 1) return null;
    return resp.hash;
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
    const signatures = receipt.signatures.length ? receipt.signatures : [receipt.signature];
    const last = signatures[signatures.length - 1];
    if (!last) return { confirmed: false, signature: '', error: 'no signature' };
    // Every transaction of the plan has to be mined: a plan whose last step
    // succeeded while an earlier step reverted is a failed trade.
    for (const signature of signatures) {
      try {
        const res = await this.provider.waitForTransaction(signature, 1, timeoutMs);
        if (!res) {
          return { confirmed: false, signature, error: 'timeout waiting for receipt' };
        }
        if (res.status !== 1) {
          return {
            confirmed: false,
            signature,
            error: `transaction reverted (status ${res.status})`,
          };
        }
      } catch (err) {
        return { confirmed: false, signature, error: (err as Error).message };
      }
    }
    return { confirmed: true, signature: last };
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

  /** Raw JSON-RPC escape hatch (used for state overrides). */
  private rpcSend(method: string, params: unknown[]): Promise<unknown> {
    const p = this.provider as unknown as {
      send(method: string, params: unknown[]): Promise<unknown>;
    };
    return p.send(method, params);
  }
}

function normalizePrivateKey(pk: string): string {
  const trimmed = pk.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error('EVM private key must be 32-byte hex');
  }
  return trimmed.startsWith('0x') ? trimmed : '0x' + trimmed;
}
