/**
 * Execution-speed benchmark.
 *
 * Two modes:
 *
 *   default (offline)  The bot's real code paths run against a local mock RPC:
 *                       real Pump SDK quote math, real instruction builders,
 *                       real transaction signing, real broadcast/confirm
 *                       handling. The only thing simulated is the *network*:
 *                       the mock adds a configurable round-trip latency so the
 *                       numbers look like a real public RPC instead of a
 *                       loopback call. Program account decoding is NOT covered
 *                       (the mock cannot produce valid Anchor account bytes).
 *
 *   --live              Real RPC endpoints, real accounts, read-only: quote,
 *                       build and sign are timed, but nothing is broadcast.
 *                       Requires PUMPBOT_BENCH_SOLANA_RPC / PUMPBOT_BENCH_MINT
 *                       and/or PUMPBOT_BENCH_EVM_RPC / PUMPBOT_BENCH_TOKEN.
 *
 * Reported numbers are always labelled with the mode they were produced in.
 */
import { performance } from 'node:perf_hooks';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import BN from 'bn.js';
import {
  PUMP_SDK,
  getBuyV3TokenAmountFromQuoteAmount,
  getFee as curveGetFee,
} from '@pump-fun/pump-sdk';
import { buyQuoteInput as ammBuyQuoteInput } from '@pump-fun/pump-swap-sdk';
import type { GlobalConfig, FeeConfig, Pool } from '@pump-fun/pump-swap-sdk';
import { SolanaChainAdapter } from '../chains/solana/solanaChain.js';
import { EvmChainAdapter } from '../chains/evm/evmChain.js';
import { startMockRpc } from './mockRpc.js';
import { syntheticAmmState, syntheticState } from './fixtures.js';
import type { Quote, SwapParams } from '../types.js';

/* ------------------------------------------------------------------ */
/* Small statistics helpers                                            */
/* ------------------------------------------------------------------ */

interface Stats {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: round(sorted[0] ?? 0),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    max: round(sorted[sorted.length - 1] ?? 0),
    mean: round(sum / (sorted.length || 1)),
  };
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

type StageSamples = Record<string, number[]>;

function push(samples: StageSamples, stage: string, ms: number): void {
  (samples[stage] ??= []).push(ms);
}

function fmtStageRows(samples: StageSamples): string {
  const rows: string[] = [];
  for (const [stage, values] of Object.entries(samples)) {
    const s = stats(values);
    rows.push(
      `    ${stage.padEnd(22)} n=${String(s.n).padStart(3)}  min=${pad(s.min)}  p50=${pad(s.p50)}  p95=${pad(s.p95)}  max=${pad(s.max)}  mean=${pad(s.mean)}`,
    );
  }
  return rows.join('\n');
}

function pad(x: number): string {
  return `${x.toFixed(2)}ms`.padStart(10);
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

interface Options {
  live: boolean;
  iterations: number;
  rpcLatencyMs: number;
  jitterMs: number;
  json: boolean;
  paths: string[];
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    live: false,
    iterations: 30,
    rpcLatencyMs: 60,
    jitterMs: 20,
    json: false,
    paths: ['solana-curve', 'solana-amm', 'evm-v3'],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') opts.live = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--iterations') opts.iterations = Number(argv[++i]);
    else if (a === '--rpc-latency') opts.rpcLatencyMs = Number(argv[++i]);
    else if (a === '--jitter') opts.jitterMs = Number(argv[++i]);
    else if (a === '--path') opts.paths = String(argv[++i]).split(',').map((s) => s.trim());
  }
  return opts;
}

/* ------------------------------------------------------------------ */
/* Solana: pump bonding curve                                          */
/* ------------------------------------------------------------------ */

/**
 * The SDK's own bonding-curve quote math, i.e. exactly what the adapter runs
 * once the curve account has been decoded.
 */
