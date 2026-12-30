import { Duration } from '@ethersphere/bee-js';
import { pendingBatchState } from './batches.js';
import type { BatchRow, BatchStatus } from './db.js';
import type { BatchTopUp } from './marketplace-config.js';
import type { SellerReputation } from './reputation.js';

/** The slice of Bee the top-up job needs (narrow, so tests can fake it). */
export interface TopUpBee {
  getPostageBatch(batchId: string): Promise<{ usable: boolean; duration: Duration }>;
  getDurationExtensionCost(
    batchId: string,
    duration: Duration,
  ): Promise<{ toDecimalString(): string }>;
  extendStorageDuration(batchId: string, duration: Duration): Promise<unknown>;
}

export interface TopUpDeps {
  bee: TopUpBee;
  store: {
    batchesInUse(): BatchRow[];
    setBatch(agentId: string, status: BatchStatus, batchId: string | null, error?: string): void;
    recordTopUp(agentId: string, error: string | null): void;
  };
  // The seller's reputation from the indexer (throws while it has no checkpoint). Absent = the
  // indexer is disabled, so the "reputation" policy cannot run.
  reputation?: (agentId: string) => Pick<SellerReputation, 'score' | 'popValidCount' | 'recency'>;
  now?: () => number; // ms, for tests
  log?: (message: string) => void;
}

export interface TopUpResult {
  extended: string[];
  skipped: string[];
  expired: string[];
  failed: string[];
}

const DAY_SECONDS = 86_400;
const MAX_TIMEOUT_MS = 2 ** 31 - 1; // setTimeout's limit

/**
 * Extends seller review batches before they expire, paid from the Bee node wallet (xBZZ).
 *
 * The marketplace config picks the policy: "all" keeps every seller's reviews alive, "reputation"
 * only those of sellers meeting the configured rules; the others expire, and with them the
 * reviews stored in their batch. Only duration is extended; capacity (dilution) is manual.
 */
export class BatchTopUpJob {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly deps: TopUpDeps,
    private readonly config: BatchTopUp,
  ) {}

  async tick(): Promise<TopUpResult> {
    const result: TopUpResult = { extended: [], skipped: [], expired: [], failed: [] };
    const { policy, thresholdDays, extendDays } = this.config;
    if (policy === 'none') return result;
    if (policy === 'reputation' && !this.deps.reputation) {
      this.deps.log?.('the "reputation" top-up policy needs the indexer; no batch extended');
      return result;
    }

    for (const row of this.deps.store.batchesInUse()) {
      const { agentId, batchId } = row;
      if (!batchId) continue;

      // Bought ahead of the seller's first review (registration provisioning): promote it here,
      // since no review may come before it would expire.
      if (row.status === 'pending') {
        const state = await pendingBatchState(this.deps.bee, row, this.deps.now?.());
        if (state === 'waiting') {
          result.skipped.push(agentId);
          continue;
        }
        if (state === 'gone') {
          this.expire(agentId, batchId, result);
          continue;
        }
        this.deps.store.setBatch(agentId, 'usable', batchId);
        this.deps.log?.(`agent ${agentId}: batch ${batchId} is usable`);
      }

      let remaining: number;
      try {
        remaining = (await this.deps.bee.getPostageBatch(batchId)).duration.toSeconds();
      } catch (err) {
        // Bee forgets a batch once it has expired; any other error may be transient.
        if ((err as { status?: number }).status === 404) {
          this.expire(agentId, batchId, result);
        } else {
          this.deps.log?.(`agent ${agentId}: batch ${batchId} not readable (${message(err)})`);
          result.failed.push(agentId);
        }
        continue;
      }
      if (remaining <= 0) {
        this.expire(agentId, batchId, result);
        continue;
      }
      if (remaining >= thresholdDays * DAY_SECONDS) {
        result.skipped.push(agentId);
        continue;
      }

      if (policy === 'reputation') {
        let unmet: string | null;
        try {
          unmet = this.unmetRule(this.deps.reputation!(agentId));
        } catch (err) {
          // No indexer checkpoint yet: try again next tick, the threshold leaves time.
          this.deps.log?.(`reputation unavailable (${message(err)}); top-ups wait for the indexer`);
          return result;
        }
        if (unmet) {
          this.deps.log?.(`agent ${agentId}: batch ${batchId} left to expire (${unmet})`);
          result.skipped.push(agentId);
          continue;
        }
      }

      const extension = Duration.fromDays(extendDays);
      try {
        const cost = await this.deps.bee
          .getDurationExtensionCost(batchId, extension)
          .then((bzz) => `${bzz.toDecimalString()} xBZZ`)
          .catch(() => 'unknown cost');
        await this.deps.bee.extendStorageDuration(batchId, extension);
        this.deps.store.recordTopUp(agentId, null);
        this.deps.log?.(
          `agent ${agentId}: batch ${batchId} extended by ${extendDays} days (${cost})`,
        );
        result.extended.push(agentId);
      } catch (err) {
        // E.g. the Bee wallet is out of xBZZ: retried next tick, the other sellers go on.
        this.deps.store.recordTopUp(agentId, message(err));
        this.deps.log?.(`agent ${agentId}: top-up of batch ${batchId} failed (${message(err)})`);
        result.failed.push(agentId);
      }
    }
    return result;
  }

  start(): void {
    if (this.running || this.config.policy === 'none') return;
    this.running = true;
    const delay = Math.min(this.config.checkHours * 3_600_000, MAX_TIMEOUT_MS);
    const loop = async () => {
      try {
        await this.tick();
      } catch (err) {
        this.deps.log?.(`top-up tick failed: ${message(err)}`);
      }
      if (this.running) this.timer = setTimeout(loop, delay);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The first rule the seller fails, or null when every configured rule holds. */
  private unmetRule(
    reputation: Pick<SellerReputation, 'score' | 'popValidCount' | 'recency'>,
  ): string | null {
    const { minScore, minPopValidCount, activeWithinDays } = this.config.rules;
    if (minScore !== undefined && (reputation.score === null || reputation.score < minScore)) {
      return `score ${reputation.score ?? 'none'} < ${minScore}`;
    }
    if (minPopValidCount !== undefined && reputation.popValidCount < minPopValidCount) {
      return `${reputation.popValidCount} counted reviews < ${minPopValidCount}`;
    }
    if (activeWithinDays !== undefined) {
      const now = this.deps.now?.() ?? Date.now();
      const newest = reputation.recency ? Date.parse(reputation.recency) : null;
      if (newest === null || now - newest > activeWithinDays * DAY_SECONDS * 1000) {
        return `no counted review in the last ${activeWithinDays} days`;
      }
    }
    return null;
  }

  private expire(agentId: string, batchId: string, result: TopUpResult): void {
    // The seller's next review buys a new batch (BatchManager treats "expired" as missing).
    this.deps.store.setBatch(agentId, 'expired', batchId);
    this.deps.log?.(`agent ${agentId}: batch ${batchId} has expired`);
    result.expired.push(agentId);
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
