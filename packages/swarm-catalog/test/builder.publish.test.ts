// Happy-path coverage for SwarmCatalogBuilder.publish().
// bee-js is mocked so the flow runs without a live Bee node or real Mantaray.

jest.mock('@ethersphere/bee-js', () => {
  class MantarayNode {
    forks = new Map<string, string>();
    addFork = jest.fn((path: string, ref: string) => {
      this.forks.set(path, ref);
    });
    removeFork = jest.fn((path: string) => {
      this.forks.delete(path);
    });
    find = jest.fn();
    collect = jest.fn(() =>
      Array.from(this.forks.entries()).map(([fullPathString, ref]) => ({
        fullPathString,
        targetAddress: ref,
      })),
    );
    loadRecursively = jest.fn();
    saveRecursively = jest
      .fn()
      .mockResolvedValue({ reference: { toString: () => '1'.repeat(64) } });
    static unmarshal = jest.fn();
  }
  class PrivateKey {
    private readonly key: unknown;
    constructor(key: unknown) {
      this.key = key;
    }
    publicKey() {
      // Derive a deterministic, key-sensitive address so the builder's distinctness check
      // (catalog signer ≠ state signer) behaves like the real implementation.
      const hex = String(this.key).replace(/^0x/, '').padStart(40, '0').slice(-40);
      return { address: () => ({ toHex: () => hex }) };
    }
  }
  return { MantarayNode, PrivateKey };
});

import { MantarayNode } from '@ethersphere/bee-js';
import { SwarmCatalogBuilder } from '../src/builder';
import { CATALOG_FEED_TOPIC, stateFeedTopic } from '../src/feeds';
import { itemManifestPath, itemSamplePath } from '../src/paths';
import type { CatalogItem, CatalogItemState } from '../src/types';

const SIGNER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
// Distinct key for the hot (state feed) signer — the builder enforces the two differ.
const SIGNER2 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const BATCH = 'f'.repeat(64);
const REF = 'a'.repeat(64);
const REF2 = 'b'.repeat(64);
const PREV_ROOT = '9'.repeat(64);
const CATALOG_ROOT = '1'.repeat(64);
// Catalog feed owner as the mocked PrivateKey derives it from SIGNER (last 20 bytes of the key).
const CATALOG_OWNER = '0x' + SIGNER.slice(-40);

function pricedItem(): CatalogItem {
  return {
    id: REF,
    name: 'Priced',
    description: 'desc',
    content: { type: 'text', encodingFormat: 'text/plain' },
    storage: { reference: REF },
    payment: [
      { scheme: 'exact', chainId: 'eip155:84532', asset: 'x', amount: '1000000', payTo: '0xdead' },
    ],
    license: 'MIT',
    sample: { kind: 'subset', path: 'sample/p.txt' },
    lifecycle: 'active',
    dateAdded: '2026-06-01T00:00:00.000Z',
    dateModified: '2026-06-02T00:00:00.000Z',
  };
}

function secondPricedItem(): CatalogItem {
  return { ...pricedItem(), id: REF2, name: 'Priced 2', storage: { reference: REF2 } };
}

// State of a live item whose ACT refs have been advanced by purchases since its first publish.
function liveState(): CatalogItemState {
  return {
    itemId: REF,
    actHistoryRef: '33'.repeat(32),
    granteeRef: '44'.repeat(32),
    lifecycle: 'active',
    version: '1.0.0',
    catalogRootAtUpdate: PREV_ROOT,
    dateModified: '2026-06-10T00:00:00.000Z',
  };
}

interface FakeBeeOpts {
  // When set, the catalog feed read resolves this bare root ⇒ copy-on-write path.
  priorRoot?: string;
  // When set, the catalog feed read rejects with this error instead of a 404.
  catalogReadError?: unknown;
  // Existing per-item state feeds, keyed by itemId. Items not listed have no state feed (404).
  states?: Record<string, CatalogItemState>;
  // When set, every state feed read rejects with this error.
  stateReadError?: unknown;
  // Bytes returned by bee.downloadData (used by the in-place lifecycle update path).
  downloadData?: jest.Mock;
}