function solanaCurveQuote(amount: bigint): { expectedOut: bigint; fee: bigint } {
  const s = syntheticState();
  const amountBN = new BN(amount.toString());
  const out = getBuyV3TokenAmountFromQuoteAmount({
    global: s.global as never,
    feeConfig: s.feeConfig as never,
    mintSupply: s.bondingCurve.tokenTotalSupply,
    bondingCurve: s.bondingCurve as never,
    amount: amountBN,
    curveBaseTokenBalance: s.bondingCurve.realTokenReserves,
    quoteTransferFee: null,
  });
  const fee = curveGetFee({
    global: s.global as never,
    feeConfig: s.feeConfig as never,
    mintSupply: s.bondingCurve.tokenTotalSupply,
    bondingCurve: s.bondingCurve as never,
    amount: amountBN,
    isNewBondingCurve: false,
  });
  return { expectedOut: BigInt(out.toString()), fee: BigInt(fee.toString()) };
}

async function benchSolanaCurve(
  connection: Connection,
  iterations: number,
  label: string,
): Promise<StageSamples> {
  const samples: StageSamples = {};
  const keypair = Keypair.generate();
  const adapter = new SolanaChainAdapter({
    connection,
    keypair,
    commitment: 'processed',
    priorityFeeMicroLamports: 100_000,
  });
  const mint = new PublicKey(Buffer.alloc(32, 3));
  const spend = 1_000_000_000n; // 1 SOL

  for (let i = 0; i < iterations; i++) {
    const params: SwapParams = {
      side: 'buy',
      token: { kind: 'solana', chain: 'solana', address: mint.toBase58(), nativeSymbol: 'SOL' },
      amount: spend,
      slippageBps: 500,
    };

    // ---- quote (SDK math) ----
    let t = performance.now();
    const { expectedOut, fee } = solanaCurveQuote(spend);
    push(samples, 'quote', performance.now() - t);

    const quote: Quote = {
      venue: 'pump-bonding-curve',
      chain: 'solana',
      quoteAmount: spend,
      expectedOut,
      minOut: (expectedOut * 9500n) / 10000n,
      feeAmount: fee,
      feeBps: Number((fee * 10000n) / spend),
      route: {
        kind: 'curve',
        mint: mint.toBase58(),
        tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
        quoteTokenProgram: TOKEN_PROGRAM_ID.toBase58(),
        bondingCurve: syntheticState().bondingCurve,
        associatedUserAccountInfo: null,
      },
      quoteLatencyMs: 0,
    };

    // ---- build (real instruction builder) ----
    t = performance.now();
    const plan = await adapter.buildPlan(params, quote);
    push(samples, 'build', performance.now() - t);

    // ---- blockhash ----
    t = performance.now();
    await connection.getLatestBlockhash('processed');
    push(samples, 'blockhash', performance.now() - t);

    // ---- sign + broadcast ----
    t = performance.now();
    const receipt = await adapter.send(plan);
    push(samples, 'sign+submit', performance.now() - t);

    // ---- confirm ----
    t = performance.now();
    const outcome = await adapter.waitForConfirmation(receipt, 10_000);
    push(samples, 'confirm', performance.now() - t);
    if (!outcome.confirmed) throw new Error(`solana bench: not confirmed: ${outcome.error}`);
  }
  void label;
  return samples;
}

/* ------------------------------------------------------------------ */
/* Solana: PumpSwap AMM                                                */
/* ------------------------------------------------------------------ */

/**
 * The PumpSwap AMM quote math. The instruction builder for the AMM needs a
 * fully decoded `SwapSolanaState` (pool account bytes included), which the
 * offline harness cannot synthesise, so only the pricing stage is measured
 * here. The build/submit stages of the AMM path are the same code path as the
 * bonding curve (same adapter methods).
 */
async function benchSolanaAmm(iterations: number): Promise<StageSamples> {
  const samples: StageSamples = {};
  const amm = syntheticAmmState();
  const spend = 1_000_000_000n;

  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    const result = ammBuyQuoteInput({
      quote: new BN(spend.toString()),
      slippage: 5,
      baseReserve: amm.poolBaseAmount,
      quoteReserve: amm.poolQuoteAmount,
      virtualQuoteReserves: amm.pool.virtualQuoteReserves,
      globalConfig: amm.globalConfig as unknown as GlobalConfig,
      baseMintAccount: amm.baseMintAccount as never,
      baseMint: amm.pool.baseMint,
      coinCreator: amm.pool.coinCreator,
      creator: amm.pool.creator,
      feeConfig: amm.feeConfig as unknown as FeeConfig,
      quoteMint: amm.pool.quoteMint,
      isMayhemMode: amm.pool.isMayhemMode,
      creatorFeeBps: amm.pool.creatorFeeBps,
      quoteTransferFee: null,
    });
    push(samples, 'quote (pricing)', performance.now() - t);
    void result;
  }
  return samples;
}

