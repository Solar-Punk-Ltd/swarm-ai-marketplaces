import type {
  FeedbackRevokedEvent,
  NewFeedbackEvent,
  PoPResult,
  ReviewDocument,
  ReviewVerification,
} from '@solarpunk/erc8004-adapter';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Wallet, keccak256 } from 'ethers';
import type { Request, Response } from 'express';
import { IndexStore } from '../src/index-store.js';
import { ReviewIndexer, type IndexerDeps, type IndexerOptions } from '../src/indexer.js';
import { ServiceError } from '../src/errors.js';
import {
  reviewFile,
  reviewFileHandler,
  sellerReputation,
  sellerReviews,
} from '../src/reputation.js';

const SCALE = { min: 0, max: 100, decimals: 0 };
const alice = Wallet.createRandom().address;
const bob = Wallet.createRandom().address;

const OPTIONS: IndexerOptions = {
  startBlock: 100,
  confirmations: 5,
  maxBlocksPerTick: 1_000,
  chunkSize: 500,
  verifyBatch: 10,
  maxAttempts: 2,
  pollMs: 1_000,
};

let logIndex = 0;
function feedback(
  agentId: bigint,
  client: string,
  index: bigint,
  value: bigint,
  block: number,
  uri: string,
): NewFeedbackEvent {
  return {
    agentId,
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
    logIndex: logIndex++,
    transactionHash: `0x${block.toString(16).padStart(64, '0')}`,
  };
}

function revocation(
  agentId: bigint,
  client: string,
  index: bigint,
  block: number,
): FeedbackRevokedEvent {
  return {
    agentId,
    clientAddress: client,
    feedbackIndex: index,
    blockNumber: block,
    logIndex: logIndex++,
    transactionHash: `0xr${block}`,
  };
}

/** The file a fake review was fetched as: its exact bytes are what the indexer keeps. */
const fileOf = (txHash: string, comment?: string) =>
  JSON.stringify({ comment, proofOfPayment: { txHash } });

const okReview = (txHash: string, comment?: string): ReviewVerification => ({
  valid: true,
  review: { proofOfPayment: { txHash }, comment } as unknown as ReviewDocument,
  reference: 'r',
  bytes: new TextEncoder().encode(fileOf(txHash, comment)),
});

const validPoP: PoPResult = {
  valid: true,
  splitter: alice,
  seller: alice,
  token: alice,
  amount: 1n,
  settlementBlock: 1,
  settlementLogIndex: 0,
  itemId: 'item',
};

function setup(chain: {
  head: number;
  feedback?: NewFeedbackEvent[];
  revocations?: FeedbackRevokedEvent[];
  reviews?: Record<string, ReviewVerification>;
}) {
  const store = new IndexStore(':memory:');
  const inRange = <T extends { blockNumber: number }>(
    events: T[],
    o: { fromBlock: number; toBlock?: number },
  ) =>
    events.filter((e) => e.blockNumber >= o.fromBlock && e.blockNumber <= (o.toBlock ?? Infinity));
  const deps = {
    store,
    latestBlock: jest.fn(async () => chain.head),
    getNewFeedbackEvents: jest.fn(async (_: null, o) => inRange(chain.feedback ?? [], o)),
    getFeedbackRevokedEvents: jest.fn(async (_: null, o) => inRange(chain.revocations ?? [], o)),
    getResponseAppendedEvents: jest.fn(async () => []),
    verifyReview: jest.fn(
      async (e: { feedbackURI: string }) => chain.reviews?.[e.feedbackURI] ?? okReview('0xdefault'),
    ),
    verifyPoP: jest.fn(async (): Promise<PoPResult> => validPoP),
    blockTimestamp: jest.fn(async (b: number) => 1_800_000_000 + b),
  } satisfies IndexerDeps;
  return { store, deps, indexer: new ReviewIndexer(deps, OPTIONS) };
}

