import { BatchId, Duration } from '@ethersphere/bee-js';
import { BatchTopUpJob, type TopUpBee, type TopUpDeps } from '../src/batch-topup.js';
import { BatchManager } from '../src/batches.js';
import { Store } from '../src/db.js';
import type { BatchTopUp } from '../src/marketplace-config.js';

const NOW = Date.parse('2026-12-29T00:00:00Z');
const DAY = 86_400_000;
const batchOf = (agentId: string) => agentId.padStart(64, '0');

const ALL: BatchTopUp = {
  policy: 'all',
  thresholdDays: 14,
  extendDays: 30,
  checkHours: 24,
  rules: {},
};
const REPUTATION: BatchTopUp = {
  ...ALL,
  policy: 'reputation',
  rules: { minScore: 60, minPopValidCount: 2, activeWithinDays: 180 },
};

type Reputation = ReturnType<NonNullable<TopUpDeps['reputation']>>;
const GOOD: Reputation = {
  score: 80,
  popValidCount: 3,
  recency: new Date(NOW - 10 * DAY).toISOString(),
};

/** A store holding a usable batch per agent, and a Bee answering each batch's remaining days. */
function setup(remainingDays: Record<string, number>, reputation?: TopUpDeps['reputation']) {
  const store = new Store(':memory:');
  for (const agentId of Object.keys(remainingDays)) {
    store.setBatch(agentId, 'usable', batchOf(agentId));
  }
  const bee = {
    getPostageBatch: jest.fn(async (batchId: string) => {
      const agentId = Object.keys(remainingDays).find((a) => batchOf(a) === batchId)!;
      return { usable: true, duration: Duration.fromSeconds(remainingDays[agentId] * 86_400) };
    }),
    getDurationExtensionCost: jest.fn(async () => ({ toDecimalString: () => '0.01' })),
    extendStorageDuration: jest.fn(async (batchId: string) => batchId),
  } satisfies TopUpBee;
  const deps: TopUpDeps = { bee, store, reputation, now: () => NOW };
  return { store, bee, deps };
}

