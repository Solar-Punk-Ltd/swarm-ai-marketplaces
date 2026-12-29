/**
 * MCP Tool: set_item_lifecycle
 *
 * Changes the lifecycle of an item already in the catalog (spec §14.3): active → deprecated →
 * retired, optionally naming the replacement item (swarm-cat:supersededBy). Thin orchestration
 * layer over SwarmCatalogBuilder.stageLifecycle: publish() rewrites the item's item.jsonld
 * (lifecycle, dateModified, supersededBy), copy-on-writes the catalog Mantaray, pushes the
 * catalog feed update, then pushes a per-item state-feed update with the new lifecycle and
 * catalog root, carrying the current ACT refs forward so buyers keep access.
 *
 * The catalog is authoritative for lifecycle; the state-feed update only keeps the publisher's
 * ACT-state record consistent. An item without a state feed is updated in the catalog only.
 */
import { Bee, MantarayNode, PrivateKey } from '@ethersphere/bee-js';
import {
  SwarmCatalogBuilder,
  isFeedNotFound,
  itemManifestPath,
  readCatalogFeedRoot,
} from '@solarpunk/swarm-catalog';
import config from '../../config';
import {
  getErrorMessage,
  getResponseWithStructuredContent,
  getToolErrorResponse,
  ToolResponse,
} from '../../utils';
import { SetItemLifecycleArgs } from './models';

export async function setItemLifecycle(
  args: SetItemLifecycleArgs,
  bee: Bee,
): Promise<ToolResponse> {
  const catalogFeedSigner = config.bee.catalogFeedPrivateKey;
  if (!catalogFeedSigner) {
    return getToolErrorResponse('Missing catalog feed signer. Set BEE_FEED_PK (cold key).');
  }

  const itemStateFeedSigner = config.bee.itemStateFeedPrivateKey;
  if (!itemStateFeedSigner) {
    return getToolErrorResponse(
      'Missing per-item state feed signer. Set ITEM_STATE_FEED_PK (hot key).',
    );
  }

  const postageBatchId = args.postageBatchId ?? config.bee.postageBatchId;
  if (!postageBatchId) {
    return getToolErrorResponse(
      'Missing postage batch. Set POSTAGE_BATCH_ID or pass postageBatchId.',
    );
  }

  // The owner of the catalog feed is the EOA derived from the catalog feed signer.
  let owner: string;
  try {
    owner = '0x' + new PrivateKey(catalogFeedSigner).publicKey().address().toHex();
  } catch (err) {
    return getToolErrorResponse(
      `Invalid catalog feed signer (BEE_FEED_PK): ${getErrorMessage(err)}`,
    );
  }

  // The builder skips (with only a warning) a lifecycle change for an item it cannot find, so
  // check the item — and its replacement — against the current catalog first.
  let manifest: MantarayNode;
  try {
    const root = await readCatalogFeedRoot(bee, owner);
    manifest = await MantarayNode.unmarshal(bee, root);
    await manifest.loadRecursively(bee);
  } catch (err) {
    if (isFeedNotFound(err)) {
      return getToolErrorResponse(`No catalog published yet for owner ${owner}.`);
    }
    return getToolErrorResponse(
      `Could not read catalog for owner ${owner}: ${getErrorMessage(err)}`,
    );
  }
  if (!manifest.find(itemManifestPath(args.itemId))) {
    return getToolErrorResponse(`Item ${args.itemId} is not in the catalog.`);
  }
  if (args.supersededBy && !manifest.find(itemManifestPath(args.supersededBy))) {
    return getToolErrorResponse(
      `Replacement item ${args.supersededBy} (supersededBy) is not in the catalog.`,
    );
  }

  // The builder warns (does not throw) when the cold and hot signers are the same key.
  let builder: SwarmCatalogBuilder;
  try {
    builder = new SwarmCatalogBuilder({
      bee,
      catalogFeedSigner,
      itemStateFeedSigner,
      postageBatchId,
    });
    builder.stageLifecycle(args.itemId, args.lifecycle, { supersededBy: args.supersededBy });
  } catch (err) {
    return getToolErrorResponse(`Failed to stage lifecycle change: ${getErrorMessage(err)}`);
  }

  try {
    const result = await builder.publish();
    const stateNote =
      result.stateFeeds.length > 0
        ? ''
        : ' The item has no state feed, so only the catalog was updated.';
    return getResponseWithStructuredContent({
      ...result,
      itemId: args.itemId,
      lifecycle: args.lifecycle,
      ...(args.supersededBy ? { supersededBy: args.supersededBy } : {}),
      message: `Set lifecycle of ${args.itemId} to ${args.lifecycle}.${stateNote}`,
    });
  } catch (err) {
    return getToolErrorResponse(`Lifecycle change failed: ${getErrorMessage(err)}`);
  }
}
