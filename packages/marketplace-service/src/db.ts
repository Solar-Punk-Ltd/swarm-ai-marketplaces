import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

// expired: the batch ran out (not topped up); the seller's next review buys a new one.
export type BatchStatus = 'pending' | 'usable' | 'failed' | 'expired';

export interface BatchRow {
  agentId: string;
  batchId: string | null; // null while the purchase transaction is in flight
  status: BatchStatus;
  error: string | null;
  updatedAt: string;
  toppedUpAt: string | null; // last automatic extension (batch-topup.ts)
}

export interface SplitterTerms {
  treasury: string;
  taxBps: number;
}

export type ReserveResult =
  | { ok: true; issued: number }
  | { ok: false; reason: 'quota_exceeded' | 'other_client'; issued: number };

const BATCH_COLUMNS = 'agent_id, batch_id, status, error, updated_at, topped_up_at';

interface BatchDbRow {
  agent_id: string;
  batch_id: string | null;
  status: BatchStatus;
  error: string | null;
  updated_at: string;
  topped_up_at: string | null;
}

const toBatchRow = (row: BatchDbRow): BatchRow => ({
  agentId: row.agent_id,
  batchId: row.batch_id,
  status: row.status,
  error: row.error,
  updatedAt: row.updated_at,
  toppedUpAt: row.topped_up_at,
});