/* ------------------------------------------------------------------ */
/* EVM: Uniswap-V3 style router                                       */
/* ------------------------------------------------------------------ */

const MOCK_ROUTER_V3 = '0x1F98431c8aD98523631AE4a59f267346ea31F984';
const MOCK_TOKEN = '0x1111111111111111111111111111111111111111';
const MOCK_WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';

async function benchEvmV3(
  rpcUrl: string,
  iterations: number,
  chainId: number,
): Promise<StageSamples> {
  const samples: StageSamples = {};
  const adapter = new EvmChainAdapter({
    chain: {
      chainId,
      rpcUrls: [rpcUrl],
      nativeSymbol: 'BNB',
      nativeDecimals: 18,
      wrappedNative: MOCK_WBNB,
      routers: [{ kind: 'uniswap-v3', address: MOCK_ROUTER_V3, feeTiers: [100, 500, 3000] }],
    },
    // Throwaway key: the bench never broadcasts in live mode, and the mock
    // RPC accepts anything in offline mode.
    privateKey: '0x' + '11'.repeat(32),
    maxFeeGwei: '50',
    gasMultiplier: 1.3,
    priorityFeeGwei: '0.5',
  });

  const params: SwapParams = {
    side: 'buy',
    token: { kind: 'evm', chain: 'bsc', address: MOCK_TOKEN, nativeSymbol: 'BNB' },
    amount: 10_000_000_000_000_000n, // 0.01 BNB
    slippageBps: 500,
  };

  for (let i = 0; i < iterations; i++) {
    let t = performance.now();
    const quote = await adapter.quote(params);
    push(samples, 'quote (simulated)', performance.now() - t);

    t = performance.now();
    const plan = await adapter.buildPlan(params, quote);
    push(samples, 'build', performance.now() - t);

    t = performance.now();
    const receipt = await adapter.send(plan);
    push(samples, 'sign+submit', performance.now() - t);

    t = performance.now();
    const outcome = await adapter.waitForConfirmation(receipt, 10_000);
    push(samples, 'confirm', performance.now() - t);
    if (!outcome.confirmed) throw new Error(`evm bench: not confirmed: ${outcome.error}`);
  }
  adapter.close();
  return samples;
}

/* ------------------------------------------------------------------ */
/* Live mode (read-only)                                               */
/* ------------------------------------------------------------------ */

async function liveSolana(mintAddress: string, rpcUrl: string, iterations: number): Promise<StageSamples> {
  const samples: StageSamples = {};
  const connection = new Connection(rpcUrl, 'processed');
  const keypair = Keypair.generate();
  const adapter = new SolanaChainAdapter({ connection, keypair, commitment: 'processed' });
  const mint = new PublicKey(mintAddress);
  const spend = 1_000_000_000n;

  for (let i = 0; i < iterations; i++) {
    const params: SwapParams = {
      side: 'buy',
      token: { kind: 'solana', chain: 'solana', address: mint.toBase58(), nativeSymbol: 'SOL' },
      amount: spend,
      slippageBps: 500,
    };

    let t = performance.now();
    const quote = await adapter.quote(params);
    push(samples, 'quote (live)', performance.now() - t);

    t = performance.now();
    await adapter.buildPlan(params, quote);
    push(samples, 'build', performance.now() - t);
  }
  return samples;
}

