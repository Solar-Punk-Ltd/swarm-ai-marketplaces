/**
 * MCP Tool: revoke_review
 *
 * Revokes the buyer's own review on-chain (ERC-8004 revokeFeedback, signed by BUYER_WALLET_PK).
 * The purchase is then free to be reviewed again. Logic: ./run.ts.
 */
import { buyerStore, loadTerms, resolveMarketplace, reviewChain, toolError } from '../../reviews';
import { getResponseWithStructuredContent, ToolResponse } from '../../utils';
import type { RevokeReviewArgs } from './models';
import { runRevokeReview } from './run';

const CLIENT_BATCH = 100;

export async function revokeReview(args: RevokeReviewArgs): Promise<ToolResponse> {
  try {
    const terms = await loadTerms(resolveMarketplace(args.marketplaceServiceUrl));
    const chain = reviewChain(terms);
    const reputation = chain.erc8004.reputation;

    const result = await runRevokeReview(args, {
      store: buyerStore(),
      buyer: chain.wallet.address,
      getFeedback: (agentId, client, index) => reputation.getFeedback(agentId, client, index),
      otherReviewers: async (agentId, index) => {
        const buyer = chain.wallet.address.toLowerCase();
        const others = (await reputation.getClients(agentId)).filter(
          (c) => c.toLowerCase() !== buyer,
        );
        const owners: string[] = [];
        // readAllFeedback is a view over every listed client: batch to stay within RPC limits.
        for (let i = 0; i < others.length; i += CLIENT_BATCH) {
          const entries = await reputation.readAllFeedback(
            agentId,
            others.slice(i, i + CLIENT_BATCH),
            {
              includeRevoked: true,
            },
          );
          for (const e of entries) {
            if (e.feedbackIndex === index && !owners.includes(e.clientAddress)) {
              owners.push(e.clientAddress);
            }
          }
        }
        return owners;
      },
      revokeFeedback: (agentId, index) => reputation.revokeFeedback(agentId, index),
    });

    return getResponseWithStructuredContent({
      ...result,
      message: `Revoked feedback #${result.feedbackIndex} for agent ${result.agentId}.`,
    });
  } catch (err) {
    return toolError(err);
  }
}