// What bee-js 12 throws when a feed has no update yet (BeeResponseError, HTTP 404).
function notFound(): Error {
  return Object.assign(new Error('Request failed with status code 404'), { status: 404 });
}

const STATE_REF_PREFIX = 'state:';

function fakeBee(opts: FakeBeeOpts = {}) {
  const uploadPayload = jest.fn().mockResolvedValue({ reference: { toString: () => 'feedtx' } });
  const uploadData = jest.fn().mockResolvedValue({ reference: { toString: () => 'blobref' } });
  // No priorRoot ⇒ catalog feed read 404s ⇒ builder starts from a fresh Mantaray (no unmarshal).
  const catalogDownload = jest.fn(() =>
    opts.priorRoot != null
      ? Promise.resolve({ payload: { toUtf8: () => opts.priorRoot } })
      : Promise.reject(opts.catalogReadError ?? notFound()),
  );
  // State feeds are routed by topic: the feed payload names the state blob, which downloadData
  // then resolves from opts.states.
  const stateTopics = new Map(
    Object.keys(opts.states ?? {}).map((itemId) => [stateFeedTopic(CATALOG_OWNER, itemId), itemId]),
  );
  const makeFeedReader = jest.fn((topic: string) => ({
    downloadPayload:
      topic === CATALOG_FEED_TOPIC
        ? catalogDownload
        : jest.fn(() => {
            if (opts.stateReadError) return Promise.reject(opts.stateReadError);
            const itemId = stateTopics.get(topic);
            if (!itemId) return Promise.reject(notFound());
            return Promise.resolve({ payload: { toUtf8: () => STATE_REF_PREFIX + itemId } });
          }),
  }));
  const itemDownload = opts.downloadData ?? jest.fn();
  const downloadData = jest.fn((ref: unknown) => {
    if (typeof ref === 'string' && ref.startsWith(STATE_REF_PREFIX)) {
      const state = opts.states?.[ref.slice(STATE_REF_PREFIX.length)];
      return Promise.resolve({ toUtf8: () => JSON.stringify(state) });
    }
    return itemDownload(ref);
  });
  return {
    bee: {
      uploadData,
      downloadData,
      makeFeedWriter: jest.fn().mockReturnValue({ uploadPayload }),
      makeFeedReader,
    } as never,
    uploadData,
    uploadPayload,
    downloadData,
    itemDownload,
  };
}

// The state JSON blobs the builder uploaded (writeItemState stringifies without indentation).
function uploadedStates(uploadData: jest.Mock): CatalogItemState[] {
  const states: CatalogItemState[] = [];
  for (const call of uploadData.mock.calls) {
    const payload = call[1];
    if (typeof payload !== 'string') continue;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (typeof parsed.actHistoryRef === 'string')
        states.push(parsed as unknown as CatalogItemState);
    } catch {
      // not JSON (e.g. sample bytes) — skip
    }
  }
  return states;
}

// A mock Mantaray instance returned by MantarayNode.unmarshal in copy-on-write tests,
// so assertions can target the manifest the builder mutates.
function makeManifest() {
  const forks = new Map<string, string>();
  return {
    forks, // exposed so tests can seed prior items before copy-on-write
    addFork: jest.fn((path: string, ref: string) => {
      forks.set(path, ref);
    }),
    removeFork: jest.fn((path: string) => {
      forks.delete(path);
    }),
    find: jest.fn(),
    collect: jest.fn(() =>
      Array.from(forks.entries()).map(([fullPathString, ref]) => ({
        fullPathString,
        targetAddress: ref,
      })),
    ),
    loadRecursively: jest.fn().mockResolvedValue(undefined),
    saveRecursively: jest.fn().mockResolvedValue({ reference: { toString: () => CATALOG_ROOT } }),
  };
}

// The patched item.jsonld re-uploaded by the in-place lifecycle path (fixtures name it "X").
function uploadedItemDoc(uploadData: jest.Mock): Record<string, unknown> {
  const payload = uploadData.mock.calls
    .map((call) => call[1] as unknown)
    .find((p): p is string => typeof p === 'string' && p.includes('"name": "X"'));
  return JSON.parse(payload ?? '{}') as Record<string, unknown>;
}

