/**
 * get_seller_reputation core (CLAUDE.md "Review tools spec", Step 9 of the design).
 *
 * Comparison phase: the marketplace indexer's answer (one request). Commitment phase (`verify`) or
 * no indexer: from the chain — census via getClients + readAllFeedback, a short scan past the
 * indexer's checkpoint, then the NewFeedback scan, verifyReview + verifyPoP per review, one review
 * per purchase (earliest wins), Rule C. `indexer_unavailable` only when the indexer failed AND the
 * chain fallback failed too.
 */
import type {
  FeedbackEntry,
  FeedbackRevokedEvent,
  LogQueryOptions,
  NewFeedbackEvent,
  PoPResult,
  ProofOfPayment,
  ReviewDocument,
  ReviewVerification,
} from '@solarpunk/erc8004-adapter';
import { getErrorMessage } from '../../utils';
import { ReviewToolError, type MarketplaceTerms } from '../../reviews';
import type {
  GetSellerReputationArgs,
  InvalidReview,
  SellerReputation,
  VerifiedReview,
} from './models';

/** readAllFeedback is a view over every client; batch to stay within RPC gas/response limits. */
const CLIENT_BATCH = 100;

export interface GetSellerReputationDeps {
  terms: MarketplaceTerms;
  // Set when `terms` were built without the marketplace (chain-only fallback): what is weaker.
  limitations?: string[];
  // null = the marketplace runs no indexer; a rejection = the indexer (or service) is unreachable.
  indexerReputation(agentId: string): Promise<Record<string, unknown> | null>;
  // false when the IdentityRegistry has no such agent (ownerOf reverts).
  agentExists(agentId: bigint): Promise<boolean>;
  latestBlock(): Promise<number>;
  defaultFromBlock(latest: number): number;
  getClients(agentId: bigint, blockTag?: number): Promise<string[]>;
  readAllFeedback(agentId: bigint, clients: string[], blockTag?: number): Promise<FeedbackEntry[]>;
  getNewFeedbackEvents(agentId: bigint, options: LogQueryOptions): Promise<NewFeedbackEvent[]>;
  getFeedbackRevokedEvents(
    agentId: bigint,
    options: LogQueryOptions,
  ): Promise<FeedbackRevokedEvent[]>;
  verifyReview(entry: NewFeedbackEvent): Promise<ReviewVerification>;
  verifyPoP(input: {
    agentId: bigint;
    clientAddress: string;
    proofOfPayment: ProofOfPayment;
  }): Promise<PoPResult>;
  blockTimestamp(block: number): Promise<number>;
  // Rule 4 across agents: the payer's earliest live review citing `txHash` under ANY agent (agents
  // of one seller share a splitter). Absent = only this agent's scan decides.
  purchaseClaim?(params: {
    clientAddress: string;
    txHash: string;
    fromBlock: number;
  }): Promise<{ agentId: bigint; feedbackIndex: bigint } | null>;
}

export async function runGetSellerReputation(
  args: GetSellerReputationArgs,
  deps: GetSellerReputationDeps,
): Promise<SellerReputation> {
  if (!/^(0|[1-9][0-9]*)$/.test(args.agentId)) {
    throw new ReviewToolError(
      'bad_request',
      `agentId must be a non-negative integer, got "${args.agentId}"`,
    );
  }
  const agentId = BigInt(args.agentId);
  const scale = deps.terms.score;

  // A missing or failing indexer is not an error: the chain is the source of truth.
  let indexerError: unknown = null;
  const indexer = await deps.indexerReputation(args.agentId).catch((err: unknown) => {
    indexerError = err ?? new Error('indexer failed');
    return null;
  });
  if (indexer && !args.verify) {
    return {
      ...(indexer as unknown as SellerReputation),
      agentId: args.agentId,
      scale,
      source: 'indexer',
    };
  }

  try {
    return await fromChain(args, deps, agentId, indexer);
  } catch (err) {
    if (err instanceof ReviewToolError || indexerError === null) throw err;
    throw new ReviewToolError(
      'indexer_unavailable',
      `Indexer unavailable (${getErrorMessage(indexerError)}) and the chain fallback failed: ${getErrorMessage(err)}`,
    );
  }
}

