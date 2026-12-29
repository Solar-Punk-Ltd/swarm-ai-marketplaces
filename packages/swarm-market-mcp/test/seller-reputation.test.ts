import type {
  FeedbackEntry,
  NewFeedbackEvent,
  PoPResult,
  ReviewDocument,
  ReviewVerification,
} from '@solarpunk/erc8004-adapter';
import { Wallet } from 'ethers';
import config from '../src/config';
import {
  CHAIN_ONLY_LIMITATIONS,
  chainOnlyPoPConfig,
  chainOnlyTerms,
  ReviewToolError,
} from '../src/reviews';
import {
  runGetSellerReputation,
  type GetSellerReputationDeps,
} from '../src/tools/get_seller_reputation/run';
import { FACTORY, ITEM, intent, SPLITTER, TX, terms } from './helpers';

const alice = Wallet.createRandom().address;
const bob = Wallet.createRandom().address;
const carol = Wallet.createRandom().address;
const LATEST = 5_000;

function event(
  client: string,
  index: bigint,
  value: bigint,
  block: number,
  uri: string,
): NewFeedbackEvent {
  return {
    agentId: 42n,
    clientAddress: client,
    feedbackIndex: index,
    value,
    valueDecimals: 0,
    tag1: '',
    tag2: '',
    endpoint: '',
    feedbackURI: uri,
    feedbackHash: '0x00',
    blockNumber: block,
    logIndex: 0,
    transactionHash: `0x${block.toString(16).padStart(64, '0')}`,
  };
}

const review = (txHash: string, comment = 'ok') =>
  ({
    proofOfPayment: { txHash },
    comment,
    createdAt: '2026-11-20T00:00:00Z',
  }) as unknown as ReviewDocument;

// alice reviews purchase A (valid) then again for A (duplicate); bob's review is revoked;
// carol's content is gone.
const events = [
  event(alice, 1n, 80n, 100, 'a1'),
  event(bob, 1n, 10n, 110, 'b1'),
  event(alice, 2n, 100n, 120, 'a2'),
  event(carol, 1n, 90n, 130, 'c1'),
];
const reviews: Record<string, ReviewVerification> = {
  a1: { valid: true, review: review('0xA', 'great'), reference: 'r', bytes: new Uint8Array() },
  b1: { valid: true, review: review('0xB'), reference: 'r', bytes: new Uint8Array() },
  // same purchase, other case
  a2: { valid: true, review: review('0xa'), reference: 'r', bytes: new Uint8Array() },
  c1: { valid: false, reason: 'content_unavailable' },
};

function deps(overrides: Partial<GetSellerReputationDeps> = {}) {
  return {
    terms,
    indexerReputation: jest.fn(async (): Promise<Record<string, unknown> | null> => null),
    agentExists: jest.fn(async () => true),
    latestBlock: jest.fn(async () => LATEST),
    defaultFromBlock: (latest: number) => latest - 1_000,
    getClients: jest.fn(async () => [alice, bob, carol]),
    readAllFeedback: jest.fn(
      async (): Promise<FeedbackEntry[]> =>
        // non-revoked entries: alice x2, carol x1
        [alice, alice, carol].map((clientAddress, i) => ({
          clientAddress,
          feedbackIndex: BigInt(i),
          value: 1n,
          valueDecimals: 0,
          score: 1,
          tag1: '',
          tag2: '',
          isRevoked: false,
        })),
    ),
    getNewFeedbackEvents: jest.fn(async () => events),
    getFeedbackRevokedEvents: jest.fn(async () => [
      {
        agentId: 42n,
        clientAddress: bob,
        feedbackIndex: 1n,
        blockNumber: 140,
        logIndex: 0,
        transactionHash: '0xrev',
      },
    ]),
    verifyReview: jest.fn(async (e: NewFeedbackEvent) => reviews[e.feedbackURI]),
    verifyPoP: jest.fn(
      async (): Promise<PoPResult> => ({
        valid: true,
        splitter: alice,
        seller: alice,
        token: alice,
        amount: 1n,
        settlementBlock: 1,
        settlementLogIndex: 0,
        itemId: ITEM,
      }),
    ),
    blockTimestamp: jest.fn(async () => 1_800_000_000),
    ...overrides,
  } satisfies GetSellerReputationDeps;
}