// Find the uploadData payload that parsed to the collection-level catalog.jsonld doc.
function findCatalogDoc(uploadData: jest.Mock): Record<string, unknown> | undefined {
  for (const call of uploadData.mock.calls) {
    const payload = call[1];
    if (typeof payload !== 'string') continue;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const type = parsed['@type'];
      if (Array.isArray(type) && type.includes('sc:DataCatalog')) return parsed;
    } catch {
      // not JSON (e.g. bare root) — skip
    }
  }
  return undefined;
}

// Wire MantarayNode.unmarshal (a jest.fn from the module mock) to resolve a given manifest.
function stubPriorManifest(manifest: ReturnType<typeof makeManifest>): void {
  (MantarayNode.unmarshal as unknown as jest.Mock).mockResolvedValue(manifest);
}

function makeBuilder(bee: unknown) {
  return new SwarmCatalogBuilder({
    bee: bee as never,
    catalogFeedSigner: SIGNER,
    itemStateFeedSigner: SIGNER2,
    postageBatchId: BATCH,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('publish — happy path', () => {
  it('publishes a priced item and returns root, feed tx, and state feeds', async () => {
    const { bee, uploadData, uploadPayload } = fakeBee();
    const builder = new SwarmCatalogBuilder({
      bee,
      catalogFeedSigner: SIGNER,
      itemStateFeedSigner: SIGNER2,
      postageBatchId: BATCH,
    });

    const item = pricedItem();
    builder.stageItem(item);
    builder.seedActState(REF, { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) });

    const result = await builder.publish();

    expect(result.catalogRoot).toBe(CATALOG_ROOT);
    expect(result.feedUpdateTxId).toBe('feedtx');
    expect(result.stateFeeds).toEqual([{ itemId: REF, reference: 'blobref' }]);

    // item.jsonld + catalog.jsonld + state JSON were uploaded.
    expect(uploadData).toHaveBeenCalled();
    // catalog feed update carries the bare Mantaray root.
    expect(uploadPayload).toHaveBeenCalledWith(BATCH, CATALOG_ROOT);
  });

  it('publishes multiple items with one state feed each', async () => {
    const { bee } = fakeBee();
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.stageItem(secondPricedItem());
    builder.seedActState(REF, { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) });
    builder.seedActState(REF2, { actHistoryRef: 'f'.repeat(64), granteeRef: 'd'.repeat(64) });

    const result = await builder.publish();

    expect(result.stateFeeds).toEqual([
      { itemId: REF, reference: 'blobref' },
      { itemId: REF2, reference: 'blobref' },
    ]);
  });
});

describe('publish — copy-on-write from a prior catalog', () => {
  it('loads and reuses the previous Mantaray when the feed has a root', async () => {
    const { bee } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.seedActState(REF, { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) });

    const result = await builder.publish();

    expect(MantarayNode.unmarshal as unknown as jest.Mock).toHaveBeenCalledWith(bee, PREV_ROOT);
    expect(manifest.loadRecursively).toHaveBeenCalled();
    // The new item is linked into the *existing* manifest (not a fresh one), with the §5.5
    // inline list-view metadata on its fork.
    expect(manifest.addFork).toHaveBeenCalledWith(itemManifestPath(REF), 'blobref', {
      'Content-Type': 'application/ld+json',
      Filename: 'item.jsonld',
      'swarm-cat:name': 'Priced',
      'swarm-cat:contentType': 'text',
      'swarm-cat:encodingFormat': 'text/plain',
      'swarm-cat:priceMinor': '1000000',
      'swarm-cat:priceAsset': 'x',
      'swarm-cat:tags': '',
      'swarm-cat:dateAdded': '2026-06-01T00:00:00.000Z',
      'swarm-cat:version': '',
      'swarm-cat:lifecycle': 'active',
    });
    expect(result.catalogRoot).toBe(CATALOG_ROOT);
  });

  it('rewrites the inline metadata when a live item is republished', async () => {
    const { bee } = fakeBee({ priorRoot: PREV_ROOT, states: { [REF]: liveState() } });
    const manifest = makeManifest();
    manifest.forks.set(itemManifestPath(REF), 'oldref');
    manifest.find.mockImplementation((path: string) =>
      manifest.forks.has(path) ? { targetAddress: manifest.forks.get(path) } : undefined,
    );
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageItem({
      ...pricedItem(),
      name: 'Renamed',
      version: '2.0.0',
      tags: ['vision', 'labelled'],
    });
    await builder.publish();

    expect(manifest.removeFork).toHaveBeenCalledWith(itemManifestPath(REF));
    expect(manifest.addFork).toHaveBeenCalledWith(
      itemManifestPath(REF),
      'blobref',
      expect.objectContaining({
        'swarm-cat:name': 'Renamed',
        'swarm-cat:version': '2.0.0',
        'swarm-cat:tags': 'vision,labelled',
      }),
    );
  });
});