async function fromChain(
  args: GetSellerReputationArgs,
  deps: GetSellerReputationDeps,
  agentId: bigint,
  indexer: Record<string, unknown> | null,
): Promise<SellerReputation> {
  const scale = deps.terms.score;
  if (!(await deps.agentExists(agentId))) {
    throw new ReviewToolError(
      'agent_not_found',
      `Agent ${args.agentId} does not exist on the IdentityRegistry.`,
    );
  }

  const latest = await deps.latestBlock();
  const checkpointBlock = indexerCheckpoint(indexer) ?? latest;
  // State at the checkpoint needs an archive node unless it is the head.
  const blockTag = checkpointBlock === latest ? undefined : checkpointBlock;

  const clients = await deps.getClients(agentId, blockTag);
  let count = 0;
  for (let i = 0; i < clients.length; i += CLIENT_BATCH) {
    const entries = await deps.readAllFeedback(
      agentId,
      clients.slice(i, i + CLIENT_BATCH),
      blockTag,
    );
    count += entries.filter((e) => !e.isRevoked).length;
  }

  // Events after the checkpoint mean the indexer is behind (not an omission): the census above
  // is exact at its checkpoint, so these are only surfaced.
  let newerEvents = 0;
  if (checkpointBlock < latest) {
    const newer = { fromBlock: checkpointBlock + 1, toBlock: latest };
    const [added, revokedLater] = await Promise.all([
      deps.getNewFeedbackEvents(agentId, newer),
      deps.getFeedbackRevokedEvents(agentId, newer),
    ]);
    newerEvents = added.length + revokedLater.length;
  }

  const fromBlock = Math.max(0, args.fromBlock ?? deps.defaultFromBlock(latest));
  const range = { fromBlock, toBlock: checkpointBlock };
  const [events, revocations] = await Promise.all([
    deps.getNewFeedbackEvents(agentId, range),
    deps.getFeedbackRevokedEvents(agentId, range),
  ]);
  const revoked = new Set(revocations.map((r) => key(r.clientAddress, r.feedbackIndex)));
  const live = events
    .filter((e) => !revoked.has(key(e.clientAddress, e.feedbackIndex)))
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);

  // `sample` = the most recent live reviews to report on. Rule 4 (earliest valid review from the
  // payer wins) makes a verdict depend on that payer's earlier reviews, so those are checked too.
  // Without an indexer the score is ours to compute, which needs a verdict for every live review:
  // then all are checked and `sample` only trims the returned `reviews`.
  const sampled = new Set(args.sample !== undefined ? live.slice(-Math.max(0, args.sample)) : live);
  const sampledClients = new Set([...sampled].map((e) => e.clientAddress.toLowerCase()));
  const toCheck = indexer
    ? live.filter((e) => sampled.has(e) || sampledClients.has(e.clientAddress.toLowerCase()))
    : live;
  const verdicts = await judgeInChainOrder(toCheck, agentId, deps);

  const valid = verdicts.filter((v): v is ValidVerdict => v.valid);
  const invalid: InvalidReview[] = verdicts
    .filter((v): v is InvalidVerdict => !v.valid && (!indexer || sampled.has(v.event)))
    .map((v) => ({
      feedbackIndex: v.event.feedbackIndex.toString(),
      clientAddress: v.event.clientAddress,
      reason: v.reason,
    }));

  const values = valid.map((v) => Number(v.event.value) / 10 ** v.event.valueDecimals);
  const newest = valid.at(-1);
  const lastEvent = [...events, ...revocations].sort(
    (a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex,
  )[0];
  const unscanned = Math.max(0, count - live.length);

  const chainView: SellerReputation = {
    agentId: args.agentId,
    score: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    scale,
    count,
    popValidCount: valid.length,
    lastReviewAt: newest
      ? new Date((await deps.blockTimestamp(newest.event.blockNumber)) * 1000).toISOString()
      : null,
    checkpoint: {
      block: checkpointBlock,
      lastEvent: lastEvent
        ? { block: lastEvent.blockNumber, txHash: lastEvent.transactionHash }
        : null,
    },
    source: 'chain',
    scannedFromBlock: fromBlock,
    unscanned,
    ...(deps.limitations?.length ? { limitations: deps.limitations } : {}),
    verification: {
      // Chain path: complete when every live entry fell inside the scan. Indexer path: the
      // indexer's count must equal the on-chain census at its own checkpoint.
      censusComplete: indexer ? Number(indexer.count) === count : unscanned === 0,
      checked: toCheck.length,
      invalid,
      newerEvents,
      upToDate: newerEvents === 0,
    },
    reviews: args.verify
      ? valid.filter((v) => sampled.has(v.event)).map(toVerifiedReview)
      : undefined,
  };

  if (!indexer) return chainView;
  return {
    ...(indexer as unknown as SellerReputation),
    agentId: args.agentId,
    scale,
    source: 'indexer',
    verification: chainView.verification,
    reviews: chainView.reviews,
  };
}