describe('runGetSellerReputation — chain path', () => {
  it('scores only anchored, PoP-valid reviews, one per purchase', async () => {
    const d = deps();
    const rep = await runGetSellerReputation({ agentId: '42', verify: true }, d);

    expect(rep).toMatchObject({
      source: 'chain',
      score: 80,
      count: 3,
      popValidCount: 1,
      scannedFromBlock: 4_000,
      checkpoint: { block: LATEST, lastEvent: { block: 140, txHash: '0xrev' } },
      lastReviewAt: '2027-01-15T08:00:00.000Z',
    });
    expect(rep.verification!.invalid).toEqual([
      { feedbackIndex: '2', clientAddress: alice, reason: 'purchase_already_reviewed' },
      { feedbackIndex: '1', clientAddress: carol, reason: 'content_unavailable' },
    ]);
    expect(rep.reviews).toEqual([
      {
        feedbackIndex: '1',
        clientAddress: alice,
        value: 80,
        comment: 'great',
        createdAt: '2026-11-20T00:00:00Z',
        itemId: ITEM,
      },
    ]);
    // Census at the head needs no archive block tag, and nothing can be newer than the head.
    expect(d.getClients).toHaveBeenCalledWith(42n, undefined);
    expect(d.getNewFeedbackEvents).toHaveBeenCalledTimes(1);
    expect(rep.verification).toMatchObject({ newerEvents: 0, upToDate: true });
    expect(rep.limitations).toBeUndefined();
  });

  it("drops a review whose purchase a sibling agent's earlier review already claims", async () => {
    const d = deps({
      // alice's purchase A was first reviewed under agent 43 (same seller, shared splitter).
      purchaseClaim: jest.fn(async () => ({ agentId: 43n, feedbackIndex: 1n })),
    });
    const rep = await runGetSellerReputation({ agentId: '42', verify: true }, d);

    expect(rep).toMatchObject({ score: null, popValidCount: 0 });
    expect(rep.verification!.invalid).toContainEqual({
      feedbackIndex: '1',
      clientAddress: alice,
      reason: 'purchase_already_reviewed',
    });
    expect(d.purchaseClaim).toHaveBeenCalledWith({
      clientAddress: alice,
      txHash: '0xa',
      fromBlock: 1,
    });
  });

  it('keeps a review that is itself the cross-agent claim', async () => {
    const d = deps({
      purchaseClaim: jest.fn(async () => ({ agentId: 42n, feedbackIndex: 1n })),
    });
    const rep = await runGetSellerReputation({ agentId: '42', verify: true }, d);
    expect(rep).toMatchObject({ score: 80, popValidCount: 1 });
  });

  it('fails with agent_not_found for an id the IdentityRegistry does not know', async () => {
    const d = deps({ agentExists: jest.fn(async () => false) });
    await expect(runGetSellerReputation({ agentId: '42' }, d)).rejects.toMatchObject({
      code: 'agent_not_found',
    });
    expect(d.getClients).not.toHaveBeenCalled();
  });

  it('reports the limitations of chain-only terms', async () => {
    const d = deps({ limitations: ['value floor not checked'] });
    const rep = await runGetSellerReputation({ agentId: '42' }, d);
    expect(rep).toMatchObject({ source: 'chain', limitations: ['value floor not checked'] });
  });

  it('drops reviews whose purchase fails PoP', async () => {
    const d = deps({
      verifyPoP: jest.fn(
        async () => ({ valid: false, reason: 'splitter_terms_mismatch' }) as PoPResult,
      ),
    });
    const rep = await runGetSellerReputation({ agentId: '42' }, d);
    expect(rep.popValidCount).toBe(0);
    expect(rep.score).toBeNull();
    expect(rep.verification!.invalid[0].reason).toBe('pop:splitter_terms_mismatch');
    expect(rep.reviews).toBeUndefined();
  });

  it('flags live reviews older than the scan window as unscanned', async () => {
    const d = deps({ getNewFeedbackEvents: jest.fn(async () => [events[0]]) });
    const rep = await runGetSellerReputation({ agentId: '42' }, d);
    expect(rep.unscanned).toBe(2);
    expect(rep.verification!.censusComplete).toBe(false);
  });

  it('never lets sample change the score: every live review is judged in chain order', async () => {
    // Newest two live reviews: alice's duplicate (a2) and carol's (c1). Judged alone, a2 would
    // win purchase A and score 100.
    const d = deps();
    const rep = await runGetSellerReputation({ agentId: '42', verify: true, sample: 2 }, d);
    expect(rep).toMatchObject({ score: 80, popValidCount: 1 });
    expect(rep.verification!.checked).toBe(3);
    expect(rep.verification!.invalid.map((i) => i.reason)).toEqual([
      'purchase_already_reviewed',
      'content_unavailable',
    ]);
    expect(rep.reviews).toEqual([]); // a1 counts but is outside the sample
    const all = await runGetSellerReputation({ agentId: '42', verify: true }, deps());
    expect(rep.score).toBe(all.score);
  });
});

