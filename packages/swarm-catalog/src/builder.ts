import { Bee, MantarayNode, PrivateKey } from '@ethersphere/bee-js';
import { CATALOG_FEED_TOPIC, isFeedNotFound, readCatalogFeedRoot } from './feeds';
import { itemManifestPath, itemSamplePath, CATALOG_MANIFEST_PATH } from './paths';
import {
  serializeItem,
  serializeCatalog,
  inlineMetadataFromItemDoc,
  type CatalogMeta,
} from './jsonld';
import { NoStateFeedError, readItemState, writeItemState } from './state';
import { SWARM_CAT_SUPERSEDED_BY } from './schemas/swarmCat';
import { LIFECYCLE_VALUES } from './types';
import type {
  CatalogItem,
  CatalogItemState,
  ContentSpec,
  Lifecycle,
  PaymentRequirements,
} from './types';

type FeedSigner = PrivateKey | Uint8Array | string;

interface BuilderOpts {
  bee: Bee;
  catalogFeedSigner: FeedSigner;
  itemStateFeedSigner: FeedSigner;
  postageBatchId: string;
}

interface PublishResult {
  catalogRoot: string;
  feedUpdateTxId: string;
  stateFeeds: Array<{ itemId: string; reference: string }>;
}

interface ActSeed {
  actHistoryRef: string;
  granteeRef: string;
}

// A queued lifecycle transition (§14.3). supersededBy names the replacement item, if any.
interface LifecycleChange {
  lifecycle: Lifecycle;
  supersededBy?: string;
}

export class SwarmCatalogBuilder {
  private readonly bee: Bee;
  private readonly catalogFeedSigner: FeedSigner;
  private readonly itemStateFeedSigner: FeedSigner;
  private readonly postageBatchId: string;
  // Derived from catalogFeedSigner — used as the catalog feed owner address for state feed topics.
  private readonly catalogFeedOwner: string;
  // Derived from itemStateFeedSigner — the owner the per-item state feeds are read from.
  private readonly stateFeedOwner: string;

  private staged = new Map<string, CatalogItem>();
  private removals = new Set<string>();
  private lifecycleChanges = new Map<string, LifecycleChange>();
  // Prototype extension: ACT history and grantee refs from caller's ACT wrapping step.
  // Only used for items with no state feed yet; an existing state is always carried forward.
  private actSeeds = new Map<string, ActSeed>();
  // Prototype extension: sample bytes to upload during publish().
  private sampleData = new Map<string, Uint8Array | string>();
  // Collection-level metadata (name/description/license) for catalog.jsonld (§5.2).
  private catalogMeta: CatalogMeta = {};

  constructor(opts: BuilderOpts) {
    this.bee = opts.bee;
    this.catalogFeedSigner = opts.catalogFeedSigner;
    this.itemStateFeedSigner = opts.itemStateFeedSigner;
    this.postageBatchId = opts.postageBatchId;

    // Validate both signers up front (fail fast at construction, not mid-publish). The catalog feed
    // (cold key) and per-item state feed (hot key) SHOULD use different keys so the cold key can
    // stay offline while the hot key signs grants on the purchase server. The two feeds use
    // different topics, so a shared key does not cause a Swarm collision — it only collapses that
    // cold/hot security boundary. Allowed (warn, do not throw) for single-operator setups.
    this.catalogFeedOwner = feedSignerAddress(opts.catalogFeedSigner, 'catalogFeedSigner');
    this.stateFeedOwner = feedSignerAddress(opts.itemStateFeedSigner, 'itemStateFeedSigner');
    if (this.catalogFeedOwner.toLowerCase() === this.stateFeedOwner.toLowerCase()) {
      console.warn(
        '[swarm-catalog] catalogFeedSigner and itemStateFeedSigner are the same key. The catalog ' +
          '(cold) and state (hot) feeds will share one signer — acceptable for a single-operator ' +
          'setup, but it exposes the cold catalog key wherever the hot state key runs.',
      );
    }
  }

  // Queue an item for the next publish. Validates immediately; throws on invalid input.
  stageItem(input: CatalogItem): void {
    const item = normalizeTags(input);
    validateItem(item);
    warnItem(item);
    this.staged.set(item.id, item);
  }

  // Queue removal of an item from the catalog Mantaray: every fork under /items/{itemId}/
  // (item.jsonld and sample leaves) is dropped.
  stageRemove(itemId: string): void {
    this.removals.add(itemId);
  }

