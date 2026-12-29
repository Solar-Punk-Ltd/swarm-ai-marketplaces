import { Wallet } from 'ethers';
import type { SplitterCheck } from '@solarpunk/erc8004-adapter';
import { Store, type SplitterTerms } from '../src/db.js';
import type { OnboardingFee } from '../src/marketplace-config.js';
import {
  MarketplaceWatcher,
  termsMismatch,
  type DesiredTerms,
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

  describe('terms mismatch', () => {
    const HOUR = 60 * 60 * 1000;

    function watch(desiredTerms: DesiredTerms) {
      let now = 0;
      const warn = jest.fn();
      const log = jest.fn();
      const fee = { current: null as OnboardingFee | null };
      const terms = { current: NEW };
      const { watcher } = setup(
        {
          factoryTerms: jest.fn(async () => terms.current),
          onboardingFee: jest.fn(async () => fee.current),
          warn,
          log,
          now: () => now,
        },
        { desiredTerms, mismatchRepeatMs: 6 * HOUR, startBlock: undefined },
      );
      return {
        watcher,
        warn,
        log,
        fee,
        terms,
        advance: (ms: number) => {
          now += ms;
        },
      };
    }

    it('warns while the factory differs from the config: on change, then every few hours', async () => {
      const w = watch({ treasury, taxBps: 500 });

      await w.watcher.tick();
      expect(w.warn).toHaveBeenCalledTimes(1);
      expect(w.warn.mock.calls[0][0]).toContain('@300bps but the marketplace config asks for');

      w.advance(HOUR);
      await w.watcher.tick(); // unchanged: no spam
      expect(w.warn).toHaveBeenCalledTimes(1);

      w.advance(6 * HOUR);
      await w.watcher.tick(); // still there after the repeat interval
      expect(w.warn).toHaveBeenCalledTimes(2);

      w.fee.current = { asset: treasury, amount: 5n };
      await w.watcher.tick(); // a new difference: warn right away
      expect(w.warn).toHaveBeenCalledTimes(3);
      expect(w.warn.mock.calls[2][0]).toContain('charges 5 of');

      w.terms.current = OLD;
      w.fee.current = null;
      await w.watcher.tick(); // synced
      expect(w.warn).toHaveBeenCalledTimes(3);
      expect(w.log).toHaveBeenCalledWith('The factory terms now match the marketplace config.');
    });

    it('stays quiet when they match', async () => {
      const w = watch({ treasury: treasury.toLowerCase(), taxBps: 300 });
      await w.watcher.tick();
      w.advance(24 * HOUR);
      await w.watcher.tick();
      expect(w.warn).not.toHaveBeenCalled();
      expect(w.log).not.toHaveBeenCalled();
    });
  });
});

describe('termsMismatch', () => {
  const asset = Wallet.createRandom().address;

  it('compares treasury case-insensitively, and fees by amount and asset', () => {
    expect(termsMismatch({ treasury: treasury.toLowerCase(), taxBps: 300 }, NEW, null)).toBeNull();
    expect(termsMismatch({}, NEW, null)).toBeNull();
    expect(termsMismatch({ onboardingFee: { asset, amount: 0n } }, NEW, null)).toBeNull();
    expect(termsMismatch({ taxBps: 500 }, NEW, null)).toContain('SyncTerms');
    expect(termsMismatch({}, NEW, { asset, amount: 1n })).toContain('charges 1 of');
    expect(
      termsMismatch({ onboardingFee: { asset: treasury, amount: 1n } }, NEW, { asset, amount: 1n }),
    ).toContain('for onboarding');
  });
});
