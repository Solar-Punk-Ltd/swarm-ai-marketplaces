/**
 * MCP Tool: get_seller_reputation
 *
 * A seller's Sybil-resistant reputation: only reviews anchored on-chain AND backed by a valid
 * Proof-of-Purchase count. Uses the marketplace indexer when it exists; otherwise (and with
 * `verify`) checks the chain itself — also when the marketplace service is unreachable (chain-only
 * terms, see `chainOnlyTerms`). Read-only — no gas. Logic: ./run.ts.
 */
import type { Bee } from '@ethersphere/bee-js';
import {
  findAnchoredPurchase,
  RECENT_BLOCK_COUNT,
  verifyPoP,
  verifyReview,
} from '@solarpunk/erc8004-adapter';
import config from '../../config';
import {
  CHAIN_ONLY_LIMITATIONS,
  chainOnlyPoPConfig,
  chainOnlyTerms,
  isCallException,
  loadTerms,
  readChain,
  resolveMarketplace,
  ReviewToolError,
  toolError,
  type MarketplaceApi,
  type MarketplaceTerms,
} from '../../reviews';
import { getResponseWithStructuredContent, ToolResponse } from '../../utils';
import type { GetSellerReputationArgs } from './models';
import { runGetSellerReputation } from './run';

/** Codes meaning "the marketplace service can't be used" — the cue for the chain-only fallback. */
const MARKETPLACE_DOWN = new Set(['marketplace_missing', 'marketplace_unavailable']);

export async function getSellerReputation(
  args: GetSellerReputationArgs,
  bee: Bee,
): Promise<ToolResponse> {
  try {
    let marketplace: MarketplaceApi | null = null;
    let terms: MarketplaceTerms;
    let unavailable: string | null = null;
    try {
      marketplace = resolveMarketplace(args.marketplaceServiceUrl);
      terms = await loadTerms(marketplace);
    } catch (err) {
      if (!(err instanceof ReviewToolError) || !MARKETPLACE_DOWN.has(err.code)) throw err;
      unavailable = err.message;
      terms = chainOnlyTerms(unavailable);
    }

    const chain = readChain(terms);
    const reputation = chain.erc8004.reputation;
    // Census reads state at the indexer's checkpoint: archive node when configured.
    const census = chain.archive.reputation;
    const chunkSize = config.review.logRangeMax;

    const result = await runGetSellerReputation(args, {
      terms,
      limitations: unavailable === null ? undefined : CHAIN_ONLY_LIMITATIONS,
      indexerReputation: (agentId) =>
        marketplace && unavailable === null
          ? marketplace.getSellerReputation(agentId)
          : Promise.reject(new Error(unavailable ?? 'no marketplace service')),
      agentExists: async (agentId) => {
        try {
          await chain.erc8004.identity.getOwner(agentId);
          return true;
        } catch (err) {
          if (isCallException(err)) return false;
          throw err;
        }
      },
      latestBlock: () => chain.provider.getBlockNumber(),
      defaultFromBlock: (latest) => latest - RECENT_BLOCK_COUNT,
      getClients: (agentId, blockTag) => census.getClients(agentId, blockTag),
      readAllFeedback: (agentId, clients, blockTag) =>
        census.readAllFeedback(agentId, clients, { blockTag }),
      getNewFeedbackEvents: (agentId, options) =>
        reputation.getNewFeedbackEvents(agentId, { ...options, chunkSize }),
      getFeedbackRevokedEvents: (agentId, options) =>
        reputation.getFeedbackRevokedEvents(agentId, { ...options, chunkSize }),
      verifyReview: (entry) => verifyReview(entry, { bee, config: terms.review }),
      verifyPoP: async (input) =>
        verifyPoP(
          input,
          chain.reader,
          unavailable === null
            ? terms.review
            : await chainOnlyPoPConfig(terms.review, input.proofOfPayment, chain.reader),
        ),
      blockTimestamp: async (block) => (await chain.provider.getBlock(block))?.timestamp ?? 0,
      purchaseClaim: async (params) => {
        const anchored = await findAnchoredPurchase(
          { reputation, bee, config: terms.review },
          { ...params, chunkSize },
        );
        return anchored
          ? { agentId: anchored.event.agentId, feedbackIndex: anchored.event.feedbackIndex }
          : null;
      },
    });

    return getResponseWithStructuredContent(result);
  } catch (err) {
    return toolError(err);
  }
}