describe('publish — mutation paths', () => {
  function seeded() {
    return { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) };
  }

  it('uploads sample bytes and links the sample fork', async () => {
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem()); // sample.path === 'sample/p.txt'
    builder.stageSampleData(REF, 'SAMPLE-BYTES');
    builder.seedActState(REF, seeded());

    await builder.publish();

    expect(uploadData).toHaveBeenCalledWith(BATCH, 'SAMPLE-BYTES');
    expect(manifest.addFork).toHaveBeenCalledWith(
      itemSamplePath(REF, 'sample/p.txt'),
      'blobref',
      null,
    );
  });

  it('removes every fork under /items/{id}/ (item.jsonld and samples) when staged for removal', async () => {
    const { bee } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    manifest.forks.set(itemManifestPath(REF), 'refA');
    manifest.forks.set(itemSamplePath(REF, 'sample/p.txt'), 'sampleA');
    manifest.forks.set(itemSamplePath(REF, 'sample/thumb.png'), 'thumbA');
    manifest.forks.set(itemManifestPath(REF2), 'refB');
    manifest.forks.set(itemSamplePath(REF2, 'sample/p.txt'), 'sampleB');
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageRemove(REF);
    await builder.publish();

    expect(manifest.removeFork).toHaveBeenCalledWith(itemManifestPath(REF));
    expect(manifest.removeFork).toHaveBeenCalledWith(itemSamplePath(REF, 'sample/p.txt'));
    expect(manifest.removeFork).toHaveBeenCalledWith(itemSamplePath(REF, 'sample/thumb.png'));
    // The other item and its sample are untouched.
    expect(Array.from(manifest.forks.keys()).filter((p) => p.startsWith('items/'))).toEqual([
      itemManifestPath(REF2),
      itemSamplePath(REF2, 'sample/p.txt'),
    ]);
  });

  it('warns and removes nothing for an item that is not in the catalog', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { bee } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageRemove(REF);
    await builder.publish();

    expect(manifest.removeFork).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`unknown item ${REF}`));
    warn.mockRestore();
  });

  it('updates lifecycle in place and pushes a state update carrying the ACT refs forward', async () => {
    const downloadData = jest.fn().mockResolvedValue({
      toUtf8: () =>
        JSON.stringify({
          lifecycle: 'active',
          name: 'X',
          dateModified: '2026-06-02T00:00:00.000Z',
        }),
    });
    const { bee, uploadData, uploadPayload } = fakeBee({
      priorRoot: PREV_ROOT,
      downloadData,
      states: { [REF]: liveState() },
    });
    const manifest = makeManifest();
    manifest.find.mockReturnValue({ targetAddress: Uint8Array.from([1, 2, 3]) });
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageLifecycle(REF, 'deprecated', { supersededBy: REF2 });
    const result = await builder.publish();

    expect(manifest.find).toHaveBeenCalledWith(itemManifestPath(REF));
    expect(downloadData).toHaveBeenCalled();
    // Re-uploaded item.jsonld carries the new lifecycle, supersededBy and a fresh dateModified.
    const itemDoc = uploadedItemDoc(uploadData);
    expect(itemDoc.lifecycle).toBe('deprecated');
    expect(itemDoc['swarm-cat:supersededBy']).toBe(REF2);
    expect(itemDoc.dateModified).not.toBe('2026-06-02T00:00:00.000Z');
    // The fork's inline metadata (§5.5) is rebuilt from the patched document.
    expect(manifest.addFork).toHaveBeenCalledWith(
      itemManifestPath(REF),
      'blobref',
      expect.objectContaining({
        'Content-Type': 'application/ld+json',
        Filename: 'item.jsonld',
        'swarm-cat:name': 'X',
        'swarm-cat:lifecycle': 'deprecated',
      }),
    );
    // §14.3 step 3: state feed updated with the new lifecycle; ACT refs and version carried forward.
    expect(uploadedStates(uploadData)).toEqual([
      {
        ...liveState(),
        lifecycle: 'deprecated',
        catalogRootAtUpdate: CATALOG_ROOT,
        dateModified: itemDoc.dateModified,
      },
    ]);
    expect(result.stateFeeds).toEqual([{ itemId: REF, reference: 'blobref' }]);
    expect(uploadPayload).toHaveBeenCalledWith(BATCH, CATALOG_ROOT);
    expect(uploadPayload).toHaveBeenCalledWith(BATCH, 'blobref');
  });

  it('clears supersededBy when an item moves back to active', async () => {
    const downloadData = jest.fn().mockResolvedValue({
      toUtf8: () =>
        JSON.stringify({ lifecycle: 'deprecated', name: 'X', 'swarm-cat:supersededBy': REF2 }),
    });
    const { bee, uploadData } = fakeBee({
      priorRoot: PREV_ROOT,
      downloadData,
      states: { [REF]: { ...liveState(), lifecycle: 'deprecated' } },
    });
    const manifest = makeManifest();
    manifest.find.mockReturnValue({ targetAddress: Uint8Array.from([1, 2, 3]) });
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageLifecycle(REF, 'active');
    await builder.publish();

    const itemDoc = uploadedItemDoc(uploadData);
    expect(itemDoc.lifecycle).toBe('active');
    expect(itemDoc).not.toHaveProperty('swarm-cat:supersededBy');
    expect(uploadedStates(uploadData)[0].lifecycle).toBe('active');
  });

  it('updates the catalog only (with a warning) when the item has no state feed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const downloadData = jest.fn().mockResolvedValue({
      toUtf8: () => JSON.stringify({ lifecycle: 'active', name: 'X' }),
    });
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT, downloadData });
    const manifest = makeManifest();
    manifest.find.mockReturnValue({ targetAddress: Uint8Array.from([1, 2, 3]) });
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageLifecycle(REF, 'retired');
    const result = await builder.publish();

    expect(uploadedItemDoc(uploadData).lifecycle).toBe('retired');
    expect(uploadedStates(uploadData)).toEqual([]);
    expect(result.stateFeeds).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no state feed'));
    warn.mockRestore();
  });

  it('rejects without updating any feed when the item.jsonld download fails', async () => {
    const downloadData = jest.fn().mockRejectedValue(new Error('bee down'));
    const { bee, uploadPayload } = fakeBee({
      priorRoot: PREV_ROOT,
      downloadData,
      states: { [REF]: liveState() },
    });
    const manifest = makeManifest();
    manifest.find.mockReturnValue({ targetAddress: Uint8Array.from([1, 2, 3]) });
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageLifecycle(REF, 'deprecated');
    await expect(builder.publish()).rejects.toThrow('bee down');
    expect(uploadPayload).not.toHaveBeenCalled();
  });

  it('warns and skips a lifecycle change for an unknown item', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { bee } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    manifest.find.mockReturnValue(undefined); // not present in the catalog
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageLifecycle(REF, 'deprecated');
    await builder.publish();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`unknown item ${REF}`));
    // The unknown item's fork is never repointed (only /catalog.jsonld is written).
    expect(manifest.addFork).not.toHaveBeenCalledWith(
      itemManifestPath(REF),
      expect.anything(),
      expect.anything(),
    );
    warn.mockRestore();
  });
});