describe('ReviewIndexer.tick', () => {
  it('ingests from the start block to head − confirmations and checkpoints', async () => {
    const { store, deps, indexer } = setup({
      head: 205,
      feedback: [
        feedback(42n, alice, 1n, 80n, 150, 'a1'),
        feedback(42n, alice, 2n, 90n, 201, 'late'),
      ],
    });
    const result = await indexer.tick();

    expect(result.ingested).toEqual({ from: 100, to: 200, events: 1 });
    expect(result.caughtUp).toBe(true);
    expect(store.getCheckpoint()).toBe(200);
    expect(deps.getNewFeedbackEvents).toHaveBeenCalledWith(null, {
      fromBlock: 100,
      toBlock: 200,
      chunkSize: 500,
    });

    deps.latestBlock.mockResolvedValue(210);
    expect((await indexer.tick()).ingested).toEqual({ from: 201, to: 205, events: 1 });
  });

  it('backfills in bounded steps', async () => {
    const { indexer } = setup({ head: 5_000 });
    const first = await indexer.tick();
    expect(first.ingested).toMatchObject({ from: 100, to: 1_099 });
    expect(first.caughtUp).toBe(false);
  });

  it('verifies each review once and records the purchase it cites', async () => {
    const { store, deps, indexer } = setup({
      head: 300,
      feedback: [feedback(42n, alice, 1n, 80n, 150, 'a1')],
      reviews: { a1: okReview('0xAA', 'Great data') },
    });
    await indexer.tick();
    await indexer.tick();

    expect(deps.verifyReview).toHaveBeenCalledTimes(1);
    expect(store.reviewsFor('42')[0]).toMatchObject({
      status: 'valid',
      purchaseTx: '0xaa',
      itemId: 'item',
      blockTime: 1_800_000_150,
      comment: 'Great data',
    });
  });

  it('retries unresolvable content, then gives up', async () => {
    const { store, indexer } = setup({
      head: 300,
      feedback: [feedback(42n, alice, 1n, 80n, 150, 'gone')],
      reviews: { gone: { valid: false, reason: 'content_unavailable' } },
    });
    await indexer.tick();
    expect(store.reviewsFor('42')[0]).toMatchObject({ status: 'pending', attempts: 1 });
    await indexer.tick();
    expect(store.reviewsFor('42')[0]).toMatchObject({
      status: 'invalid',
      reason: 'content_unavailable',
    });
  });

  it('treats RPC errors during PoP as transient, and PoP failures as final', async () => {
    const { store, deps, indexer } = setup({
      head: 300,
      feedback: [feedback(42n, alice, 1n, 80n, 150, 'a1'), feedback(42n, bob, 1n, 10n, 160, 'b1')],
      reviews: { a1: okReview('0xA'), b1: okReview('0xB') },
    });
    deps.verifyPoP
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ valid: false, reason: 'splitter_seller_mismatch' } as PoPResult);
    await indexer.tick();
    const [a, b] = store.reviewsFor('42');
    expect(a).toMatchObject({ status: 'pending', reason: 'rpc: timeout' });
    expect(b).toMatchObject({ status: 'invalid', reason: 'pop:splitter_seller_mismatch' });
  });
});

describe('sellerReputation', () => {
  it('is unavailable before the first checkpoint', () => {
    expect(() => sellerReputation(new IndexStore(':memory:'), '42', SCALE)).toThrow(ServiceError);
  });

  it('counts each purchase once, earliest valid review wins, revocations excluded', async () => {
    const { store, indexer } = setup({
      head: 400,
      feedback: [
        feedback(42n, alice, 1n, 80n, 150, 'a1'), // purchase A — wins
        feedback(42n, alice, 2n, 20n, 160, 'a2'), // purchase A again — ignored
        feedback(42n, bob, 1n, 60n, 170, 'b1'), // purchase B — revoked below
        feedback(42n, bob, 2n, 100n, 180, 'b2'), // purchase B again — wins after revocation
        feedback(7n, bob, 1n, 1n, 190, 'other'), // other seller
      ],
      revocations: [revocation(42n, bob, 1n, 175)],
      reviews: {
        a1: okReview('0xA'),
        a2: okReview('0xa'),
        b1: okReview('0xB'),
        b2: okReview('0xB'),
      },
    });
    await indexer.tick();

    const rep = sellerReputation(store, '42', SCALE);
    expect(rep).toMatchObject({
      agentId: '42',
      score: 90,
      count: 3,
      popValidCount: 2,
      pendingCount: 0,
      recency: new Date((1_800_000_000 + 180) * 1000).toISOString(),
      checkpoint: { block: 395, lastEvent: { block: 180 } },
      popValidClients: [alice.toLowerCase(), bob.toLowerCase()],
    });
    expect(sellerReputation(store, '7', SCALE).count).toBe(1);
  });

  it('counts a purchase once across agents sharing a splitter', async () => {
    const { store, indexer } = setup({
      head: 400,
      feedback: [
        feedback(1n, alice, 1n, 90n, 150, 'a'), // purchase P under agent 1 — wins
        feedback(2n, alice, 1n, 10n, 160, 'b'), // purchase P again under agent 2 — ignored
        feedback(2n, bob, 1n, 70n, 170, 'c'), // purchase Q under agent 2 — revoked below
        feedback(1n, bob, 1n, 30n, 180, 'd'), // purchase Q under agent 1 — wins after revocation
      ],
      revocations: [revocation(2n, bob, 1n, 175)],
      reviews: {
        a: okReview('0xP'),
        b: okReview('0xp'),
        c: okReview('0xQ'),
        d: okReview('0xQ'),
      },
    });
    await indexer.tick();

    expect(sellerReputation(store, '1', SCALE)).toMatchObject({ popValidCount: 2, score: 60 });
    expect(sellerReputation(store, '2', SCALE)).toMatchObject({
      count: 1,
      popValidCount: 0,
      score: null,
    });
    expect(sellerReviews(store, '2', SCALE).reviews[0]).toMatchObject({
      status: 'not_counted',
      reason: 'purchase_already_reviewed',
    });
  });

  it('reports pending reviews separately', async () => {
    const { store, deps, indexer } = setup({
      head: 300,
      feedback: [feedback(42n, alice, 1n, 80n, 150, 'a1')],
    });
    deps.verifyPoP.mockRejectedValue(new Error('rpc down'));
    await indexer.tick();
    expect(sellerReputation(store, '42', SCALE)).toMatchObject({
      count: 1,
      popValidCount: 0,
      pendingCount: 1,
      score: null,
    });
  });
});