async function liveEvm(
  tokenAddress: string,
  rpcUrl: string,
  routerAddress: string,
  chainId: number,
  iterations: number,
): Promise<StageSamples> {
  const samples: StageSamples = {};
  const adapter = new EvmChainAdapter({
    chain: {
      chainId,
      rpcUrls: [rpcUrl],
      nativeSymbol: 'BNB',
      nativeDecimals: 18,
      wrappedNative: MOCK_WBNB,
      routers: [{ kind: 'uniswap-v3', address: routerAddress, feeTiers: [100, 500, 3000] }],
    },
    privateKey: '0x' + '11'.repeat(32),
  });
  const params: SwapParams = {
    side: 'buy',
    token: { kind: 'evm', chain: 'bsc', address: tokenAddress, nativeSymbol: 'BNB' },
    amount: 10_000_000_000_000_000n,
    slippageBps: 500,
  };
  for (let i = 0; i < iterations; i++) {
    let t = performance.now();
    const quote = await adapter.quote(params);
    push(samples, 'quote (live sim)', performance.now() - t);
    t = performance.now();
    await adapter.buildPlan(params, quote);
    push(samples, 'build', performance.now() - t);
  }
  adapter.close();
  return samples;
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const report: Record<string, unknown> = { mode: opts.live ? 'live' : 'offline-mock', iterations: opts.iterations };

  if (opts.live) {
    const solRpc = process.env.PUMPBOT_BENCH_SOLANA_RPC;
    const mint = process.env.PUMPBOT_BENCH_MINT;
    const evmRpc = process.env.PUMPBOT_BENCH_EVM_RPC;
    const token = process.env.PUMPBOT_BENCH_TOKEN;
    const router = process.env.PUMPBOT_BENCH_ROUTER ?? MOCK_ROUTER_V3;
    const chainId = Number(process.env.PUMPBOT_BENCH_CHAIN_ID ?? 56);

    if (solRpc && mint) {
      report['solana-curve'] = await liveSolana(mint, solRpc, opts.iterations);
    }
    if (evmRpc && token) {
      report['evm-v3'] = await liveEvm(token, evmRpc, router, chainId, opts.iterations);
    }
    if (!report['solana-curve'] && !report['evm-v3']) {
      console.error(
        'live mode needs PUMPBOT_BENCH_SOLANA_RPC+PUMPBOT_BENCH_MINT and/or ' +
          'PUMPBOT_BENCH_EVM_RPC+PUMPBOT_BENCH_TOKEN.',
      );
      process.exitCode = 2;
      return;
    }
  } else {
    const rpc = await startMockRpc({
      latencyMs: opts.rpcLatencyMs,
      jitterMs: opts.jitterMs,
      chainId: 56,
    });
    report['mockRpc'] = { latencyMs: opts.rpcLatencyMs, jitterMs: opts.jitterMs, url: rpc.url };
    const connection = new Connection(rpc.url, 'processed');

    try {
      if (opts.paths.includes('solana-curve')) {
        report['solana-curve'] = await benchSolanaCurve(connection, opts.iterations, 'solana-curve');
      }
      if (opts.paths.includes('solana-amm')) {
        report['solana-amm'] = await benchSolanaAmm(opts.iterations);
      }
      if (opts.paths.includes('evm-v3')) {
        report['evm-v3'] = await benchEvmV3(rpc.url, opts.iterations, 56);
      }
    } finally {
      await rpc.close();
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('');
  console.log(`Pump trading bot - execution speed benchmark`);
  console.log(`mode: ${opts.live ? 'LIVE (read-only: quote/build/sign, nothing broadcast)' : 'OFFLINE MOCK HARNESS'}`);
  if (!opts.live) {
    console.log(
      `mock RPC latency: ${opts.rpcLatencyMs}ms + up to ${opts.jitterMs}ms jitter per request ` +
        `(numbers below are host+mock, NOT mainnet latency)`,
    );
  }
  console.log(`iterations per path: ${opts.iterations}`);
  console.log('');
  for (const [name, value] of Object.entries(report)) {
    if (name === 'mockRpc' || name === 'mode' || name === 'iterations') continue;
    console.log(`  ${name}`);
    console.log(fmtStageRows(value as StageSamples));
    console.log('');
  }
}

main().catch((err) => {
  console.error('bench failed:', err);
  process.exitCode = 1;
});
