import { Wallet } from 'ethers';
import type { SplitterCheck } from '@solarpunk/erc8004-adapter';
import { Store, type SplitterTerms } from '../src/db.js';
import type { OnboardingFee } from '../src/marketplace-config.js';
import {
  MarketplaceWatcher,
  type SplitterLinkLog,
  type WatcherDeps,
  type WatcherOptions,
} from '../src/marketplace-watcher.js';

const treasury = Wallet.createRandom().address;
const OLD: SplitterTerms = { treasury, taxBps: 500 };
const NEW: SplitterTerms = { treasury, taxBps: 300 };
const SPLITTER = Wallet.createRandom().address;

const OPTIONS: WatcherOptions = {
  startBlock: 100,
  confirmations: 0,
  maxBlocksPerTick: 50,
  provisioning: 'first_review',
  pollMs: 1000,
};

function setup(overrides: Partial<WatcherDeps> = {}, options: Partial<WatcherOptions> = {}) {
  let accepted: SplitterTerms[] = [];
  const deps = {
    store: new Store(':memory:'),
    latestBlock: jest.fn(async () => 199),
    factoryTerms: jest.fn(async () => NEW),
    // The clone made under the old rate sits in the second page of the scan.
    splitterCreated: jest.fn(async (from: number, to: number) =>
      from <= 160 && 160 <= to ? [OLD] : [],
    ),
    splitterLinks: jest.fn(async (): Promise<SplitterLinkLog[]> => []),
    checkSplitter: jest.fn(
      async (): Promise<SplitterCheck> => ({
        ok: true,
        info: { seller: SPLITTER, ...NEW },
      }),
    ),
    provision: jest.fn(async () => undefined),
    onTerms: (terms: SplitterTerms[]) => {
      accepted = terms;
    },
    ...overrides,
  };
  return {
    watcher: new MarketplaceWatcher(deps, { ...OPTIONS, ...options }),
    deps,
    accepted: () => accepted,
  };
}

describe('MarketplaceWatcher', () => {
  it('accepts the terms of every clone since the factory deploy, plus the current ones', async () => {
    const { watcher, deps, accepted } = setup();

    await watcher.catchUp();

    expect(deps.splitterCreated).toHaveBeenCalledWith(100, 149);
    expect(deps.splitterCreated).toHaveBeenCalledWith(150, 199);
    expect(accepted()).toEqual(expect.arrayContaining([OLD, NEW]));
    expect(accepted()).toHaveLength(2);
    expect(watcher.factoryTerms).toEqual(NEW);
    expect(deps.store.watcherCheckpoint()).toBe(199);
  });

  it('reads the onboarding fee each tick', async () => {
    const fee = { asset: treasury, amount: 25n };
    const onboardingFee = jest.fn(async (): Promise<OnboardingFee | null> => fee);
    const { watcher } = setup({ onboardingFee });

    expect(watcher.onboardingFee).toBeNull();
    await watcher.tick();
    expect(watcher.onboardingFee).toEqual(fee);

    onboardingFee.mockResolvedValueOnce(null);
    await watcher.tick();
    expect(watcher.onboardingFee).toBeNull();
  });

  it('keeps the scanned terms across restarts and resumes from the checkpoint', async () => {
    const first = setup();
    await first.watcher.catchUp();

    const { watcher, deps, accepted } = setup({ store: first.deps.store as Store });
    await watcher.tick();

    expect(deps.splitterCreated).not.toHaveBeenCalled(); // already at head
    expect(accepted()).toEqual(expect.arrayContaining([OLD, NEW]));
  });

  it('without a deploy block, starts at the head and accepts only the current terms', async () => {
    const { watcher, deps, accepted } = setup({}, { startBlock: undefined });

    await watcher.catchUp();

    expect(deps.splitterCreated).not.toHaveBeenCalled();
    expect(accepted()).toEqual([NEW]);
  });

  it('does not provision batches in first_review mode', async () => {
    const { watcher, deps } = setup();
    await watcher.catchUp();
    expect(deps.splitterLinks).not.toHaveBeenCalled();
    expect(deps.provision).not.toHaveBeenCalled();
  });

  it('in registration mode, provisions agents that link a valid clone — once per agent', async () => {
    const links: SplitterLinkLog[] = [
      { agentId: 1n, splitter: Wallet.createRandom().address, blockNumber: 110 },
      { agentId: 1n, splitter: SPLITTER, blockNumber: 120 }, // re-link: the last one counts
      { agentId: 2n, splitter: null, blockNumber: 120 }, // link cleared
      { agentId: 3n, splitter: SPLITTER, blockNumber: 130 },
    ];
    const checkSplitter = jest.fn(
      async (agentId: bigint): Promise<SplitterCheck> =>
        agentId === 3n
          ? { ok: false, reason: 'splitter_not_factory_clone' }
          : { ok: true, info: { seller: SPLITTER, ...NEW } },
    );
    const { watcher, deps } = setup(
      {
        splitterLinks: jest.fn(async (from: number) => (from === 100 ? links : [])),
        checkSplitter,
      },
      { provisioning: 'registration' },
    );

    await watcher.catchUp();

    expect(checkSplitter).toHaveBeenCalledWith(1n, SPLITTER, 120);
    expect(checkSplitter).toHaveBeenCalledTimes(2); // agents 1 and 3
    expect(deps.provision).toHaveBeenCalledTimes(1);
    expect(deps.provision).toHaveBeenCalledWith(1n);
  });

  it('does not advance the checkpoint when provisioning fails, so the range is retried', async () => {
    const { watcher, deps } = setup(
      {
        splitterLinks: jest.fn(async () => [{ agentId: 1n, splitter: SPLITTER, blockNumber: 100 }]),
        checkSplitter: jest.fn(async () => {
          throw new Error('rpc down');
        }),
      },
      { provisioning: 'registration' },
    );

    await expect(watcher.tick()).rejects.toThrow('rpc down');
    expect(deps.store.watcherCheckpoint()).toBeNull();
  });
});