describe('runGetSellerReputation — indexer path', () => {
  const indexed = {
    score: 80,
    count: 3,
    popValidCount: 1,
    recency: 'x',
    checkpoint: { block: 4_500, lastEvent: null },
  };

  it('returns the indexer answer as-is in the comparison phase', async () => {
    const d = deps({ indexerReputation: jest.fn(async () => indexed) });
    const rep = await runGetSellerReputation({ agentId: '42' }, d);
    expect(rep).toMatchObject({ source: 'indexer', score: 80, count: 3 });
    expect(d.getClients).not.toHaveBeenCalled();
  });

  it('checks the indexer against the census at its own checkpoint when verifying', async () => {
    const d = deps({ indexerReputation: jest.fn(async () => ({ ...indexed, count: 2 })) });
    const rep = await runGetSellerReputation({ agentId: '42', verify: true }, d);
    expect(rep.source).toBe('indexer');
    expect(rep.verification!.censusComplete).toBe(false); // indexer served 2, chain has 3
    expect(d.getClients).toHaveBeenCalledWith(42n, 4_500);
    expect(d.getNewFeedbackEvents).toHaveBeenCalledWith(42n, { fromBlock: 4_000, toBlock: 4_500 });
  });

  it("checks sampled reviews plus their reviewers' earlier ones (rule 4)", async () => {
    const checkedUris = () => {
      const verifyReview = jest.fn(async (e: NewFeedbackEvent) => reviews[e.feedbackURI]);
      const uris = () => verifyReview.mock.calls.map(([e]) => e.feedbackURI);
      return { verifyReview, uris };
    };
    const first = checkedUris();
    const d = deps({
      indexerReputation: jest.fn(async () => indexed),
      verifyReview: first.verifyReview,
    });
    const rep = await runGetSellerReputation({ agentId: '42', verify: true, sample: 2 }, d);
    // Sampled: a2, c1. alice's earlier a1 is checked too, so a2 is a duplicate, not the winner.
    expect(rep).toMatchObject({ source: 'indexer', score: 80, popValidCount: 1 });
    expect(first.uris()).toEqual(['a1', 'a2', 'c1']);
    expect(rep.verification!.invalid).toEqual([
      { feedbackIndex: '2', clientAddress: alice, reason: 'purchase_already_reviewed' },
      { feedbackIndex: '1', clientAddress: carol, reason: 'content_unavailable' },
    ]);
    expect(rep.reviews).toEqual([]);

    const second = checkedUris();
    const one = deps({
      indexerReputation: jest.fn(async () => indexed),
      verifyReview: second.verifyReview,
    });
    await runGetSellerReputation({ agentId: '42', verify: true, sample: 1 }, one);
    expect(second.uris()).toEqual(['c1']);
  });

  it('falls back to the chain when the indexer errors', async () => {
    const d = deps({ indexerReputation: jest.fn(async () => Promise.reject(new Error('down'))) });
    expect((await runGetSellerReputation({ agentId: '42' }, d)).source).toBe('chain');
  });

  it('scans past the checkpoint and reports newer events without flagging an omission', async () => {
    const later = event(alice, 3n, 70n, 4_800, 'a3');
    const d = deps({
      indexerReputation: jest.fn(async () => indexed),
      getNewFeedbackEvents: jest.fn(async (_id: bigint, range: { fromBlock: number }) =>
        range.fromBlock > 4_500 ? [later] : events,
      ),
    });
    const rep = await runGetSellerReputation({ agentId: '42', verify: true }, d);
    expect(d.getNewFeedbackEvents).toHaveBeenCalledWith(42n, { fromBlock: 4_501, toBlock: LATEST });
    expect(d.getFeedbackRevokedEvents).toHaveBeenCalledWith(42n, {
      fromBlock: 4_501,
      toBlock: LATEST,
    });
    expect(rep.verification).toMatchObject({
      censusComplete: true, // indexer count 3 = census at its checkpoint
      newerEvents: 2, // the later review + the (mocked) revocation
      upToDate: false,
    });
  });

  it('fails with indexer_unavailable only when the chain fallback fails too', async () => {
    const rpcDown = jest.fn(async () => Promise.reject(new Error('rpc down')));
    const both = deps({
      indexerReputation: jest.fn(async () => Promise.reject(new Error('service down'))),
      latestBlock: rpcDown,
    });
    await expect(runGetSellerReputation({ agentId: '42' }, both)).rejects.toMatchObject({
      code: 'indexer_unavailable',
      message: expect.stringContaining('service down'),
    });
    // No indexer (404) is not an outage: the chain error surfaces as is.
    await expect(
      runGetSellerReputation({ agentId: '42' }, deps({ latestBlock: rpcDown })),
    ).rejects.toThrow('rpc down');
  });
});

