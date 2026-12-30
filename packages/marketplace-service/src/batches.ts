import { Duration, Size, type BatchId, type PostageBatchOptions } from '@ethersphere/bee-js';
import type { BatchRow, Store } from './db.js';

/** The slice of Bee the batch manager needs (narrow, so tests can fake it). */
export interface BatchBee {
  buyStorage(size: Size, duration: Duration, options?: PostageBatchOptions): Promise<BatchId>;
  getPostageBatch(batchId: string): Promise<{ usable: boolean; duration: Duration }>;
}

export type BatchLookup = { batchId: string } | { retryAfter: number };

// How long after a purchase a 404 from Bee is still read as "not seen on-chain yet" rather than
// "expired and forgotten". A new batch is usable within minutes.
export const PENDING_GRACE_SECONDS = 3_600;

/**
 * Where a bought-but-not-yet-usable batch stands. Shared by the batch manager and the top-up job,
 * so a batch bought ahead of its first review (registration provisioning) is promoted, extended
 * and, once gone, replaced even if no review ever asks for it first.
 */
export async function pendingBatchState(
  bee: Pick<BatchBee, 'getPostageBatch'>,
  row: Pick<BatchRow, 'batchId' | 'updatedAt'>,
  now = Date.now(),
): Promise<'usable' | 'waiting' | 'gone'> {
  try {
    const batch = await bee.getPostageBatch(row.batchId!);
    if (!batch.usable) return 'waiting';
    return batch.duration.toSeconds() > 0 ? 'usable' : 'gone';
  } catch (err) {
    // Bee answers 400 for a batch it has bought but not yet seen on-chain, and 404 once an
    // expired batch is forgotten. Only trust a 404 well after the purchase; anything else may be
    // transient.
    const age = now - Date.parse(row.updatedAt);
    return (err as { status?: number }).status === 404 && age > PENDING_GRACE_SECONDS * 1000
      ? 'gone'
      : 'waiting';
  }
}

/**
 * One marketplace-owned postage batch per seller, bought lazily on the seller's first review.
 *
 * Batches are immutable: a mutable batch overwrites old chunks once full, which would break older
 * reviews' feed indexes. A new batch takes several blocks to become usable, so the purchase runs
 * in the background and callers get `retryAfter` until it is. The batch key is the Bee node's
 * own: sellers never get a write path to it. Extending batches before they expire is
 * `batch-topup.ts`.
 */
export class BatchManager {
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    private readonly bee: BatchBee,
    private readonly store: Store,
    private readonly options: { sizeMb: number; ttlDays: number; retryAfterSeconds: number },
  ) {}

  async usableBatch(agentId: bigint): Promise<BatchLookup> {
    const key = agentId.toString();
    const row = this.store.getBatch(key);

    if (row?.status === 'usable' && row.batchId) {
      // A batch dies at the end of its TTL unless topped up: replace it instead of handing out
      // envelopes no upload can use.
      if (!(await this.hasExpired(row.batchId))) return { batchId: row.batchId };
      this.store.setBatch(key, 'expired', row.batchId);
    }

    if (row?.status === 'pending' && row.batchId) {
      const state = await pendingBatchState(this.bee, row);
      if (state === 'usable') {
        this.store.setBatch(key, 'usable', row.batchId);
        return { batchId: row.batchId };
      }
      if (state === 'waiting') return this.retry();
      // Bought but never used, and expired meanwhile: buy a new one below.
      this.store.setBatch(key, 'expired', row.batchId);
    }

    // No batch yet, a failed purchase, an expired batch (not topped up), or a purchase interrupted
    // by a restart: (re)start it.
    if (!this.inflight.has(key)) this.startPurchase(key);
    return this.retry();
  }

  /** Resolves once any purchase in flight has settled (tests / graceful shutdown). */
  async idle(): Promise<void> {
    await Promise.all([...this.inflight.values()]);
  }

  private startPurchase(agentId: string): void {
    this.store.setBatch(agentId, 'pending', null);
    const purchase = this.bee
      .buyStorage(
        Size.fromMegabytes(this.options.sizeMb),
        Duration.fromDays(this.options.ttlDays),
        {
          immutableFlag: true,
          waitForUsable: false,
          label: `reviews-agent-${agentId}`,
        },
      )
      .then((batchId) => this.store.setBatch(agentId, 'pending', batchId.toHex()))
      .catch((err: unknown) =>
        this.store.setBatch(
          agentId,
          'failed',
          null,
          err instanceof Error ? err.message : String(err),
        ),
      )
      .finally(() => this.inflight.delete(agentId));
    this.inflight.set(agentId, purchase);
  }

  /** True only when Bee says so; a transient error keeps the batch (the upload would tell). */
  private async hasExpired(batchId: string): Promise<boolean> {
    try {
      return (await this.bee.getPostageBatch(batchId)).duration.toSeconds() <= 0;
    } catch (err) {
      // Bee forgets a batch once it has expired.
      return (err as { status?: number }).status === 404;
    }
  }

  private retry(): BatchLookup {
    return { retryAfter: this.options.retryAfterSeconds };
  }
}