  // Queue a lifecycle change (§14.3) for an item already in the catalog. publish() rewrites its
  // item.jsonld (lifecycle, dateModified, optional swarm-cat:supersededBy) and pushes a state-feed
  // update carrying the current ACT refs forward. Moving back to "active" clears supersededBy.
  // If the item is also staged, the change is applied to the staged item instead.
  stageLifecycle(itemId: string, lifecycle: Lifecycle, opts: { supersededBy?: string } = {}): void {
    if (!LIFECYCLE_VALUES.includes(lifecycle)) {
      throw new Error(`stageLifecycle: invalid lifecycle "${lifecycle}" (id: ${itemId})`);
    }
    if (opts.supersededBy === itemId) {
      throw new Error(`stageLifecycle: an item cannot supersede itself (id: ${itemId})`);
    }
    this.lifecycleChanges.set(itemId, { lifecycle, supersededBy: opts.supersededBy });
  }

  // Prototype extension: provide the initial ACT history and grantee refs for a staged item.
  // Required before publish() only for items with no state feed yet (first publish). An item that
  // already has a state feed keeps its current refs — they advance with every purchase, so
  // re-seeding them would revoke buyers' access — and any seed given for it is ignored.
  // In a full spec implementation the builder would handle ACT wrapping itself.
  seedActState(itemId: string, state: ActSeed): void {
    this.actSeeds.set(itemId, state);
  }

  // Prototype extension: provide raw sample bytes to upload during publish().
  // The bytes are uploaded and linked into the Mantaray at /items/{itemId}/{sample.path}.
  stageSampleData(itemId: string, data: Uint8Array | string): void {
    this.sampleData.set(itemId, data);
  }

  // Set collection-level metadata (name/description/license) for catalog.jsonld (§5.2).
  // Merges with any previously-set fields; only provided keys are written.
  setCatalogMeta(meta: CatalogMeta): void {
    if (meta.license && isUrlShaped(meta.license) && !isValidIri(meta.license)) {
      throw new Error(`setCatalogMeta: license is not a valid IRI "${meta.license}"`);
    }
    this.catalogMeta = { ...this.catalogMeta, ...meta };
  }

  // Compute the new Mantaray structure locally without uploading (§12.4 dry-run mode).
  // Returns an empty root string because no Swarm uploads are performed; every leaf points at a
  // 32-byte placeholder address rather than a real content reference. The manifest can be
  // inspected to verify the path layout (item.jsonld, sample, catalog.jsonld) and removals.
  //
  // NOTE: this does NOT load the previously-published catalog Mantaray — it reflects only the
  // currently staged changes. The real publish() does a copy-on-write merge against the prior
  // root, so a dry-run manifest is not a faithful preview of the final on-chain structure when
  // building on top of an existing catalog.
  async dryRun(): Promise<{ root: string; manifest: MantarayNode }> {
    const placeholder = new Uint8Array(32);
    const node = new MantarayNode();
    for (const [itemId, item] of this.staged) {
      if (item.sample && this.sampleData.has(itemId)) {
        node.addFork(itemSamplePath(itemId, item.sample.path), placeholder, null);
      }
      node.addFork(itemManifestPath(itemId), placeholder, itemForkMetadata(serializeItem(item)));
    }
    for (const itemId of this.removals) {
      if (this.staged.has(itemId)) continue;
      removeItemForks(node, itemId);
    }
    node.addFork(CATALOG_MANIFEST_PATH, placeholder, null);
    return { root: '', manifest: node };
  }

