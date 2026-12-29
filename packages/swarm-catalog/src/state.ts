import { Bee, PrivateKey } from '@ethersphere/bee-js';
import { isFeedNotFound, stateFeedTopic } from './feeds';
import type { CatalogItemState } from './types';

type FeedSigner = PrivateKey | Uint8Array | string;

export class NoStateFeedError extends Error {
  constructor(itemId: string) {
    super(`No state feed found for item: ${itemId}`);
    this.name = 'NoStateFeedError';
  }
}

// Read the current CatalogItemState from a per-item state feed.
// Throws NoStateFeedError if the feed has never been initialized (item not yet published).
// Any other failure (transient Bee error, unreadable state blob) is rethrown unchanged, so callers
// never mistake an unreachable feed for an empty one.
//
// The topic is bound to `catalogFeedOwner` (the cold catalog key), but the feed itself is
// owned by the hot state-feed signer — so the reader must address `stateFeedOwner`, the EOA
// of ITEM_STATE_FEED_PK, not the catalog owner.
export async function readItemState(
  bee: Bee,
  catalogFeedOwner: string,
  itemId: string,
  stateFeedOwner: string,
): Promise<CatalogItemState> {
  const topic = stateFeedTopic(catalogFeedOwner, itemId);
  const reader = bee.makeFeedReader(topic, stateFeedOwner);
  let stateRef: string;
  try {
    const result = await reader.downloadPayload();
    stateRef = result.payload.toUtf8();
  } catch (err) {
    if (isFeedNotFound(err)) throw new NoStateFeedError(itemId);
    throw err;
  }
  const stateData = await bee.downloadData(stateRef);
  return JSON.parse(stateData.toUtf8()) as CatalogItemState;
}

// Write an updated CatalogItemState to the per-item state feed.
// Uploads the state JSON blob to Swarm, then pushes a feed update pointing at the blob reference.
// Returns the Swarm reference of the newly uploaded state JSON.
export async function writeItemState(
  bee: Bee,
  signer: FeedSigner,
  catalogFeedOwner: string,
  state: CatalogItemState,
  postageBatchId: string,
): Promise<string> {
  const uploadResult = await bee.uploadData(postageBatchId, JSON.stringify(state));
  const stateRef = uploadResult.reference.toString();
  const topic = stateFeedTopic(catalogFeedOwner, state.itemId);
  const writer = bee.makeFeedWriter(topic, signer);
  await writer.uploadPayload(postageBatchId, stateRef);

  return stateRef;
}