describe('publish — existing per-item state', () => {
  const ORIGINAL_SEED = { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) };

  it('carries the current ACT refs forward when a live item is re-staged with its original seed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT, states: { [REF]: liveState() } });
    stubPriorManifest(makeManifest());
    const builder = makeBuilder(bee);

    builder.stageItem({ ...pricedItem(), version: '1.1.0', lifecycle: 'deprecated' });
    builder.seedActState(REF, ORIGINAL_SEED);
    await builder.publish();

    const [state] = uploadedStates(uploadData);
    expect(state.actHistoryRef).toBe(liveState().actHistoryRef);
    expect(state.granteeRef).toBe(liveState().granteeRef);
    // Only the catalog-level fields change.
    expect(state.lifecycle).toBe('deprecated');
    expect(state.version).toBe('1.1.0');
    expect(state.catalogRootAtUpdate).toBe(CATALOG_ROOT);
    expect(state.dateModified).not.toBe(liveState().dateModified);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring ACT seed'));
    warn.mockRestore();
  });

  it('does not require a seed for an item that already has state', async () => {
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT, states: { [REF]: liveState() } });
    stubPriorManifest(makeManifest());
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    const result = await builder.publish();

    expect(result.stateFeeds).toEqual([{ itemId: REF, reference: 'blobref' }]);
    expect(uploadedStates(uploadData)[0].actHistoryRef).toBe(liveState().actHistoryRef);
  });

  it('uses the seed for a new item with no state feed', async () => {
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT, states: { [REF]: liveState() } });
    stubPriorManifest(makeManifest());
    const builder = makeBuilder(bee);

    builder.stageItem(secondPricedItem());
    builder.seedActState(REF2, ORIGINAL_SEED);
    await builder.publish();

    expect(uploadedStates(uploadData)).toEqual([
      expect.objectContaining({ itemId: REF2, ...ORIGINAL_SEED, lifecycle: 'active' }),
    ]);
  });

  it('rejects with nothing written when a state feed read fails transiently', async () => {
    const transient = Object.assign(new Error('gateway timeout'), { status: 504 });
    const { bee, uploadData, uploadPayload } = fakeBee({
      priorRoot: PREV_ROOT,
      stateReadError: transient,
    });
    stubPriorManifest(makeManifest());
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.seedActState(REF, ORIGINAL_SEED);
    await expect(builder.publish()).rejects.toThrow('gateway timeout');
    expect(uploadData).not.toHaveBeenCalled();
    expect(uploadPayload).not.toHaveBeenCalled();
  });
});

