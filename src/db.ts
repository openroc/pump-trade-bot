/**
 * Execution ledger.
 *
 * Backed by node:sqlite (no native build step). Two jobs:
 *   1. Idempotency: every trade gets a deterministic `idempotency_key`; the
 *      UNIQUE index guarantees a retried or double-clicked buy can never
 *      create a second intent for the same logical trade.
 *   2. Duplicate guard: `fills` records what actually landed on chain, so the
 *      bot can refuse a second buy of the same token inside a time window
 *      even across process restarts.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Attempt, IntentStatus, Side, TradeIntent } from './types.js';

export interface LedgerFill {
  intentId: string;
  chain: string;
  token: string;
  side: Side;
  amount: string;
  outAmount: string;
  txSignature: string;
  createdAt: number;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS intents (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  chain           TEXT NOT NULL,
  token           TEXT NOT NULL,
  side            TEXT NOT NULL,
  amount          TEXT NOT NULL,
  slippage_bps    INTEGER NOT NULL,
  status          TEXT NOT NULL,
  tx_signature    TEXT,
  out_amount      TEXT,
  error           TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intents_token ON intents(chain, token, created_at);
CREATE TABLE IF NOT EXISTS attempts (
  intent_id    TEXT NOT NULL,
  attempt_no   INTEGER NOT NULL,
  started_at   INTEGER NOT NULL,
  quote_ms     INTEGER NOT NULL,
  build_ms     INTEGER NOT NULL,
  sign_ms      INTEGER NOT NULL,
  submit_ms    INTEGER NOT NULL,
  confirm_ms   INTEGER NOT NULL,
  tx_signature TEXT,
  status       TEXT NOT NULL,
  error        TEXT,
  PRIMARY KEY (intent_id, attempt_no)
);
CREATE TABLE IF NOT EXISTS fills (
  intent_id    TEXT NOT NULL,
  chain        TEXT NOT NULL,
  token        TEXT NOT NULL,
  side         TEXT NOT NULL,
  amount       TEXT NOT NULL,
  out_amount   TEXT NOT NULL,
  tx_signature TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fills_token ON fills(chain, token, created_at);
`;

export class Ledger {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  /** Insert the intent, or return the existing one for the same idempotency key. */
  upsertIntent(intent: TradeIntent): { intent: TradeIntent; created: boolean } {
    // INSERT OR IGNORE keeps this atomic: two concurrent workers racing on
    // the same idempotency key cannot both win, and the UNIQUE index is the
    // single source of truth (no read-then-write window).
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO intents (id, idempotency_key, chain, token, side, amount, slippage_bps, status,
          tx_signature, out_amount, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        intent.id,
        intent.idempotencyKey,
        intent.token.chain,
        intent.token.address,
        intent.side,
        intent.amount.toString(),
        intent.slippageBps,
        intent.status,
        intent.txSignature ?? null,
        intent.outAmount?.toString() ?? null,
        intent.error ?? null,
        intent.createdAt,
        Date.now(),
      );
    const stored = this.getIntentByKey(intent.idempotencyKey);
    if (!stored) return { intent, created: true };
    return { intent: stored, created: res.changes > 0 };
  }

  updateIntent(id: string, patch: Partial<TradeIntent>): void {
    const cur = this.db.prepare(`SELECT * FROM intents WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!cur) return;
    const status = (patch.status ?? cur.status) as string;
    const txSignature = patch.txSignature ?? (cur.tx_signature as string | null);
    const outAmount = patch.outAmount?.toString() ?? (cur.out_amount as string | null);
    const error = patch.error ?? (cur.error as string | null);
    this.db
      .prepare(
        `UPDATE intents SET status = ?, tx_signature = ?, out_amount = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(status, txSignature, outAmount, error, Date.now(), id);
  }

  getIntent(id: string): TradeIntent | null {
    const row = this.db.prepare(`SELECT * FROM intents WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToIntent(row) : null;
  }

  getIntentByKey(key: string): TradeIntent | null {
    const row = this.db.prepare(`SELECT * FROM intents WHERE idempotency_key = ?`).get(key) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToIntent(row) : null;
  }

  listIntents(limit = 50): TradeIntent[] {
    const rows = this.db
      .prepare(`SELECT * FROM intents ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Record<string, unknown>[];
    return rows.map(rowToIntent);
  }

  recordAttempt(intentId: string, attempt: Attempt): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO attempts
          (intent_id, attempt_no, started_at, quote_ms, build_ms, sign_ms, submit_ms, confirm_ms,
           tx_signature, status, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        intentId,
        attempt.attemptNo,
        attempt.startedAt,
        Math.round(attempt.quoteLatencyMs),
        Math.round(attempt.buildLatencyMs),
        Math.round(attempt.signLatencyMs),
        Math.round(attempt.submitLatencyMs),
        Math.round(attempt.confirmLatencyMs),
        attempt.txSignature ?? null,
        attempt.status,
        attempt.error ?? null,
      );
  }

  listAttempts(intentId: string): Attempt[] {
    const rows = this.db
      .prepare(`SELECT * FROM attempts WHERE intent_id = ? ORDER BY attempt_no`)
      .all(intentId) as Record<string, unknown>[];
    return rows.map((r) => ({
      attemptNo: Number(r.attempt_no),
      startedAt: Number(r.started_at),
      quoteLatencyMs: Number(r.quote_ms),
      buildLatencyMs: Number(r.build_ms),
      signLatencyMs: Number(r.sign_ms),
      submitLatencyMs: Number(r.submit_ms),
      confirmLatencyMs: Number(r.confirm_ms),
      txSignature: (r.tx_signature as string | null) ?? undefined,
      status: r.status as Attempt['status'],
      error: (r.error as string | null) ?? undefined,
    }));
  }

  /** Record a confirmed on-chain fill (drives the duplicate guard). */
  recordFill(fill: LedgerFill): void {
    this.db
      .prepare(
        `INSERT INTO fills (intent_id, chain, token, side, amount, out_amount, tx_signature, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fill.intentId,
        fill.chain,
        fill.token,
        fill.side,
        fill.amount,
        fill.outAmount,
        fill.txSignature,
        fill.createdAt,
      );
  }

  /** Most recent confirmed fill for a token, optionally within a window. */
  lastFill(chain: string, token: string, withinMs?: number): LedgerFill | null {
    const row = this.db
      .prepare(
        `SELECT * FROM fills WHERE chain = ? AND token = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(chain, token) as Record<string, unknown> | undefined;
    if (!row) return null;
    const fill: LedgerFill = {
      intentId: String(row.intent_id),
      chain: String(row.chain),
      token: String(row.token),
      side: row.side as Side,
      amount: String(row.amount),
      outAmount: String(row.out_amount),
      txSignature: String(row.tx_signature),
      createdAt: Number(row.created_at),
    };
    if (withinMs !== undefined && Date.now() - fill.createdAt >= withinMs) return null;
    return fill;
  }

  /** True when a buy of this token already landed inside the window. */
  hasRecentBuy(chain: string, token: string, withinMs: number): boolean {
    const fill = this.lastFill(chain, token, withinMs);
    return !!fill && fill.side === 'buy';
  }

  /** True when the given transaction signature is already known to the ledger. */
  hasSignature(sig: string): boolean {
    const row = this.db.prepare(`SELECT 1 AS x FROM fills WHERE tx_signature = ? LIMIT 1`).get(sig);
    return !!row;
  }

  /** Count of live (non-terminal) intents for a token — used to block stacking buys. */
  countOpenIntents(chain: string, token: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM intents
         WHERE chain = ? AND token = ? AND status IN ('created','quoted','signed','submitted')`,
      )
      .get(chain, token) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }
}

function rowToIntent(row: Record<string, unknown>): TradeIntent {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    side: row.side as Side,
    token: {
      kind: (String(row.chain) === 'solana' ? 'solana' : 'evm') as 'solana' | 'evm',
      chain: String(row.chain) as TradeIntent['token']['chain'],
      address: String(row.token),
      nativeSymbol: '',
    },
    amount: BigInt(String(row.amount)),
    slippageBps: Number(row.slippage_bps),
    status: String(row.status) as IntentStatus,
    createdAt: Number(row.created_at),
    attempts: [],
    txSignature: (row.tx_signature as string | null) ?? undefined,
    outAmount: row.out_amount ? BigInt(String(row.out_amount)) : undefined,
    error: (row.error as string | null) ?? undefined,
  };
}