describe('sellerReviews', () => {
  it('lists live reviews newest first, with the same verdicts the score uses', async () => {
    const { store, deps, indexer } = setup({
      head: 400,
      feedback: [
        feedback(42n, alice, 1n, 80n, 150, 'a1'), // purchase A — counted
        feedback(42n, alice, 2n, 20n, 160, 'a2'), // purchase A again — not counted
        feedback(42n, bob, 1n, 60n, 170, 'b1'), // revoked — not listed
        feedback(42n, bob, 2n, 10n, 180, 'b2'), // PoP fails — not counted
      ],
      revocations: [revocation(42n, bob, 1n, 175)],
      reviews: {
        a1: okReview('0xA', 'first'),
        a2: okReview('0xa', 'again'),
        b2: okReview('0xB', 'junk'),
      },
    });
    // Verified in chain order: a1, a2, b2 (the revoked b1 is never verified).
    deps.verifyPoP
      .mockResolvedValueOnce(validPoP)
      .mockResolvedValueOnce(validPoP)
      .mockResolvedValueOnce({ valid: false, reason: 'wrong_payer' } as PoPResult);
    await indexer.tick();

    const { reviews, checkpoint } = sellerReviews(store, '42', SCALE);
    expect(checkpoint).toEqual({ block: 395 });
    expect(reviews.map((r) => [r.feedbackIndex, r.status, r.reason, r.comment])).toEqual([
      ['2', 'not_counted', 'pop:wrong_payer', 'junk'],
      ['2', 'not_counted', 'purchase_already_reviewed', 'again'],
      ['1', 'counted', null, 'first'],
    ]);
    expect(reviews[2]).toMatchObject({
      clientAddress: alice.toLowerCase(),
      value: 80,
      reviewedAt: new Date((1_800_000_000 + 150) * 1000).toISOString(),
      anchorTx: `0x${(150).toString(16).padStart(64, '0')}`,
      anchorBlock: 150,
      purchaseTx: '0xa',
      itemId: 'item',
      feedbackURI: 'a1',
    });
    expect(sellerReputation(store, '42', SCALE).popValidCount).toBe(1);

    // The file exactly as fetched; addresses match case-insensitively.
    expect(reviewFile(store, '42', alice.toUpperCase().replace('0X', '0x'), '1')).toEqual(
      Buffer.from(fileOf('0xA', 'first')),
    );
    // A PoP failure still keeps what the review said.
    expect(reviewFile(store, '42', bob, '2')).toEqual(Buffer.from(fileOf('0xB', 'junk')));
    // Revoked and unknown reviews are not served.
    expect(reviewFile(store, '42', bob, '1')).toBeNull();
    expect(reviewFile(store, '42', alice, '9')).toBeNull();
  });

  it('shows unverified reviews as pending, without content', async () => {
    const { store, deps, indexer } = setup({
      head: 300,
      feedback: [feedback(42n, alice, 1n, 80n, 150, 'a1')],
    });
    deps.verifyPoP.mockRejectedValue(new Error('rpc down'));
    await indexer.tick();
    expect(sellerReviews(store, '42', SCALE).reviews[0]).toMatchObject({
      status: 'pending',
      comment: null,
      reviewedAt: null,
    });
    expect(reviewFile(store, '42', alice, '1')).toBeNull();
  });
});

// A BOM and an invalid UTF-8 byte: decoding to text would change both, and with them the hash.
const rawFile = () =>
  Uint8Array.from([0xef, 0xbb, 0xbf, ...Buffer.from('{"c":"'), 0xff, ...Buffer.from('"}')]);