describe('chain-only fallback terms', () => {
  const saved = config.splitter.factoryAddress;
  afterEach(() => {
    config.splitter.factoryAddress = saved;
  });

  it('takes registries from the chain defaults and the factory from local config', () => {
    config.splitter.factoryAddress = FACTORY;
    const t = chainOnlyTerms('down');
    expect(t.review).toMatchObject({
      chainId: 84532n,
      identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
      reputationRegistry: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
      splitterFactory: FACTORY,
      valueFloor: [],
    });
    expect(t.score).toEqual({ min: 0, max: 100, decimals: 0 });
    expect(CHAIN_ONLY_LIMITATIONS.length).toBeGreaterThan(0);
  });

  it('fails with indexer_unavailable without a splitter factory', () => {
    config.splitter.factoryAddress = undefined;
    expect(() => chainOnlyTerms('service down')).toThrow(ReviewToolError);
    try {
      chainOnlyTerms('service down');
    } catch (err) {
      expect((err as ReviewToolError).code).toBe('indexer_unavailable');
      expect((err as Error).message).toContain('SPLITTER_FACTORY_ADDRESS');
    }
  });

  it("accepts the clone's own terms and the intent's token per review", async () => {
    const treasury = Wallet.createRandom().address;
    const token = Wallet.createRandom().address;
    const reader = {
      getSplitterInfo: jest.fn(async () => ({ seller: alice, treasury, taxBps: 250 })),
    };
    const pop = {
      fromAddress: alice,
      toAddress: SPLITTER,
      chainId: '84532',
      txHash: TX,
      purchaseIntent: {
        ...intent,
        message: {
          ...intent.message,
          payment: { ...intent.message.payment, asset: `eip155:84532/erc20:${token}` },
        },
      },
    };
    const cfg = await chainOnlyPoPConfig(terms.review, pop, reader);
    expect(reader.getSplitterInfo).toHaveBeenCalledWith(SPLITTER);
    expect(cfg).toMatchObject({
      splitterFactory: terms.review.splitterFactory,
      splitterTerms: [{ treasury, taxBps: 250 }],
      acceptedAssets: [token],
      valueFloor: [],
    });

    // Not a splitter, malformed asset: nothing is accepted, so PoP fails closed.
    reader.getSplitterInfo.mockResolvedValueOnce(null as never);
    const none = await chainOnlyPoPConfig(
      terms.review,
      {
        ...pop,
        purchaseIntent: {
          ...pop.purchaseIntent,
          message: {
            ...pop.purchaseIntent.message,
            payment: { ...pop.purchaseIntent.message.payment, asset: 'junk' },
          },
        },
      },
      reader,
    );
    expect(none).toMatchObject({ splitterTerms: [], acceptedAssets: [] });
  });
});
