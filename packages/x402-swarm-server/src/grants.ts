import { Bee } from '@ethersphere/bee-js';
import { writeItemState, type CatalogItemState } from '@solarpunk/swarm-catalog';
import type { ServerConfig } from './config.js';
import { PurchaseError } from './errors.js';
import { grantActAccess, type GrantResult } from './act.js';

export interface RetryPolicy {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_STATE_FEED_RETRY: RetryPolicy = {
  attempts: 8,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
};
// The grant runs while the consumer's request is open, so its budget is much shorter than the
// state feed's: 5 attempts ≈ 7.5 s of backoff before `act_grant_failed`.
export const DEFAULT_ACT_GRANT_RETRY: RetryPolicy = {
  attempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const backoff = (policy: RetryPolicy, attempt: number): number =>
  Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);

export interface IssuedGrant {
  grant: GrantResult;
  grantedAt: string;
}

// Per-item coordination of ACT grants and state-feed writes.
//
// Every grant patches the item's grantee list from the previous `granteeRef`. Two overlapping
// purchases that both patch from the same snapshot would fork the list, and whichever state write
// lands last drops the other buyer. So, per item:
//   - grants are serialized (one at a time, in arrival order);
//   - each grant starts from the latest state this process knows of — its own last grant — unless
//     the state feed carries something newer (e.g. an administrative write);
//   - state-feed writes are chained and always write the latest known state, so an older state
//     never overwrites a newer one.
//
// The coordination is in memory: it assumes ONE server process per state-feed signer. Running
// several replicas against the same items would need a shared lock (or a single grant worker).
export class GrantCoordinator {
  private readonly grantLocks = new Map<string, Promise<unknown>>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private readonly latest = new Map<string, CatalogItemState>();
  private readonly written = new Map<string, CatalogItemState>();

  constructor(
    private readonly bee: Bee,
    private readonly config: ServerConfig,
  ) {}

  // Step 10 under the per-item lock, retried with backoff (§11.5: the publisher MUST retry).
  // `feedState` is what the caller read from the state feed. Throws `act_grant_failed` once the
  // retry budget is exhausted.
  grant(
    itemId: string,
    feedState: CatalogItemState,
    granteePublicKey: string,
  ): Promise<IssuedGrant> {
    return this.withItemLock(itemId, async () => {
      const base = this.baseState(itemId, feedState);
      const grant = await this.grantWithRetry(itemId, base, granteePublicKey);
      const grantedAt = new Date().toISOString();
      // `...base` carries `catalogRootAtUpdate` / `version` / `lifecycle` forward.
      this.latest.set(itemId, {
        ...base,
        actHistoryRef: grant.actHistoryRef,
        granteeRef: grant.granteeRef,
        dateModified: grantedAt,
      });
      return { grant, grantedAt };
    });
  }

  // Step 11: queue a state-feed write for the item. Writes run one at a time per item, each
  // writing the latest state at the moment it runs; a queued write whose state was already written
  // by an earlier one is a no-op. Resolves when this write (or the one that covered it) finished;
  // never rejects.
  persist(itemId: string): Promise<void> {
    const prev = this.writeChains.get(itemId) ?? Promise.resolve();
    const next = prev.then(async () => {
      const state = this.latest.get(itemId);
      if (!state || state === this.written.get(itemId)) return;
      if (await this.writeStateWithRetry(state)) this.written.set(itemId, state);
    });
    this.writeChains.set(itemId, next);
    void next.finally(() => {
      if (this.writeChains.get(itemId) === next) this.writeChains.delete(itemId);
    });
    return next;
  }

  // The cached state is authoritative after this process's first grant, unless the feed shows a
  // strictly newer `dateModified` (a write from outside the purchase path).
  private baseState(itemId: string, feedState: CatalogItemState): CatalogItemState {
    const cached = this.latest.get(itemId);
    if (!cached) return feedState;
    const feedTime = Date.parse(feedState.dateModified);
    const cachedTime = Date.parse(cached.dateModified);
    return Number.isFinite(feedTime) && feedTime > cachedTime ? feedState : cached;
  }

  private async withItemLock<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.grantLocks.get(itemId) ?? Promise.resolve();
    const run = prev.then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.grantLocks.set(itemId, settled);
    void settled.then(() => {
      if (this.grantLocks.get(itemId) === settled) this.grantLocks.delete(itemId);
    });
    return run;
  }

  private async grantWithRetry(
    itemId: string,
    base: CatalogItemState,
    granteePublicKey: string,
  ): Promise<GrantResult> {
    const policy = this.config.actGrantRetry ?? DEFAULT_ACT_GRANT_RETRY;
    for (let attempt = 1; ; attempt++) {
      try {
        const grant = await grantActAccess(
          this.bee,
          this.config.postageBatchId,
          base.granteeRef,
          base.actHistoryRef,
          granteePublicKey,
        );
        if (attempt > 1) {
          console.info(`[act_grant] item ${itemId}: granted after ${attempt} attempts`);
        }
        return grant;
      } catch (err) {
        if (attempt >= policy.attempts) {
          console.error(
            `[act_grant_failed] item ${itemId}: exhausted ${policy.attempts} attempts; ` +
              `payment settled, consumer must re-trigger the grant:`,
            err,
          );
          throw new PurchaseError('act_grant_failed', 'ACT grant failed after settlement', {
            reason: err instanceof Error ? err.message : String(err),
            attempts: policy.attempts,
          });
        }
        console.error(
          `[act_grant] item ${itemId}: attempt ${attempt}/${policy.attempts} failed, retrying:`,
          err,
        );
        await sleep(backoff(policy, attempt));
      }
    }
  }

  // Advance the per-item state feed, retrying with exponential backoff until it converges (§14.1).
  // The ACT grant is already issued when this runs, so a failure never affects the consumer — but
  // the publisher's on-Swarm record MUST catch up. Never throws: on exhaustion it logs
  // `state_feed_failed` and returns false; the next grant's write for the item carries the latest
  // state, so it also repairs this one. Durable retry across restarts is out of scope.
  private async writeStateWithRetry(state: CatalogItemState): Promise<boolean> {
    const policy = this.config.stateFeedRetry ?? DEFAULT_STATE_FEED_RETRY;
    for (let attempt = 1; attempt <= policy.attempts; attempt++) {
      try {
        await writeItemState(
          this.bee,
          this.config.itemStateFeedPk,
          this.config.catalogFeedOwner,
          state,
          this.config.postageBatchId,
        );
        if (attempt > 1) {
          console.info(`[state_feed] item ${state.itemId}: converged after ${attempt} attempts`);
        }
        return true;
      } catch (err) {
        if (attempt === policy.attempts) {
          console.error(
            `[state_feed_failed] item ${state.itemId}: exhausted ${policy.attempts} attempts; ` +
              `grant already issued, manual reconciliation required:`,
            err,
          );
          return false;
        }
        console.error(
          `[state_feed] item ${state.itemId}: write attempt ${attempt}/${policy.attempts} failed, retrying:`,
          err,
        );
        await sleep(backoff(policy, attempt));
      }
    }
    return false;
  }
}
