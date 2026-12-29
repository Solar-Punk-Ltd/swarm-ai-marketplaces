import { Bee, MantarayNode } from '@ethersphere/bee-js';
import {
  readCatalogFeedRoot,
  parseInlineMetadata,
  contentTypeFromJsonLdType,
  CATALOG_MANIFEST_PATH,
  itemManifestPath,
  itemSamplePath,
  type CatalogMeta,
  type Lifecycle,
  type PaymentRequirements,
} from '@solarpunk/swarm-catalog';

// Collection-level metadata as read back from /catalog.jsonld. Extends the publisher-side
// CatalogMeta (name/description/license) with the protocol-managed fields the document also
// carries (§5.2).
export interface CatalogMetaResult extends CatalogMeta {
  itemCount?: number;
  protocolVersion?: string;
  dateModified?: string;
}

// Price as shown in a list tile. Inline metadata (§5.5) carries only amount + asset; the
// remaining PaymentRequirements fields are present when the summary came from item.jsonld.
export type PriceSummary = Pick<PaymentRequirements, 'amount' | 'asset'> &
  Partial<PaymentRequirements>;

// Lightweight list-view type (§13.1). Built from the inline Mantaray fork metadata (§5.5) when
// the item's fork carries a complete set, otherwise from item.jsonld. Inline metadata is an
// advisory cache: the detail view (getItem) always reads item.jsonld, which is authoritative
// whenever the two disagree.
export interface CatalogItemSummary {
  itemId: string;
  name: string;
  description?: string; // only in item.jsonld, so absent for inline summaries
  contentType: string; // image | video | audio | text | document | dataset | bytes
  encodingFormat?: string;
  lifecycle: Lifecycle;
  tags: string[];
  payment: PriceSummary[];
  version?: string;
  dateAdded?: string;
  hasSample: boolean;
  source: 'inline' | 'item.jsonld';
}

// Sample blob + its declared MIME type, for the open-access sample proxy (§13.3).
export interface SampleBlob {
  data: Uint8Array;
  encodingFormat: string;
}

// /items/{itemId}/item.jsonld — capture group 1 is the itemId.
const ITEM_JSONLD_PATH_RE = /^\/?items\/([^/]+)\/item\.jsonld$/;
// /items/{itemId}/{rest} — group 1 is the itemId, group 2 the path below the item directory.
const ITEM_LEAF_PATH_RE = /^\/?items\/([^/]+)\/(.+)$/;

// Resolve catalog feed → Mantaray root → fully-loaded manifest. Topic is the fixed
// CATALOG_FEED_TOPIC constant; only the owner varies. Throws if the feed was never published.
async function loadCatalogManifest(bee: Bee, catalogFeedOwner: string): Promise<MantarayNode> {
  const root = await readCatalogFeedRoot(bee, catalogFeedOwner);
  const manifest = await MantarayNode.unmarshal(bee, root);
  await manifest.loadRecursively(bee);
  return manifest;
}

function hasTarget(node: MantarayNode | null | undefined): node is MantarayNode {
  return !!node?.targetAddress && !node.targetAddress.every((b) => b === 0);
}

async function downloadJson(bee: Bee, target: Uint8Array): Promise<Record<string, unknown>> {
  const raw = await bee.downloadData(target);
  return JSON.parse(raw.toUtf8()) as Record<string, unknown>;
}

function summarize(itemId: string, doc: Record<string, unknown>): CatalogItemSummary {
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  return {
    itemId,
    name: str(doc.name) ?? itemId,
    description: str(doc.description) ?? '',
    contentType: contentTypeFromJsonLdType(doc['@type']) ?? 'unknown',
    encodingFormat: str(doc.encodingFormat),
    lifecycle: (str(doc.lifecycle) ?? 'active') as Lifecycle,
    tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
    payment: Array.isArray(doc.payment) ? (doc.payment as PaymentRequirements[]) : [],
    version: str(doc.version),
    dateAdded: str(doc.dateAdded),
    hasSample: typeof doc.sample === 'object' && doc.sample !== null,
    source: 'item.jsonld',
  };
}

// List-view summary from the item fork's inline metadata (§5.5), or null when the fork carries
// no complete set. hasSample comes from the manifest: whether the item has any leaf besides
// item.jsonld (samples are the only other leaves under /items/{itemId}/).
function summarizeInline(
  itemId: string,
  node: MantarayNode,
  hasSample: boolean,
): CatalogItemSummary | null {
  const inline = parseInlineMetadata(node.metadata);
  if (!inline) return null;
  return {
    itemId,
    name: inline.name,
    contentType: inline.contentType,
    encodingFormat: inline.encodingFormat,
    lifecycle: inline.lifecycle,
    tags: inline.tags,
    payment:
      inline.priceMinor && inline.priceAsset
        ? [{ amount: inline.priceMinor, asset: inline.priceAsset }]
        : [],
    version: inline.version,
    dateAdded: inline.dateAdded,
    hasSample,
    source: 'inline',
  };
}