describe('publish — reading the previous catalog', () => {
  function seeded() {
    return { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) };
  }

  it('starts a fresh Mantaray when the catalog feed was never published (404)', async () => {
    const { bee, uploadPayload } = fakeBee();
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.seedActState(REF, seeded());
    await builder.publish();

    expect(MantarayNode.unmarshal as unknown as jest.Mock).not.toHaveBeenCalled();
    expect(uploadPayload).toHaveBeenCalledWith(BATCH, CATALOG_ROOT);
  });

  it('rejects with nothing written on a transient catalog feed read error', async () => {
    const transient = Object.assign(new Error('socket hang up'), { status: 500 });
    const { bee, uploadData, uploadPayload } = fakeBee({ catalogReadError: transient });
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.seedActState(REF, seeded());
    await expect(builder.publish()).rejects.toThrow(/Could not read the current catalog feed/);
    expect(uploadData).not.toHaveBeenCalled();
    expect(uploadPayload).not.toHaveBeenCalled();
  });

  it('rejects with nothing written when the catalog feed payload is not a bare root', async () => {
    const { bee, uploadData, uploadPayload } = fakeBee({ priorRoot: '{"root":"abc"}' });
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.seedActState(REF, seeded());
    await expect(builder.publish()).rejects.toThrow(/bare 64-char hex Mantaray root/);
    expect(uploadData).not.toHaveBeenCalled();
    expect(uploadPayload).not.toHaveBeenCalled();
  });

  it('rejects with nothing written when the previous Mantaray cannot be loaded', async () => {
    const { bee, uploadData, uploadPayload } = fakeBee({ priorRoot: PREV_ROOT });
    (MantarayNode.unmarshal as unknown as jest.Mock).mockRejectedValueOnce(
      new Error('chunk timeout'),
    );
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.seedActState(REF, seeded());
    await expect(builder.publish()).rejects.toThrow('chunk timeout');
    expect(uploadData).not.toHaveBeenCalled();
    expect(uploadPayload).not.toHaveBeenCalled();
  });
});