  // Publish all staged changes to Swarm and push the catalog feed update.
  // Maps to spec §12.2 steps 3–8 (steps 1–2 are delegated to the caller).
  async publish(): Promise<PublishResult> {
    // Apply pending lifecycle changes to staged items before validation.
    for (const [itemId, change] of this.lifecycleChanges) {
      const staged = this.staged.get(itemId);
      if (staged) {
        const supersededBy =
          change.supersededBy ?? (change.lifecycle === 'active' ? undefined : staged.supersededBy);
        this.staged.set(itemId, { ...staged, lifecycle: change.lifecycle, supersededBy });
      }
    }

    // All staged items are priced (validateItem rejects empty payment), so each needs ACT refs
    // for its state feed: the current ones from its existing state feed, or — for an item with no
    // state yet — the caller's seed. Read before anything is uploaded so a missing seed or an
    // unreachable state feed fails the publish with nothing written. A transient read error is
    // rethrown, never treated as "no state" (falling back to the seed would revoke buyers).
    // Lifecycle-only items are probed too, so their state-feed update (step 8) is not the first
    // place an unreachable state feed shows up.
    for (const itemId of new Set([...this.staged.keys(), ...this.lifecycleChanges.keys()])) {
      const prior = await this.readCurrentState(itemId);
      if (this.staged.has(itemId) && !prior && !this.actSeeds.has(itemId)) {
        throw new Error(
          `Missing ACT seed for priced item "${itemId}": it has no state feed yet. ` +
            'Call seedActState() before publish().',
        );
      }
    }

    // Step 5 (§12.2): Load previous catalog Mantaray (copy-on-write), or start fresh only if the
    // catalog feed has never been published. Any other read failure aborts the publish — starting
    // from an empty Mantaray would publish a catalog that silently drops every existing item.
    let prevRoot: string | null;
    try {
      prevRoot = await readCatalogFeedRoot(this.bee, this.catalogFeedOwner);
    } catch (err) {
      if (!isFeedNotFound(err)) {
        throw new Error(
          `Could not read the current catalog feed; nothing was published: ${(err as Error).message}`,
        );
      }
      prevRoot = null;
    }
    let manifest: MantarayNode;
    if (prevRoot) {
      manifest = await MantarayNode.unmarshal(this.bee, prevRoot);
      await manifest.loadRecursively(this.bee);
    } else {
      manifest = new MantarayNode();
    }

    const now = new Date().toISOString();

    // Steps 3–4 (§12.2): Upload samples + item.jsonld for each staged item.
    for (const [itemId, item] of this.staged) {
      // Step 3: Upload sample data if provided via stageSampleData().
      const sampleBytes = this.sampleData.get(itemId);
      if (item.sample && sampleBytes != null) {
        const sampleResult = await this.bee.uploadData(this.postageBatchId, sampleBytes);
        const sampleManifestPath = itemSamplePath(itemId, item.sample.path);
        upsertFork(
          manifest,
          sampleManifestPath,
          sampleResult.reference.toString(),
          forkMetadata(item.sample.encodingFormat, basename(item.sample.path)),
        );
      }

      // Step 4: Serialize and upload item.jsonld. Its fork carries the §5.5 inline metadata.
      const itemJsonLd = serializeItem(item);
      const itemJsonLdBytes = JSON.stringify(itemJsonLd, null, 2);
      const itemResult = await this.bee.uploadData(this.postageBatchId, itemJsonLdBytes);
      upsertFork(
        manifest,
        itemManifestPath(itemId),
        itemResult.reference.toString(),
        itemForkMetadata(itemJsonLd),
      );
    }

    // Process removals: drop every fork under /items/{itemId}/ (item.jsonld and samples).
    for (const itemId of this.removals) {
      if (removeItemForks(manifest, itemId) === 0) {
        console.warn(`[swarm-catalog] Removal of unknown item ${itemId}, nothing to remove`);
      }
    }

    // Process lifecycle changes for items NOT in the staged set (§14.3 step 1).
    // Prototype limitation: in-place Mantaray update requires downloading and re-uploading item.jsonld.
    // Errors propagate: the catalog feed is not updated yet, so a failed patch publishes nothing.
    const lifecycleUpdated: string[] = [];
    for (const [itemId, change] of this.lifecycleChanges) {
      if (this.staged.has(itemId)) continue; // already handled above
      const node = manifest.find(itemManifestPath(itemId));
      if (!node || !node.targetAddress || node.targetAddress.every((b) => b === 0)) {
        console.warn(`[swarm-catalog] Lifecycle change for unknown item ${itemId}, skipping`);
        continue;
      }
      const existing = await this.bee.downloadData(node.targetAddress);
      const parsed = JSON.parse(existing.toUtf8()) as Record<string, unknown>;
      parsed['lifecycle'] = change.lifecycle;
      if (change.supersededBy) {
        parsed[SWARM_CAT_SUPERSEDED_BY] = change.supersededBy;
      } else if (change.lifecycle === 'active') {
        delete parsed[SWARM_CAT_SUPERSEDED_BY];
      }
      parsed['dateModified'] = now;
      const updated = JSON.stringify(parsed, null, 2);
      const updatedResult = await this.bee.uploadData(this.postageBatchId, updated);
      // Rebuilt from the patched document, so the inline lifecycle follows the change.
      upsertFork(
        manifest,
        itemManifestPath(itemId),
        updatedResult.reference.toString(),
        itemForkMetadata(parsed),
      );
      lifecycleUpdated.push(itemId);
    }

    // Upload catalog.jsonld (collection-level metadata). itemCount is the catalog-wide total,
    // derived from the final Mantaray AFTER adds/removals/lifecycle changes — not from the
    // staged set — so it stays correct under copy-on-write publishes and removals.
    const catalogJsonLd = serializeCatalog(countCatalogItems(manifest), this.catalogMeta);
    const catalogJsonLdBytes = JSON.stringify(catalogJsonLd, null, 2);
    const catalogDataResult = await this.bee.uploadData(this.postageBatchId, catalogJsonLdBytes);
    upsertFork(
      manifest,
      CATALOG_MANIFEST_PATH,
      catalogDataResult.reference.toString(),
      forkMetadata(JSONLD_CONTENT_TYPE, 'catalog.jsonld'),
    );

    // Step 6 (§12.2): Upload new Mantaray and capture root reference.
    const saveResult = await manifest.saveRecursively(this.bee, this.postageBatchId);
    const catalogRoot = saveResult.reference.toString();

    // Step 7 (§12.2): Push catalog feed update — bare 64-char hex payload, no envelope.
    const catalogFeedWriter = this.bee.makeFeedWriter(CATALOG_FEED_TOPIC, this.catalogFeedSigner);
    const feedResult = await catalogFeedWriter.uploadPayload(this.postageBatchId, catalogRoot);
    const feedUpdateTxId = feedResult.reference.toString();

    // Step 8 (§12.2) / §14.3 step 3: write per-item state feeds — initialize them for new items,
    // update lifecycle/version/catalogRootAtUpdate for items that already have one. The current
    // state is re-read right before each write (the purchase server may have advanced the ACT
    // refs since the gate above) and its ACT refs are carried forward; the seed is used only when
    // the item has no state feed. No lock spans the read and the write, so a grant landing in
    // that window can still be overwritten — the purchase server's retry (§14.5) restores it.
    const stateFeedResults: Array<{ itemId: string; reference: string }> = [];
    // Fields this publish changes per item: staged items take lifecycle + version from the item,
    // lifecycle-only items keep the version already in their state.
    const stateChanges = new Map<string, Pick<CatalogItemState, 'lifecycle' | 'version'>>();
    for (const [itemId, item] of this.staged) {
      stateChanges.set(itemId, { lifecycle: item.lifecycle, version: item.version });
    }
    for (const itemId of lifecycleUpdated) {
      stateChanges.set(itemId, { lifecycle: this.lifecycleChanges.get(itemId)!.lifecycle });
    }
    for (const [itemId, changes] of stateChanges) {
      const prior = await this.readCurrentState(itemId);
      const actSeed = this.actSeeds.get(itemId);
      if (
        prior &&
        actSeed &&
        (actSeed.actHistoryRef !== prior.actHistoryRef || actSeed.granteeRef !== prior.granteeRef)
      ) {
        console.warn(
          `[swarm-catalog] Ignoring ACT seed for ${itemId}: its state feed already exists, so ` +
            'the current actHistoryRef/granteeRef are carried forward.',
        );
      }
      let base: CatalogItemState;
      if (prior) {
        base = prior;
      } else if (actSeed && this.staged.has(itemId)) {
        base = { itemId, ...actSeed, lifecycle: changes.lifecycle, dateModified: now };
      } else if (this.staged.has(itemId)) {
        // The gate saw a state feed that is now gone; there are no refs to write.
        throw new Error(
          `State feed for "${itemId}" disappeared during publish and no ACT seed was given.`,
        );
      } else {
        console.warn(
          `[swarm-catalog] Item ${itemId} has no state feed; lifecycle updated in the catalog only`,
        );
        continue;
      }
      const state: CatalogItemState = {
        ...base,
        itemId,
        ...changes,
        catalogRootAtUpdate: catalogRoot,
        dateModified: now,
      };
      const stateRef = await writeItemState(
        this.bee,
        this.itemStateFeedSigner,
        this.catalogFeedOwner,
        state,
        this.postageBatchId,
      );
      stateFeedResults.push({ itemId, reference: stateRef });
    }

    // The builder is single-use per publish. Clear staged work so a reused instance starts
    // clean. catalogMeta is intentionally retained (collection-level, not per-publish).
    this.staged.clear();
    this.removals.clear();
    this.lifecycleChanges.clear();
    this.actSeeds.clear();
    this.sampleData.clear();

    return { catalogRoot, feedUpdateTxId, stateFeeds: stateFeedResults };
  }

