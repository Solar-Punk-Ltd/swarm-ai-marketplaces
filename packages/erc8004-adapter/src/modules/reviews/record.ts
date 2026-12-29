/**
 * Rule C for one on-chain entry: resolve its content, then check the proof of payment it carries.
 */
import type { Bee } from '@ethersphere/bee-js';
import type { NewFeedbackEvent } from '../../types';
import { verifyPoP, type PoPChainReader } from './pop';
import type { ReviewMarketplaceConfig, ReviewRecord } from './types';
import { verifyReview } from './verify';

/**
 * Builds the `ReviewRecord` for `event`. Revoked entries are not fetched; PoP is checked only when
 * the content verifies, since the proof lives in the content. Does not apply PoP rule 4.
 */
export async function verifyReviewRecord(
  event: NewFeedbackEvent,
  deps: { bee: Bee; reader: PoPChainReader; config: ReviewMarketplaceConfig; revoked?: boolean },
): Promise<ReviewRecord> {
  const revoked = deps.revoked ?? false;
  if (revoked) return { event, revoked, content: null, pop: null, counted: false };

  const content = await verifyReview(event, { bee: deps.bee, config: deps.config });
  if (!content.valid) return { event, revoked, content, pop: null, counted: false };

  const pop = await verifyPoP(
    {
      agentId: event.agentId,
      clientAddress: event.clientAddress,
      proofOfPayment: content.review.proofOfPayment,
    },
    deps.reader,
    deps.config,
  );
  return { event, revoked, content, pop, counted: pop.valid };
}
