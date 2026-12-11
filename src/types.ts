/**
 * Shared domain types for the Pump multi-chain trade bot.
 *
 * Amounts are always expressed as raw base-unit integers (bigint) of the
 * relevant token (native SOL/BNB, or an ERC20/SPL mint). Decimal conversion
 * happens only at the config/CLI boundary, never inside the execution path.
 */

export type ChainKind = 'solana' | 'evm';

/** Canonical EVM chains the bot knows how to route on. */
export type EvmChainKey =
  | 'bsc'
  | 'base'
  | 'ethereum'
  | 'arbitrum'
  | 'polygon'
  | 'avalanche';

/** Trading venue / pool family that a quote was sourced from. */
export type Venue =
  | 'pump-bonding-curve'
  | 'pump-swap'
  | 'jupiter'
  | 'uniswap-v3'
  | 'uniswap-v2'
  | 'custom-router';

export type Side = 'buy' | 'sell';

/** A token address plus the chain it lives on. */
export interface TokenRef {
  kind: ChainKind;
  /** Chain key for EVM tokens ('bsc'), or 'solana'. */
  chain: EvmChainKey | 'solana';
  /** Mint address (Solana) or contract address (EVM). */
  address: string;
  /** Native token symbol used for pricing/reporting (SOL, BNB, ...). */
  nativeSymbol: string;
}

export interface PoolCandidate {
  venue: Venue;
  /** Human readable pool id (pool address, bonding curve mint, route). */
  poolId: string;
  /** Quote currency for the pool (native symbol or mint). */
  quoteMint: string;
  /** True when the pool was validated as tradable right now. */
  tradable: boolean;
  /** Reason a candidate was rejected (diagnostics). */
  note?: string;
}

export interface Quote {
  venue: Venue;
  chain: TokenRef['chain'];
  /** Amount of quote token to spend (buy) or to receive (sell). */
  quoteAmount: bigint;
  /** Expected token amount out before slippage protection. */
  expectedOut: bigint;
  /** Minimum token amount out after slippage (buy) / minimum proceeds (sell). */
  minOut: bigint;
  /** Network + protocol fee actually taken, in quote-token base units. */
  feeAmount: bigint;
  /** Total fee in basis points of the trade (10000 = 100%). */
  feeBps: number;
  /** Price impact in basis points, if the venue reports it. */
  priceImpactBps?: number;
  /** Venue specific payload needed to build the transaction. */
  route: unknown;
  /** Wall-clock time spent obtaining the quote (ms). */
  quoteLatencyMs: number;
}

export interface SwapParams {
  side: Side;
  token: TokenRef;
  /** Amount of native/quote token for buys; amount of token for sells. */
  amount: bigint;
  /** Maximum acceptable slippage in basis points. */
  slippageBps: number;
  /** Extra priority/priority fee hint for the chain. */
  priorityFee?: PriorityFeeHint;
  /** Deadline for the intent; expired intents are never submitted. */
  deadlineTs?: number;
  /**
   * True when the intent must not broadcast anything. Adapters use it to skip
   * on-chain preparatory steps (e.g. ERC-20 approvals) that cannot be
   * simulated away.
   */
  dryRun?: boolean;
}

export interface PriorityFeeHint {
  /** Solana: micro-lamports per compute unit. */
  computeUnitPriceMicroLamports?: number;
  /** EVM: EIP-1559 maxFeePerGas in wei. */
  maxFeePerGasWei?: bigint;
  /** EVM: EIP-1559 maxPriorityFeePerGas in wei. */
  maxPriorityFeePerGasWei?: bigint;
  /** EVM: legacy gas price in wei (fallback). */
  gasPriceWei?: bigint;
}

/** A single execution attempt of one trade intent. */
export interface Attempt {
  attemptNo: number;
  startedAt: number;
  quoteLatencyMs: number;
  buildLatencyMs: number;
  signLatencyMs: number;
  submitLatencyMs: number;
  confirmLatencyMs: number;
  txSignature?: string;
  status: 'success' | 'failed';
  error?: string;
}

export type IntentStatus =
  | 'created'
  | 'quoted'
  | 'signed'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'skipped-duplicate'
  | 'blocked'
  /** Dry-run simulation: nothing was broadcast. */
  | 'dry-run'
  /**
   * The transaction may or may not have landed and the fill state could not
   * be established. The intent needs a manual on-chain review.
   */
  | 'unknown';

export interface TradeIntent {
  /** Deterministic idempotency key. */
  id: string;
  idempotencyKey: string;
  side: Side;
  token: TokenRef;
  amount: bigint;
  slippageBps: number;
  status: IntentStatus;
  createdAt: number;
  attempts: Attempt[];
  txSignature?: string;
  outAmount?: bigint;
  error?: string;
}

export interface ExecutionResult {
  intent: TradeIntent;
  quote?: Quote;
  /** Effective amounts actually applied on chain. */
  spentAmount?: bigint;
  receivedAmount?: bigint;
  ok: boolean;
  error?: string;
  /** Populated when the intent was intentionally not executed. */
  skipped?: 'duplicate' | 'dry-run' | 'policy';
}

export interface ExecutionOptions {
  /** Never broadcast; simulate and report only. */
  dryRun?: boolean;
  /** Allow a second buy of the same token inside the duplicate window. */
  force?: boolean;
  /** Override the configured duplicate-guard window (ms). */
  duplicateWindowMs?: number;
  /** Maximum attempts for a single intent. */
  maxAttempts?: number;
  /** Called between attempts; return false to abort retries. */
  shouldRetry?: (error: unknown, attempt: Attempt) => boolean | Promise<boolean>;
  /** Progress callback for CLI output. */
  onEvent?: (event: ExecutionEvent) => void;
}

export type ExecutionEvent =
  | { type: 'quote'; quote: Quote }
  | { type: 'attempt-start'; attemptNo: number }
  | { type: 'attempt-result'; attempt: Attempt }
  | { type: 'status'; status: IntentStatus; detail?: string }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string };