  // Current CatalogItemState of an item, or null if its state feed was never written (404).
  // Transient errors propagate — callers must not treat them as "no state".
  private async readCurrentState(itemId: string): Promise<CatalogItemState | null> {
    try {
      return await readItemState(this.bee, this.catalogFeedOwner, itemId, this.stateFeedOwner);
    } catch (err) {
      if (err instanceof NoStateFeedError) return null;
      throw err;
    }
  }
}

// JSON-LD documents are served as application/ld+json so the bzz endpoint returns the
// correct Content-Type when a leaf is fetched directly by URL.
const JSONLD_CONTENT_TYPE = 'application/ld+json';

// Build Mantaray fork metadata so the bzz endpoint serves a leaf with the right MIME type
// (and a filename for downloads). Returns null when no content type is known, leaving the
// fork metadata empty rather than guessing.
function forkMetadata(
  contentType: string | undefined,
  filename: string,
): Record<string, string> | null {
  if (!contentType) return null;
  return { 'Content-Type': contentType, Filename: filename };
}

// Fork metadata for an item's item.jsonld leaf: the bzz Content-Type/Filename plus the §5.5
// inline list-view fields. Spec §5.5 puts them on "the fork that points at /items/{itemId}/";
// bee-js keeps metadata only on leaf forks, so they go on the item.jsonld leaf — the one fork
// every item has — and are rewritten whenever item.jsonld is (publish, lifecycle change) and
// dropped with it on removal.
function itemForkMetadata(itemDoc: Record<string, unknown>): Record<string, string> {
  return {
    'Content-Type': JSONLD_CONTENT_TYPE,
    Filename: 'item.jsonld',
    ...inlineMetadataFromItemDoc(itemDoc),
  };
}

