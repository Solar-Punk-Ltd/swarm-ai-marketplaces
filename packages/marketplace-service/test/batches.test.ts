import { BatchId, Duration } from '@ethersphere/bee-js';
import { BatchManager, type BatchBee } from '../src/batches.js';
import { Store } from '../src/db.js';

const BATCH = 'ba'.repeat(32);
const OPTIONS = { sizeMb: 1, ttlDays: 30, retryAfterSeconds: 60 };
const LIVE = { usable: true, duration: Duration.fromDays(30) };

type FakeBee = BatchBee & { buyStorage: jest.Mock; getPostageBatch: jest.Mock };

function fakeBee(overrides: { buyStorage?: jest.Mock; getPostageBatch?: jest.Mock } = {}): FakeBee {
  return {
    buyStorage: jest.fn(async () => new BatchId(BATCH)),
    getPostageBatch: jest.fn(async () => ({ usable: false, duration: Duration.fromDays(30) })),
    ...overrides,
  };
}

describe('BatchManager', () => {
  it('buys an immutable batch on the first request and asks the caller to retry', async () => {
    const bee = fakeBee();
    const store = new Store(':memory:');
    const manager = new BatchManager(bee, store, OPTIONS);

    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
    await manager.idle();

    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
    expect(bee.buyStorage.mock.calls[0][2]).toMatchObject({
      immutableFlag: true,
      waitForUsable: false,
    });
    expect(store.getBatch('42')).toMatchObject({ batchId: BATCH, status: 'pending' });
  });

  it('does not buy twice while a purchase is in flight', async () => {
    let finish: (id: BatchId) => void = () => undefined;
    const bee = fakeBee({ buyStorage: jest.fn(() => new Promise<BatchId>((r) => (finish = r))) });
    const manager = new BatchManager(bee, new Store(':memory:'), OPTIONS);

    await manager.usableBatch(42n);
    await manager.usableBatch(42n);
    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
    finish(new BatchId(BATCH));
    await manager.idle();
  });

  it('keeps one batch per seller', async () => {
    const bee = fakeBee();
    const manager = new BatchManager(bee, new Store(':memory:'), OPTIONS);
    await manager.usableBatch(1n);
    await manager.usableBatch(2n);
    await manager.idle();
    expect(bee.buyStorage).toHaveBeenCalledTimes(2);
  });

  it('returns the batch once Bee reports it usable', async () => {
    const bee = fakeBee();
    const manager = new BatchManager(bee, new Store(':memory:'), OPTIONS);
    await manager.usableBatch(42n);
    await manager.idle();

    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 }); // not usable yet
    bee.getPostageBatch.mockResolvedValue(LIVE);
    expect(await manager.usableBatch(42n)).toEqual({ batchId: BATCH });
    expect(await manager.usableBatch(42n)).toEqual({ batchId: BATCH });
    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
  });

  it('replaces a usable batch once it has expired, whatever the top-up policy', async () => {
    const store = new Store(':memory:');
    store.setBatch('42', 'usable', BATCH);
    const bee = fakeBee({
      getPostageBatch: jest.fn(async () => ({ usable: true, duration: Duration.fromSeconds(0) })),
    });
    const manager = new BatchManager(bee, store, OPTIONS);

    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
    await manager.idle();
    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
    expect(store.getBatch('42')).toMatchObject({ status: 'pending' });
  });

  it('replaces a usable batch Bee no longer knows (404)', async () => {
    const store = new Store(':memory:');
    store.setBatch('42', 'usable', BATCH);
    const bee = fakeBee({
      getPostageBatch: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('gone'), { status: 404 })),
    });
    const manager = new BatchManager(bee, store, OPTIONS);

    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
    await manager.idle();
    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps a usable batch on a transient Bee error', async () => {
    const store = new Store(':memory:');
    store.setBatch('42', 'usable', BATCH);
    const bee = fakeBee({
      getPostageBatch: jest.fn().mockRejectedValue(new Error('socket hang up')),
    });
    const manager = new BatchManager(bee, store, OPTIONS);

    expect(await manager.usableBatch(42n)).toEqual({ batchId: BATCH });
    expect(bee.buyStorage).not.toHaveBeenCalled();
  });

  it('treats a batch Bee does not know yet as not usable', async () => {
    const bee = fakeBee();
    const manager = new BatchManager(bee, new Store(':memory:'), OPTIONS);
    await manager.usableBatch(42n);
    await manager.idle();

    bee.getPostageBatch.mockRejectedValueOnce(new Error('Request failed with status code 400'));
    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
    bee.getPostageBatch.mockResolvedValue(LIVE);
    expect(await manager.usableBatch(42n)).toEqual({ batchId: BATCH });
  });

  it('replaces a pending batch that expired before its first use', async () => {
    const store = new Store(':memory:');
    store.setBatch('42', 'pending', BATCH);
    const bee = fakeBee({
      getPostageBatch: jest.fn(async () => ({ usable: true, duration: Duration.fromSeconds(0) })),
      buyStorage: jest.fn(async () => new BatchId('cd'.repeat(32))),
    });
    const manager = new BatchManager(bee, store, OPTIONS);

    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
    await manager.idle();
    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
    expect(store.getBatch('42')).toMatchObject({ status: 'pending', batchId: 'cd'.repeat(32) });
  });

  it('replaces a pending batch Bee forgot long after the purchase, not a fresh one', async () => {
    const notFound = () => Object.assign(new Error('not found'), { status: 404 });
    const store = new Store(':memory:');
    store.setBatch('42', 'pending', BATCH);
    const bee = fakeBee({ getPostageBatch: jest.fn().mockRejectedValue(notFound()) });
    const manager = new BatchManager(bee, store, OPTIONS);

    // Just bought: a 404 may only mean Bee has not seen it on-chain yet.
    expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
    expect(bee.buyStorage).not.toHaveBeenCalled();

    jest.useFakeTimers({
      now: Date.now() + 2 * 3_600_000,
      doNotFake: ['nextTick', 'setImmediate'],
    });
    try {
      expect(await manager.usableBatch(42n)).toEqual({ retryAfter: 60 });
      await manager.idle();
    } finally {
      jest.useRealTimers();
    }
    expect(bee.buyStorage).toHaveBeenCalledTimes(1);
  });

  it('records a failed purchase and retries it on the next request', async () => {
    const bee = fakeBee({ buyStorage: jest.fn().mockRejectedValueOnce(new Error('no funds')) });
    bee.buyStorage.mockResolvedValue(new BatchId(BATCH));
    const store = new Store(':memory:');
    const manager = new BatchManager(bee, store, OPTIONS);

    await manager.usableBatch(42n);
    await manager.idle();
    expect(store.getBatch('42')).toMatchObject({ status: 'failed', error: 'no funds' });

    await manager.usableBatch(42n);
    await manager.idle();
    expect(store.getBatch('42')).toMatchObject({ status: 'pending', batchId: BATCH });
  });
});
