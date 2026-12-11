/**
 * Chain adapter contract.
 *
 * Everything above this layer (pool selection, policy, retry/idempotency,
 * CLI) is chain agnostic; everything below it knows about RPC quirks,
 * tx shapes, and confirmation semantics.
 */
import type { Transaction } from '@solana/web3.js';
import type { Quote, SwapParams } from '../types.js';

export type TxPlan =
  | {
      chain: 'evm';
      kind: 'evm-call';
      label: string;
      to: string;
      data: string;
      value: bigint;
      /**
       * Set when the call pulls tokens and therefore needs an ERC-20
       * allowance (owner -> spender) to exist.
       */
      allowance?: { token: string; amount: bigint };
    }
  | {
      chain: 'solana';
      kind: 'solana-tx';
      label: string;
      tx: Transaction;
    };

export interface SendReceipt {
  signature: string;
  /** Signatures of every transaction broadcast as part of the plan. */
  signatures: string[];
  /** Fee actually paid, in native base units (best effort). */
  feePaid: bigint;
  /** Solana blockhash context, used for confirmation. */
  blockhash?: string;
  lastValidBlockHeight?: number;
}

export interface ConfirmOutcome {
  confirmed: boolean;
  signature: string;
  /** Token amount actually received/sold, when the chain reports it. */
  amountOut?: bigint;
  error?: string;
}

export interface ChainAdapter {
  readonly kind: 'solana' | 'evm';
  readonly chainKey: string;
  readonly nativeSymbol: string;
  readonly nativeDecimals: number;

  /** Address used to receive tokens / pay for gas. */
  walletAddress(): string;

  nativeBalance(): Promise<bigint>;
  tokenBalance(tokenAddress: string): Promise<bigint>;

  /**
   * Decimals of a token contract/mint. Used to interpret sell amounts, which
   * are denominated in token units, not native units.
   */
  tokenDecimals?(tokenAddress: string): Promise<number>;

  /**
   * Optional preparatory step that runs before quoting.
   *
   * Some routes cannot be priced before an on-chain permission exists (an
   * ERC-20 allowance, for example). Implementations may broadcast such a
   * preparatory transaction here — but never in dry-run mode.
   */
  prepare?(params: SwapParams): Promise<void>;

  /** Find the best available pool and price the trade. */
  quote(params: SwapParams): Promise<Quote>;

  /** Turn a quote into concrete, ordered transactions. */
  buildPlan(params: SwapParams, quote: Quote): Promise<TxPlan[]>;

  /** Broadcast a plan (one or more transactions). */
  send(plan: TxPlan[], deadlineTs?: number): Promise<SendReceipt>;

  /** Wait for inclusion/settlement of the plan's transactions. */
  waitForConfirmation(receipt: SendReceipt, timeoutMs: number): Promise<ConfirmOutcome>;

  close?(): void;
}