function basename(path: string): string {
  return path.split('/').pop() ?? path;
}

// Add or replace a fork at `path`. bee-js MantarayNode.addFork is a silent no-op when the
// exact path already exists (it never updates the leaf's targetAddress/metadata), so a
// copy-on-write republish would carry the stale leaf forward. Remove any existing fork first.
function upsertFork(
  manifest: MantarayNode,
  path: string,
  reference: string,
  metadata: Record<string, string> | null,
): void {
  if (manifest.find(path)) {
    manifest.removeFork(path);
  }
  manifest.addFork(path, reference, metadata);
}

// Remove every fork under /items/{itemId}/ (item.jsonld and sample leaves). Returns how many
// leaves were removed. Paths come from collect(), so only existing forks are removed — bee-js
// removeFork throws on a missing path.
function removeItemForks(manifest: MantarayNode, itemId: string): number {
  const prefix = `items/${itemId}/`;
  const paths = manifest
    .collect()
    .map((node) => node.fullPathString)
    .filter((path) => path.replace(/^\//, '').startsWith(prefix));
  for (const path of paths) {
    manifest.removeFork(path);
  }
  return paths.length;
}

// Count the /items/{itemId}/item.jsonld leaves in the catalog Mantaray — the catalog-wide
// item total written to catalog.jsonld (swarm-cat:itemCount). Sample leaves
// (/items/{itemId}/sample/...) and /catalog.jsonld are excluded by the path shape.
const ITEM_JSONLD_PATH_RE = /^\/?items\/[^/]+\/item\.jsonld$/;
function countCatalogItems(manifest: MantarayNode): number {
  return manifest.collect().filter((node) => ITEM_JSONLD_PATH_RE.test(node.fullPathString)).length;
}

// Tags are lowercase (§6.3, and the §5.5 inline list is lowercase). Mixed-case tags are
// lowercased with a warning rather than rejected — the spec states lowercase without a MUST.
function normalizeTags(input: CatalogItem): CatalogItem {
  if (!input.tags || input.tags.every((t) => t === t.toLowerCase())) return input;
  console.warn(`[swarm-catalog] Warning: tags lowercased for item ${input.id}`);
  return { ...input, tags: input.tags.map((t) => t.toLowerCase()) };
}

// --- Validation (§12.3) ---
function validateItem(input: CatalogItem): void {
  if (input.id !== input.storage.reference) {
    throw new Error(
      `CatalogItem validation: id must equal storage.reference ` +
        `(id: ${input.id}, storage.reference: ${input.storage.reference})`,
    );
  }
  if (!input.payment || input.payment.length === 0) {
    throw new Error(`CatalogItem validation: payment array must not be empty (id: ${input.id})`);
  }
  if (!LIFECYCLE_VALUES.includes(input.lifecycle)) {
    throw new Error(
      `CatalogItem validation: invalid lifecycle "${input.lifecycle}" (id: ${input.id})`,
    );
  }

  const c = input.content;
  // Use a plain record for runtime presence checks — TypeScript's required fields
  // would otherwise narrow the conditions to never.
  const cr = c as ContentSpec & Record<string, unknown>;
  if (!cr.encodingFormat) {
    throw new Error(`CatalogItem validation: content.encodingFormat is required (id: ${input.id})`);
  }
  if ((c.type === 'image' || c.type === 'video') && (cr.width == null || cr.height == null)) {
    throw new Error(
      `CatalogItem validation: width and height are required for ${c.type} content (id: ${input.id})`,
    );
  }
  if ((c.type === 'video' || c.type === 'audio') && cr.duration == null) {
    throw new Error(
      `CatalogItem validation: duration is required for ${c.type} content (id: ${input.id})`,
    );
  }
  if (input.license && isUrlShaped(input.license) && !isValidIri(input.license)) {
    throw new Error(
      `CatalogItem validation: license is not a valid IRI "${input.license}" (id: ${input.id})`,
    );
  }
  // §6.3: tags MUST be unique. Checked after lowercasing, so "AI" and "ai" are duplicates.
  const seenTags = new Set<string>();
  for (const tag of input.tags ?? []) {
    if (seenTags.has(tag)) {
      throw new Error(`CatalogItem validation: duplicate tag "${tag}" (id: ${input.id})`);
    }
    seenTags.add(tag);
  }
  for (const p of input.payment as PaymentRequirements[]) {
    if (p.facilitator && !isValidIri(p.facilitator)) {
      throw new Error(
        `CatalogItem validation: payment.facilitator is not a valid IRI "${p.facilitator}" (id: ${input.id})`,
      );
    }
  }
}

function warnItem(input: CatalogItem): void {
  if (!input.license) {
    console.warn(`[swarm-catalog] Warning: license missing for item ${input.id}`);
  }
  if (input.tags && input.tags.length > 20) {
    console.warn(
      `[swarm-catalog] Warning: tags exceed soft cap of 20 for item ${input.id} (${input.tags.length} tags)`,
    );
  }
  // The §5.5 inline tag list is comma-separated, so a tag containing a comma reads back split.
  const commaTag = input.tags?.find((t) => t.includes(','));
  if (commaTag) {
    console.warn(
      `[swarm-catalog] Warning: tag "${commaTag}" contains a comma and will be split in the inline ` +
        `fork metadata for item ${input.id}`,
    );
  }
  if (!input.sample && input.payment.length > 0) {
    const maxAmount = Math.max(...input.payment.map((p) => parseInt(p.amount, 10) || 0));
    if (maxAmount >= 1_000_000) {
      console.warn(
        `[swarm-catalog] Warning: no sample for item ${input.id} with price ${maxAmount} (≥ 1 USDC equivalent)`,
      );
    }
  }
}

// Derive the EOA address (0x-prefixed, lowercase hex) for a feed signer, validating the key.
// Throws a labelled error if the key is malformed so construction fails fast.
function feedSignerAddress(signer: FeedSigner, label: string): string {
  let pk: PrivateKey;
  try {
    pk = new PrivateKey(signer);
  } catch (err) {
    throw new Error(`${label} is not a valid private key: ${(err as Error).message}`);
  }
  return '0x' + pk.publicKey().address().toHex();
}

function isUrlShaped(s: string): boolean {
  return s.startsWith('http://') || s.startsWith('https://') || s.startsWith('ftp://');
}

function isValidIri(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}