describe('publish — catalog.jsonld itemCount (catalog-wide total)', () => {
  function seeded() {
    return { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) };
  }

  it('counts staged items for a fresh catalog', async () => {
    const { bee, uploadData } = fakeBee();
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem());
    builder.stageItem(secondPricedItem());
    builder.seedActState(REF, seeded());
    builder.seedActState(REF2, seeded());

    await builder.publish();

    expect(findCatalogDoc(uploadData)?.['swarm-cat:itemCount']).toBe(2);
  });

  it('counts carried-over items plus newly staged ones (copy-on-write)', async () => {
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    // Prior catalog already contains item A (carried over, NOT re-staged this publish).
    manifest.forks.set(itemManifestPath(REF), 'refA');
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageItem(secondPricedItem()); // add item B
    builder.seedActState(REF2, seeded());

    await builder.publish();

    // staged.size would be 1 (the old bug) — the manifest holds both A and B.
    expect(findCatalogDoc(uploadData)?.['swarm-cat:itemCount']).toBe(2);
  });

  it('reflects removals in the count', async () => {
    const { bee, uploadData } = fakeBee({ priorRoot: PREV_ROOT });
    const manifest = makeManifest();
    manifest.forks.set(itemManifestPath(REF), 'refA');
    manifest.forks.set(itemManifestPath(REF2), 'refB');
    stubPriorManifest(manifest);
    const builder = makeBuilder(bee);

    builder.stageRemove(REF);
    await builder.publish();

    expect(findCatalogDoc(uploadData)?.['swarm-cat:itemCount']).toBe(1);
  });

  it('does not count sample leaves under /items/{id}/', async () => {
    const { bee, uploadData } = fakeBee();
    const builder = makeBuilder(bee);

    builder.stageItem(pricedItem()); // sample.path === 'sample/p.txt'
    builder.stageSampleData(REF, 'SAMPLE-BYTES');
    builder.seedActState(REF, seeded());

    await builder.publish();

    // Manifest has /items/REF/item.jsonld + /items/REF/sample/p.txt — only the former counts.
    expect(findCatalogDoc(uploadData)?.['swarm-cat:itemCount']).toBe(1);
  });
});

describe('setCatalogMeta', () => {
  it('writes name/description/license into catalog.jsonld', async () => {
    const { bee, uploadData } = fakeBee();
    const builder = makeBuilder(bee);
    builder.setCatalogMeta({
      name: 'Acme AI Vision Datasets',
      description: 'Curated training data.',
      license: 'https://example.com/licenses/acme-data-v1',
    });
    builder.stageItem(pricedItem());
    builder.seedActState(REF, { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) });

    await builder.publish();

    const catalogDoc = findCatalogDoc(uploadData);
    expect(catalogDoc).toBeDefined();
    expect(catalogDoc?.name).toBe('Acme AI Vision Datasets');
    expect(catalogDoc?.description).toBe('Curated training data.');
    expect(catalogDoc?.license).toBe('https://example.com/licenses/acme-data-v1');
  });

  it('rejects a URL-shaped license that is not a valid IRI', () => {
    const { bee } = fakeBee();
    const builder = makeBuilder(bee);
    expect(() => builder.setCatalogMeta({ license: 'https://' })).toThrow(/not a valid IRI/);
  });

  it('merges across calls and only writes provided keys', async () => {
    const { bee, uploadData } = fakeBee();
    const builder = makeBuilder(bee);
    builder.setCatalogMeta({ name: 'First' });
    builder.setCatalogMeta({ description: 'Second' });
    builder.stageItem(pricedItem());
    builder.seedActState(REF, { actHistoryRef: 'e'.repeat(64), granteeRef: 'c'.repeat(64) });

    await builder.publish();

    const catalogDoc = findCatalogDoc(uploadData);
    expect(catalogDoc?.name).toBe('First');
    expect(catalogDoc?.description).toBe('Second');
    expect(catalogDoc).not.toHaveProperty('license');
  });
});