interface ValidVerdict {
  valid: true;
  event: NewFeedbackEvent;
  review: ReviewDocument;
  itemId: string;
}
interface InvalidVerdict {
  valid: false;
  event: NewFeedbackEvent;
  reason: string;
}

/**
 * verifyReview + verifyPoP per review, then one review per purchase: the earliest valid review
 * from the payer wins (PoP rule 4). `events` must be in chain order and include every earlier
 * live review from the same clients, or a later duplicate would be judged as the winner.
 */
async function judgeInChainOrder(
  events: NewFeedbackEvent[],
  agentId: bigint,
  deps: GetSellerReputationDeps,
): Promise<(ValidVerdict | InvalidVerdict)[]> {
  const verdicts: (ValidVerdict | InvalidVerdict)[] = [];
  const claimed = new Set<string>();
  for (const event of events) {
    const fail = (reason: string) => verdicts.push({ valid: false, event, reason });
    const result = await deps.verifyReview(event);
    if (!result.valid) {
      fail(result.reason);
      continue;
    }
    const pop = await deps.verifyPoP({
      agentId,
      clientAddress: event.clientAddress,
      proofOfPayment: result.review.proofOfPayment,
    });
    if (!pop.valid) {
      fail(`pop:${pop.reason}`);
      continue;
    }
    const purchase = result.review.proofOfPayment.txHash.toLowerCase();
    if (claimed.has(purchase)) {
      fail('purchase_already_reviewed');
      continue;
    }
    claimed.add(purchase);
    // An earlier review of a sibling agent (same seller, shared splitter) may hold the purchase.
    const claim = await deps.purchaseClaim?.({
      clientAddress: event.clientAddress,
      txHash: purchase,
      fromBlock: pop.settlementBlock,
    });
    if (claim && (claim.agentId !== agentId || claim.feedbackIndex !== event.feedbackIndex)) {
      fail('purchase_already_reviewed');
      continue;
    }
    verdicts.push({ valid: true, event, review: result.review, itemId: pop.itemId });
  }
  return verdicts;
}

function toVerifiedReview(v: ValidVerdict): VerifiedReview {
  return {
    feedbackIndex: v.event.feedbackIndex.toString(),
    clientAddress: v.event.clientAddress,
    value: Number(v.event.value) / 10 ** v.event.valueDecimals,
    ...(v.review.comment ? { comment: v.review.comment } : {}),
    createdAt: v.review.createdAt,
    itemId: v.itemId,
  };
}

function indexerCheckpoint(indexer: Record<string, unknown> | null): number | null {
  const block = (indexer?.checkpoint as { block?: unknown } | undefined)?.block;
  return typeof block === 'number' ? block : null;
}

function key(client: string, index: bigint): string {
  return `${client.toLowerCase()}:${index}`;
}
