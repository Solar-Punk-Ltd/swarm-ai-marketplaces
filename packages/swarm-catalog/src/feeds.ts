import { Bee } from '@ethersphere/bee-js';
import { keccak256, toUtf8Bytes, getBytes, concat } from 'ethers';

// Fixed protocol constant — topic for all catalog SOC feeds, no chain or agent identity encoded.
// keccak256("swarm-ai-catalog.v1") — 0x-prefixed hex string, accepted directly by bee-js makeFeedWriter/makeFeedReader.
export const CATALOG_FEED_TOPIC: string = keccak256(toUtf8Bytes('swarm-ai-catalog.v1'));

export function stateFeedTopic(catalogFeedOwner: string, itemId: string): string {
  return keccak256(
    concat([
      toUtf8Bytes('swarm-ai-catalog-state.v1'),
      getBytes(catalogFeedOwner), // 20-byte EOA address
      toUtf8Bytes(itemId), // 64-char hex itemId
    ]),
  );
}

const CATALOG_ROOT_RE = /^[0-9a-fA-F]{64}$/;

// Read the catalog feed and return the bare 64-char hex Mantaray root reference.
// Throws if the feed has never been published; isFeedNotFound() tells that case apart from a
// transient Bee error. A payload that is not a bare 64-char hex reference (§4.1) throws a plain
// error (no 404 status), so it is never mistaken for an unpublished feed.
export async function readCatalogFeedRoot(bee: Bee, owner: string): Promise<string> {
  const reader = bee.makeFeedReader(CATALOG_FEED_TOPIC, owner);
  const result = await reader.downloadPayload();
  const root = result.payload.toUtf8();
  if (!CATALOG_ROOT_RE.test(root)) {
    const shown = root.length > 80 ? `${root.slice(0, 80)}…` : root;
    throw new Error(
      `Catalog feed of ${owner} does not hold a bare 64-char hex Mantaray root (got "${shown}")`,
    );
  }
  return root;
}

// True when a feed read failed because the feed has no update yet. bee-js 12 reports that as a
// BeeResponseError with HTTP status 404; anything else (timeouts, 5xx, connection errors) is
// transient and must not be mistaken for "never published". Duck-typed on `status` so it also
// works for errors thrown through mocked bee-js modules.
export function isFeedNotFound(err: unknown): boolean {
  return (err as { status?: unknown } | null)?.status === 404;
}
