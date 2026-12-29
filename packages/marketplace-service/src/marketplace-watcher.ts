import type { SplitterCheck } from '@solarpunk/erc8004-adapter';
import type { SplitterTerms, Store } from './db.js';
import type { BatchProvisioning, OnboardingFee } from './marketplace-config.js';

export interface SplitterLinkLog {
  agentId: bigint;
  splitter: string | null; // null when the link was cleared or is malformed
  blockNumber: number;
}

export interface WatcherDeps {
  store: Store;
  latestBlock(): Promise<number>;
  /** The factory's terms right now — what the next clone will get. */
  factoryTerms(): Promise<SplitterTerms>;
  /** The factory's onboarding fee right now; null when it charges none. */
  onboardingFee?(): Promise<OnboardingFee | null>;
  /** Terms of every clone created in the range (factory `SplitterCreated`, paged). */
  splitterCreated(fromBlock: number, toBlock: number): Promise<SplitterTerms[]>;
  /** `agent_splitter` links set in the range (IdentityRegistry `MetadataSet`, paged). */
  splitterLinks(fromBlock: number, toBlock: number): Promise<SplitterLinkLog[]>;
  checkSplitter(agentId: bigint, splitter: string, payeesBlock: number): Promise<SplitterCheck>;
  /** Starts (or confirms) the agent's review batch. */
  provision(agentId: bigint): Promise<unknown>;
  /** Called with the full accepted set whenever it may have changed. */
  onTerms(terms: SplitterTerms[]): void;
  log?: (message: string) => void;
}

export interface WatcherOptions {
  // Factory deploy block. Unset → no history: the scan starts at the head on first run.
  startBlock?: number;
  confirmations: number;
  maxBlocksPerTick: number;
  provisioning: BatchProvisioning;
  pollMs: number;
}

/**
 * Follows the marketplace's own contracts:
 * - the terms every factory clone was created with, so a tax change does not turn earlier sellers'
 *   clones into `splitter_terms_mismatch` (clone terms are frozen at creation);
 * - in `registration` provisioning mode, agents linking a splitter of this marketplace, whose
 *   review batch is then bought right away instead of on their first review.
 */
export class MarketplaceWatcher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private current: SplitterTerms | null = null;
  private fee: OnboardingFee | null = null;

  constructor(
    private readonly deps: WatcherDeps,
    private readonly options: WatcherOptions,
  ) {}

  async tick(): Promise<{ caughtUp: boolean }> {
    const { store } = this.deps;
    const current = await this.deps.factoryTerms();
    this.current = current;
    if (this.deps.onboardingFee) this.fee = await this.deps.onboardingFee();
    const safeHead = (await this.deps.latestBlock()) - this.options.confirmations;
    const checkpoint = store.watcherCheckpoint();

    let caughtUp = true;
    if (checkpoint === null && this.options.startBlock === undefined) {
      store.recordWatchedRange(safeHead, []);
    } else {
      const from = (checkpoint ?? this.options.startBlock! - 1) + 1;
      if (from <= safeHead) {
        const to = Math.min(safeHead, from + this.options.maxBlocksPerTick - 1);
        const created = await this.deps.splitterCreated(from, to);
        // A clone created in this range may be linked in the same range: publish its terms first.
        this.publish(current, created);
        if (this.options.provisioning === 'registration') await this.provisionLinked(from, to);
        store.recordWatchedRange(to, created);
        caughtUp = to === safeHead;
      }
    }
    this.publish(current, []);
    return { caughtUp };
  }

  /** The factory's terms as of the last tick (null before the first). */
  get factoryTerms(): SplitterTerms | null {
    return this.current;
  }

  /** The factory's onboarding fee as of the last tick (null: none, or before the first tick). */
  get onboardingFee(): OnboardingFee | null {
    return this.fee;
  }

  /** Ticks until the scan reaches the head (startup: the accepted terms must be complete). */
  async catchUp(): Promise<void> {
    for (;;) {
      const { caughtUp } = await this.tick();
      if (caughtUp) return;
      this.deps.log?.(`catching up, at block ${this.deps.store.watcherCheckpoint()}`);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      let delay = this.options.pollMs;
      try {
        if (!(await this.tick()).caughtUp) delay = 0;
      } catch (err) {
        this.deps.log?.(`watcher tick failed: ${err instanceof Error ? err.message : String(err)}`);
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

  private publish(current: SplitterTerms, extra: SplitterTerms[]): void {
    const seen = new Map<string, SplitterTerms>();
    for (const t of [...this.deps.store.splitterTerms(), ...extra, current]) {
      seen.set(`${t.treasury.toLowerCase()}:${t.taxBps}`, t);
    }
    this.deps.onTerms([...seen.values()]);
  }

  private async provisionLinked(from: number, to: number): Promise<void> {
    // An agent may re-link within the range: only its last link counts.
    const latest = new Map<bigint, SplitterLinkLog>();
    for (const link of await this.deps.splitterLinks(from, to)) latest.set(link.agentId, link);

    for (const { agentId, splitter, blockNumber } of latest.values()) {
      if (!splitter) continue;
      // Same checks as PoP: only agents selling through a genuine, correctly-taxed clone of this
      // marketplace that belongs to them get a batch. (Clones are permissionless, so this still
      // lets anyone trigger a purchase by registering — the cost of this mode.)
      const check = await this.deps.checkSplitter(agentId, splitter, blockNumber);
      if (!check.ok) {
        this.deps.log?.(`agent ${agentId}: no review batch (${check.reason})`);
        continue;
      }
      await this.deps.provision(agentId);
      this.deps.log?.(`agent ${agentId}: review batch requested at registration`);
    }
  }
}