describe('BatchTopUpJob', () => {
  it('extends batches below the threshold and leaves the others', async () => {
    const { bee, store, deps } = setup({ '1': 5, '2': 60 });
    const result = await new BatchTopUpJob(deps, ALL).tick();

    expect(result).toMatchObject({ extended: ['1'], skipped: ['2'] });
    expect(bee.extendStorageDuration).toHaveBeenCalledTimes(1);
    expect(bee.extendStorageDuration.mock.calls[0][0]).toBe(batchOf('1'));
    expect((bee.extendStorageDuration.mock.calls[0] as unknown[])[1]).toEqual(
      Duration.fromDays(30),
    );
    expect(store.getBatch('1')?.toppedUpAt).not.toBeNull();
    expect(store.getBatch('2')?.toppedUpAt).toBeNull();
  });

  it('"all" extends every seller, whatever their reputation', async () => {
    const reputation = jest.fn(
      (): Reputation => ({ score: null, popValidCount: 0, recency: null }),
    );
    const { deps } = setup({ '1': 5, '2': 1 }, reputation);
    const result = await new BatchTopUpJob(deps, ALL).tick();
    expect(result.extended).toEqual(['1', '2']);
    expect(reputation).not.toHaveBeenCalled();
  });

  it('"none" does nothing', async () => {
    const { bee, deps } = setup({ '1': 5 });
    await new BatchTopUpJob(deps, { ...ALL, policy: 'none' }).tick();
    expect(bee.getPostageBatch).not.toHaveBeenCalled();
  });

  it('"reputation" extends only sellers meeting every rule', async () => {
    const reputations: Record<string, Reputation> = {
      '1': GOOD,
      '2': { ...GOOD, score: 40 },
      '3': { ...GOOD, score: null, popValidCount: 0, recency: null },
      '4': { ...GOOD, popValidCount: 1 },
      '5': { ...GOOD, recency: new Date(NOW - 200 * DAY).toISOString() },
    };
    const { bee, deps } = setup(
      { '1': 5, '2': 5, '3': 5, '4': 5, '5': 5 },
      (agentId) => reputations[agentId],
    );
    const result = await new BatchTopUpJob(deps, REPUTATION).tick();

    expect(result.extended).toEqual(['1']);
    expect(result.skipped).toEqual(['2', '3', '4', '5']);
    expect(bee.extendStorageDuration).toHaveBeenCalledTimes(1);
  });

  it('applies only the rules that are set', async () => {
    const { deps } = setup({ '1': 5 }, () => ({ ...GOOD, score: 10, popValidCount: 1 }));
    const job = new BatchTopUpJob(deps, { ...REPUTATION, rules: { activeWithinDays: 30 } });
    expect((await job.tick()).extended).toEqual(['1']);
  });

  it('"reputation" waits while the indexer has no checkpoint, and without an indexer', async () => {
    const noCheckpoint = () => {
      throw new Error('The indexer has not completed its first pass');
    };
    const { bee, deps } = setup({ '1': 5 }, noCheckpoint);
    expect((await new BatchTopUpJob(deps, REPUTATION).tick()).extended).toEqual([]);

    const withoutIndexer = setup({ '1': 5 });
    expect((await new BatchTopUpJob(withoutIndexer.deps, REPUTATION).tick()).extended).toEqual([]);
    expect(bee.extendStorageDuration).not.toHaveBeenCalled();
    expect(withoutIndexer.bee.extendStorageDuration).not.toHaveBeenCalled();
  });

  it('keeps going when one top-up fails, and retries it next tick', async () => {
    const { bee, store, deps } = setup({ '1': 5, '2': 5 });
    bee.extendStorageDuration.mockRejectedValueOnce(new Error('insufficient xBZZ'));
    const job = new BatchTopUpJob(deps, ALL);

    expect(await job.tick()).toMatchObject({ failed: ['1'], extended: ['2'] });
    expect(store.getBatch('1')).toMatchObject({ status: 'usable', error: 'insufficient xBZZ' });

    expect((await job.tick()).extended).toEqual(['1', '2']);
    expect(store.getBatch('1')).toMatchObject({ error: null });
  });

  it('marks a batch Bee no longer knows as expired; the next review buys a new one', async () => {
    const { bee, store, deps } = setup({ '1': 5 });
    bee.getPostageBatch.mockRejectedValueOnce(
      Object.assign(new Error('not found'), { status: 404 }),
    );

    expect((await new BatchTopUpJob(deps, ALL).tick()).expired).toEqual(['1']);
    expect(store.getBatch('1')?.status).toBe('expired');

    const newBatch = 'cd'.repeat(32);
    const manager = new BatchManager(
      {
        buyStorage: jest.fn(async () => new BatchId(newBatch)),
        getPostageBatch: jest.fn(async () => ({ usable: true, duration: Duration.fromDays(30) })),
      },
      store,
      { sizeMb: 1, ttlDays: 30, retryAfterSeconds: 60 },
    );
    expect(await manager.usableBatch(1n)).toEqual({ retryAfter: 60 });
    await manager.idle();
    expect(await manager.usableBatch(1n)).toEqual({ batchId: newBatch });
  });

  it('does not mark a batch expired on a transient Bee error', async () => {
    const { bee, store, deps } = setup({ '1': 5 });
    bee.getPostageBatch.mockRejectedValueOnce(new Error('socket hang up'));
    expect((await new BatchTopUpJob(deps, ALL).tick()).failed).toEqual(['1']);
    expect(store.getBatch('1')?.status).toBe('usable');
  });

  describe('batches bought ahead of the first review (still pending)', () => {
    it('promotes a pending batch once usable and extends it like any other', async () => {
      const { bee, store, deps } = setup({ '1': 5 });
      store.setBatch('1', 'pending', batchOf('1'));

      expect((await new BatchTopUpJob(deps, ALL).tick()).extended).toEqual(['1']);
      expect(store.getBatch('1')?.status).toBe('usable');
      expect(bee.extendStorageDuration).toHaveBeenCalledTimes(1);
    });

    it('leaves a pending batch Bee does not report usable yet', async () => {
      const { bee, store, deps } = setup({ '1': 5 });
      store.setBatch('1', 'pending', batchOf('1'));
      bee.getPostageBatch.mockResolvedValueOnce({ usable: false, duration: Duration.fromDays(5) });

      expect((await new BatchTopUpJob(deps, ALL).tick()).skipped).toEqual(['1']);
      expect(store.getBatch('1')?.status).toBe('pending');
      expect(bee.extendStorageDuration).not.toHaveBeenCalled();
    });

    it('expires a pending batch Bee has forgotten, but not right after the purchase', async () => {
      const notFound = () => Object.assign(new Error('not found'), { status: 404 });
      const { bee, store, deps } = setup({ '1': 5 });
      store.setBatch('1', 'pending', batchOf('1'));
      const boughtAt = Date.parse(store.getBatch('1')!.updatedAt);

      bee.getPostageBatch.mockRejectedValueOnce(notFound());
      const fresh = new BatchTopUpJob({ ...deps, now: () => boughtAt + 60_000 }, ALL);
      expect((await fresh.tick()).skipped).toEqual(['1']);
      expect(store.getBatch('1')?.status).toBe('pending');

      bee.getPostageBatch.mockRejectedValueOnce(notFound());
      const later = new BatchTopUpJob({ ...deps, now: () => boughtAt + 2 * 3_600_000 }, ALL);
      expect((await later.tick()).expired).toEqual(['1']);
      expect(store.getBatch('1')?.status).toBe('expired');
    });

    it('ignores a purchase still in flight (no batch id yet)', async () => {
      const { bee, store, deps } = setup({});
      store.setBatch('1', 'pending', null);
      expect(await new BatchTopUpJob(deps, ALL).tick()).toMatchObject({
        extended: [],
        skipped: [],
      });
      expect(bee.getPostageBatch).not.toHaveBeenCalled();
    });
  });
});