// Local store for the review-storage subsidy: one postage batch per seller, and per purchase how
// many envelopes have been issued (the per-purchase cap) plus a log of what was stamped.
export class Store {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seller_batches (
        agent_id   TEXT PRIMARY KEY,
        batch_id   TEXT,
        status     TEXT NOT NULL,
        error        TEXT,
        updated_at   TEXT NOT NULL,
        topped_up_at TEXT
      );
      CREATE TABLE IF NOT EXISTS purchase_requests (
        tx_hash          TEXT PRIMARY KEY,
        client_address   TEXT NOT NULL,
        agent_id         TEXT NOT NULL,
        envelopes_issued INTEGER NOT NULL,
        updated_at       TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS envelopes (
        tx_hash   TEXT NOT NULL,
        address   TEXT NOT NULL,
        batch_id  TEXT NOT NULL,
        issued_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS envelopes_tx_hash ON envelopes(tx_hash);
      CREATE TABLE IF NOT EXISTS splitter_terms (
        treasury TEXT NOT NULL,
        tax_bps  INTEGER NOT NULL,
        PRIMARY KEY (treasury, tax_bps)
      );
      CREATE TABLE IF NOT EXISTS watcher_state (
        key   TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);

    // Databases from before automatic top-ups.
    const columns = this.db.prepare('PRAGMA table_info(seller_batches)').all() as {
      name: string;
    }[];
    if (!columns.some((c) => c.name === 'topped_up_at')) {
      this.db.exec('ALTER TABLE seller_batches ADD COLUMN topped_up_at TEXT');
    }
  }

  getBatch(agentId: string): BatchRow | null {
    const row = this.db
      .prepare(`SELECT ${BATCH_COLUMNS} FROM seller_batches WHERE agent_id = ?`)
      .get(agentId) as BatchDbRow | undefined;
    return row ? toBatchRow(row) : null;
  }

  /**
   * Every seller batch that is in use or bought and awaiting first use (the top-up job's work
   * list). Pending batches count: with registration provisioning they may wait a long time for
   * the seller's first review and must not expire meanwhile.
   */
  batchesInUse(): BatchRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${BATCH_COLUMNS} FROM seller_batches
         WHERE status = 'usable' OR (status = 'pending' AND batch_id IS NOT NULL)`,
      )
      .all() as BatchDbRow[];
    return rows.map(toBatchRow);
  }

  /** Records a top-up attempt: success stamps `topped_up_at`, failure keeps the error. */
  recordTopUp(agentId: string, error: string | null): void {
    const now = new Date().toISOString();
    if (error === null) {
      this.db
        .prepare(
          'UPDATE seller_batches SET topped_up_at = ?, error = NULL, updated_at = ? WHERE agent_id = ?',
        )
        .run(now, now, agentId);
    } else {
      this.db
        .prepare('UPDATE seller_batches SET error = ?, updated_at = ? WHERE agent_id = ?')
        .run(error, now, agentId);
    }
  }

  setBatch(
    agentId: string,
    status: BatchStatus,
    batchId: string | null,
    error: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO seller_batches (agent_id, batch_id, status, error, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           batch_id = excluded.batch_id, status = excluded.status,
           error = excluded.error, updated_at = excluded.updated_at,
           topped_up_at = CASE WHEN excluded.status = 'pending' THEN NULL ELSE topped_up_at END`,
      )
      .run(agentId, batchId, status, error, new Date().toISOString());
  }

  /**
   * Atomically counts `count` more envelopes against a purchase. Refuses beyond `max`, and refuses
   * a second requester for the same purchase (belt-and-braces: PoP already pins the payer).
   */
  reserveEnvelopes(
    txHash: string,
    clientAddress: string,
    agentId: string,
    count: number,
    max: number,
  ): ReserveResult {
    const key = txHash.toLowerCase();
    const client = clientAddress.toLowerCase();
    return this.db.transaction((): ReserveResult => {
      const row = this.db
        .prepare('SELECT client_address, envelopes_issued FROM purchase_requests WHERE tx_hash = ?')
        .get(key) as { client_address: string; envelopes_issued: number } | undefined;
      const issued = row?.envelopes_issued ?? 0;
      if (row && row.client_address !== client) {
        return { ok: false, reason: 'other_client', issued };
      }
      if (issued + count > max) return { ok: false, reason: 'quota_exceeded', issued };
      this.db
        .prepare(
          `INSERT INTO purchase_requests (tx_hash, client_address, agent_id, envelopes_issued, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(tx_hash) DO UPDATE SET
             envelopes_issued = excluded.envelopes_issued, updated_at = excluded.updated_at`,
        )
        .run(key, client, agentId, issued + count, new Date().toISOString());
      return { ok: true, issued: issued + count };
    })();
  }

  /** Gives back a reservation whose envelopes could not be created. */
  releaseEnvelopes(txHash: string, count: number): void {
    this.db
      .prepare(
        `UPDATE purchase_requests SET envelopes_issued = MAX(envelopes_issued - ?, 0), updated_at = ?
         WHERE tx_hash = ?`,
      )
      .run(count, new Date().toISOString(), txHash.toLowerCase());
  }

  recordEnvelopes(txHash: string, batchId: string, addresses: string[]): void {
    const insert = this.db.prepare(
      'INSERT INTO envelopes (tx_hash, address, batch_id, issued_at) VALUES (?, ?, ?, ?)',
    );
    const issuedAt = new Date().toISOString();
    this.db.transaction(() => {
      for (const address of addresses) insert.run(txHash.toLowerCase(), address, batchId, issuedAt);
    })();
  }

  /** Every (treasury, taxBps) a clone of the factory was created with, as seen so far. */
  splitterTerms(): SplitterTerms[] {
    const rows = this.db.prepare('SELECT treasury, tax_bps FROM splitter_terms').all() as {
      treasury: string;
      tax_bps: number;
    }[];
    return rows.map((r) => ({ treasury: r.treasury, taxBps: r.tax_bps }));
  }

  /** Stores the terms seen in one scanned block range and advances the checkpoint atomically. */
  recordWatchedRange(toBlock: number, terms: SplitterTerms[]): void {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO splitter_terms (treasury, tax_bps) VALUES (?, ?)',
    );
    this.db.transaction(() => {
      for (const t of terms) insert.run(t.treasury, t.taxBps);
      this.db
        .prepare(
          `INSERT INTO watcher_state (key, value) VALUES ('checkpoint', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(toBlock);
    })();
  }

  watcherCheckpoint(): number | null {
    const row = this.db
      .prepare("SELECT value FROM watcher_state WHERE key = 'checkpoint'")
      .get() as { value: number } | undefined;
    return row?.value ?? null;
  }

  close(): void {
    this.db.close();
  }
}