// Resolve the catalog feed → Mantaray root → /catalog.jsonld and return its collection-level
// metadata (§13 reader flow, scoped to the collection document only). Throws if the feed has
// never been published or the leaf is absent/invalid — callers wanting an optional header catch.
export async function readCatalogMeta(
  bee: Bee,
  catalogFeedOwner: string,
): Promise<CatalogMetaResult> {
  const manifest = await loadCatalogManifest(bee, catalogFeedOwner);
  const node = manifest.find(CATALOG_MANIFEST_PATH);
  if (!hasTarget(node)) {
    throw new Error('catalog.jsonld not found in catalog manifest');
  }

  const doc = await downloadJson(bee, node.targetAddress);
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;

  return {
    name: str(doc.name),
    description: str(doc.description),
    license: str(doc.license),
    itemCount: num(doc['swarm-cat:itemCount']),
    protocolVersion: str(doc['swarm-cat:protocolVersion']),
    dateModified: str(doc.dateModified),
  };
}

// Enumerate every /items/{itemId}/item.jsonld leaf and summarize it for the list view (§13.1):
// from the fork's inline metadata (§5.5) when complete, otherwise by fetching item.jsonld.
// No lifecycle filtering — the UI is responsible for marking/hiding retired items (§13).
export async function listItems(catalogFeedOwner: string, bee: Bee): Promise<CatalogItemSummary[]> {
  const manifest = await loadCatalogManifest(bee, catalogFeedOwner);
  const nodes = manifest.collect();
  const leaves = nodes.filter((n) => ITEM_JSONLD_PATH_RE.test(n.fullPathString));
  // Items with at least one leaf besides item.jsonld, i.e. a sample.
  const withSample = new Set<string>();
  for (const n of nodes) {
    const m = ITEM_LEAF_PATH_RE.exec(n.fullPathString);
    if (m && m[2] !== 'item.jsonld') withSample.add(m[1]);
  }

  const summaries = await Promise.all(
    leaves.map(async (node) => {
      if (!hasTarget(node)) return null;
      const itemId = ITEM_JSONLD_PATH_RE.exec(node.fullPathString)![1];
      const inline = summarizeInline(itemId, node, withSample.has(itemId));
      if (inline) return inline;
      const doc = await downloadJson(bee, node.targetAddress);
      return summarize(itemId, doc);
    }),
  );
  return summaries.filter((s): s is CatalogItemSummary => s !== null);
}

// Fetch the full item.jsonld document for a single item (§13.2 detail view). Returned as the
// raw JSON-LD object (with @context/@type and flattened content fields) — not a CatalogItem —
// because the detail view renders the document verbatim.
export async function getItem(
  catalogFeedOwner: string,
  itemId: string,
  bee: Bee,
): Promise<Record<string, unknown>> {
  const manifest = await loadCatalogManifest(bee, catalogFeedOwner);
  const node = manifest.find(itemManifestPath(itemId));
  if (!hasTarget(node)) throw new Error(`Item ${itemId} not found in catalog`);
  return downloadJson(bee, node.targetAddress);
}

// List the Mantaray paths of an item's sample assets (everything under /items/{itemId}/ except
// item.jsonld). Paths only — the sample proxy reads encodingFormat from item.jsonld.sample.
export async function getSamplePaths(
  catalogFeedOwner: string,
  itemId: string,
  bee: Bee,
): Promise<string[]> {
  const manifest = await loadCatalogManifest(bee, catalogFeedOwner);
  const prefix = `items/${itemId}/`;
  return manifest
    .collect()
    .map((n) => n.fullPathString.replace(/^\//, ''))
    .filter((p) => p.startsWith(prefix) && p !== `${prefix}item.jsonld`)
    .map((p) => `/${p}`);
}

// Fetch a single sample blob for the open-access sample proxy (§13.3): read item.jsonld for the
// sample descriptor (path + encodingFormat), then download the blob at /items/{itemId}/{path}.
// Sample content is never ACT-protected — it is always open-access.
export async function getSample(
  catalogFeedOwner: string,
  itemId: string,
  bee: Bee,
): Promise<SampleBlob> {
  const manifest = await loadCatalogManifest(bee, catalogFeedOwner);

  const itemNode = manifest.find(itemManifestPath(itemId));
  if (!hasTarget(itemNode)) throw new Error(`Item ${itemId} not found in catalog`);
  const doc = await downloadJson(bee, itemNode.targetAddress);

  const sample = doc.sample as { path?: string; encodingFormat?: string } | undefined;
  if (!sample?.path) throw new Error(`Item ${itemId} has no sample`);

  const sampleNode = manifest.find(itemSamplePath(itemId, sample.path));
  if (!hasTarget(sampleNode)) throw new Error(`Sample blob not found for item ${itemId}`);

  const raw = await bee.downloadData(sampleNode.targetAddress);
  return {
    data: raw.toUint8Array(),
    encodingFormat:
      typeof sample.encodingFormat === 'string'
        ? sample.encodingFormat
        : 'application/octet-stream',
  };
}