describe('review file bytes', () => {
  async function indexed() {
    const { store, indexer } = setup({
      head: 300,
      feedback: [feedback(42n, alice, 1n, 80n, 150, 'a1')],
      reviews: { a1: { ...okReview('0xA'), bytes: rawFile() } as ReviewVerification },
    });
    await indexer.tick();
    return store;
  }

  it('keeps the exact bytes the indexer fetched', async () => {
    const file = reviewFile(await indexed(), '42', alice, '1');
    expect(file).toEqual(Buffer.from(rawFile()));
    expect(keccak256(file!)).toBe(keccak256(rawFile()));
  });

  it('serves them as a JSON Buffer, byte for byte', async () => {
    const res = { type: jest.fn(), send: jest.fn() };
    res.type.mockReturnValue(res);
    const req = { params: { agentId: '42', clientAddress: alice, feedbackIndex: '1' } };
    reviewFileHandler(await indexed())(
      req as unknown as Request,
      res as unknown as Response,
      jest.fn(),
    );
    expect(res.type).toHaveBeenCalledWith('application/json');
    const sent = res.send.mock.calls[0][0];
    expect(Buffer.isBuffer(sent)).toBe(true);
    expect(sent).toEqual(Buffer.from(rawFile()));
  });
});

describe('IndexStore migration', () => {
  it('converts text review files to bytes, re-verifying those whose hash no longer matches', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'index-store-')), 'text.db');
    new IndexStore(path).close();
    const good = '{"comment":"ok"}';
    const db = new Database(path);
    const insert = db.prepare(
      `INSERT INTO reviews (agent_id, client_address, feedback_index, block_number, log_index,
         tx_hash, value, value_decimals, feedback_uri, feedback_hash, status, attempts, review_file)
       VALUES ('42', ?, '1', 150, ?, '0x1', '80', 0, 'u', ?, 'valid', 1, ?)`,
    );
    insert.run('a', 0, keccak256(Buffer.from(good)), good); // text that still hashes right
    insert.run('b', 1, keccak256(rawFile()), new TextDecoder().decode(rawFile())); // bytes lost
    db.close();

    const store = new IndexStore(path);
    const [a, b] = store.reviewsFor('42');
    expect(a).toMatchObject({ status: 'valid', reviewFile: Buffer.from(good) });
    expect(b).toMatchObject({ status: 'pending', attempts: 0, reviewFile: null });
    store.close();
    const check = new Database(path);
    const types = check
      .prepare('SELECT typeof(review_file) AS t FROM reviews ORDER BY client_address')
      .all();
    check.close();
    expect(types).toEqual([{ t: 'blob' }, { t: 'null' }]);
  });

  it('adds the comment column and re-verifies valid reviews so their comments fill in', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'index-store-')), 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE reviews (
        agent_id TEXT NOT NULL, client_address TEXT NOT NULL, feedback_index TEXT NOT NULL,
        block_number INTEGER NOT NULL, log_index INTEGER NOT NULL, tx_hash TEXT NOT NULL,
        value TEXT NOT NULL, value_decimals INTEGER NOT NULL, feedback_uri TEXT NOT NULL,
        feedback_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending', reason TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        purchase_tx TEXT, item_id TEXT, block_time INTEGER,
        PRIMARY KEY (agent_id, client_address, feedback_index)
      );
      INSERT INTO reviews VALUES
        ('42', 'a', '1', 150, 0, '0x1', '80', 0, 'u1', '0x', 0, 'valid', NULL, 1, '0xa', 'i', 1),
        ('42', 'b', '1', 160, 0, '0x2', '10', 0, 'u2', '0x', 0, 'invalid', 'pop:x', 1, NULL, NULL, NULL);
    `);
    old.close();

    const store = new IndexStore(path);
    expect(
      store.reviewsFor('42').map((r) => [r.status, r.attempts, r.comment, r.reviewFile]),
    ).toEqual([
      ['pending', 0, null, null],
      ['invalid', 1, null, null],
    ]);
    store.close();
    // Opening again must not reset anything a second time.
    const reopened = new IndexStore(path);
    reopened.markVerified(
      { agentId: '42', clientAddress: 'a', feedbackIndex: '1' },
      {
        status: 'valid',
        purchaseTx: '0xa',
        itemId: 'i',
        blockTime: 1,
        comment: 'hi',
        reviewFile: Buffer.from('{"a":1}'),
      },
    );
    reopened.close();
    expect(new IndexStore(path).reviewsFor('42')[0]).toMatchObject({
      status: 'valid',
      comment: 'hi',
      reviewFile: Buffer.from('{"a":1}'),
    });
  });

  it('drops the Proof-of-Purchase column an unreleased build added', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'index-store-')), 'pop.db');
    new IndexStore(path).close();
    const db = new Database(path);
    db.exec('ALTER TABLE reviews DROP COLUMN review_file');
    db.exec('ALTER TABLE reviews ADD COLUMN proof_of_payment TEXT');
    db.close();

    new IndexStore(path).close();
    const columns = (
      new Database(path).prepare('PRAGMA table_info(reviews)').all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(columns).toContain('review_file');
    expect(columns).not.toContain('proof_of_payment');
  });
});
