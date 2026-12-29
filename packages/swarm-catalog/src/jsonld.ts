import { LIFECYCLE_VALUES } from './types';
import type { CatalogItem, ContentType, Lifecycle } from './types';
import {
  CROISSANT_CONFORMS_TO,
  CR_DATASET,
  CR_RECORD_SET,
  CR_FIELD,
  CR_CONFORMS_TO,
  CR_RECORD_SET_PROP,
  CR_FIELD_PROP,
  CR_DATA_TYPE_PROP,
} from './schemas/croissant';
import {
  SWARM_CAT_CONTEXT,
  SWARM_CAT_PROTOCOL_VERSION,
  SWARM_CAT_CATALOG_ITEM,
  SWARM_CAT_SWARM_STORAGE,
  SWARM_CAT_PAYMENT_REQUIREMENTS,
  SWARM_CAT_SAMPLE_SPEC,
  SWARM_CAT_CATALOG,
  SWARM_CAT_COLOR_SPACE,
  SWARM_CAT_FPS,
  SWARM_CAT_CODEC,
  SWARM_CAT_HAS_AUDIO,
  SWARM_CAT_CHANNELS,
  SWARM_CAT_SAMPLE_RATE,
  SWARM_CAT_IS_MULTI_FILE,
  SWARM_CAT_MODEL_ARCHITECTURE,
  SWARM_CAT_PARAMETERS,
  SWARM_CAT_SUPERSEDED_BY,
  SWARM_CAT_ITEM_COUNT,
  SWARM_CAT_PROTOCOL_VERSION_PROP,
  SWARM_CAT_INLINE_NAME,
  SWARM_CAT_INLINE_CONTENT_TYPE,
  SWARM_CAT_INLINE_ENCODING_FORMAT,
  SWARM_CAT_INLINE_PRICE_MINOR,
  SWARM_CAT_INLINE_PRICE_ASSET,
  SWARM_CAT_INLINE_TAGS,
  SWARM_CAT_INLINE_DATE_ADDED,
  SWARM_CAT_INLINE_VERSION,
  SWARM_CAT_INLINE_LIFECYCLE,
} from './schemas/swarmCat';
import {
  SC_IMAGE_OBJECT,
  SC_VIDEO_OBJECT,
  SC_AUDIO_OBJECT,
  SC_TEXT_DIGITAL_DOCUMENT,
  SC_CREATIVE_WORK,
  SC_DATASET,
  SC_MEDIA_OBJECT,
  SC_DATA_CATALOG,
} from './schemas/schemaOrg';

const CONTENT_TYPE_MAP: Record<ContentType, string[]> = {
  image: [SWARM_CAT_CATALOG_ITEM, SC_IMAGE_OBJECT],
  video: [SWARM_CAT_CATALOG_ITEM, SC_VIDEO_OBJECT],
  audio: [SWARM_CAT_CATALOG_ITEM, SC_AUDIO_OBJECT],
  text: [SWARM_CAT_CATALOG_ITEM, SC_TEXT_DIGITAL_DOCUMENT],
  document: [SWARM_CAT_CATALOG_ITEM, SC_CREATIVE_WORK],
  dataset: [SWARM_CAT_CATALOG_ITEM, CR_DATASET, SC_DATASET],
  bytes: [SWARM_CAT_CATALOG_ITEM, SC_MEDIA_OBJECT],
};

// Serialize a CatalogItem to its item.jsonld object.
// Uses schema.org property names where schema.org has them; swarm-cat: prefix for protocol extensions.
// The @context document (https://swarm-ai-catalog.eth/v1) aliases bare names like storage/payment/lifecycle.
export function serializeItem(item: CatalogItem): Record<string, unknown> {
  const content = item.content;
  const doc: Record<string, unknown> = {
    '@context': SWARM_CAT_CONTEXT,
    '@type': CONTENT_TYPE_MAP[content.type],
    id: item.id,
    name: item.name,
    description: item.description,
    encodingFormat: content.encodingFormat,
  };

  // schema.org fields present on multiple content types
  if ('width' in content) doc.width = content.width;
  if ('height' in content) doc.height = content.height;
  if ('duration' in content) doc.duration = content.duration;
  if ('contentSize' in content && content.contentSize != null)
    doc.contentSize = content.contentSize;
  if ('bitrate' in content && content.bitrate != null) doc.bitrate = content.bitrate;
  if ('wordCount' in content && content.wordCount != null) doc.wordCount = content.wordCount;
  if ('inLanguage' in content && content.inLanguage != null) doc.inLanguage = content.inLanguage;

  // swarm-cat: extension properties (not in schema.org)
  if ('colorSpace' in content && content.colorSpace != null)
    doc[SWARM_CAT_COLOR_SPACE] = content.colorSpace;
  if ('fps' in content && content.fps != null) doc[SWARM_CAT_FPS] = content.fps;
  if ('codec' in content && content.codec != null) doc[SWARM_CAT_CODEC] = content.codec;
  if ('hasAudio' in content && content.hasAudio != null)
    doc[SWARM_CAT_HAS_AUDIO] = content.hasAudio;
  if ('channels' in content && content.channels != null) doc[SWARM_CAT_CHANNELS] = content.channels;
  if ('sampleRate' in content && content.sampleRate != null)
    doc[SWARM_CAT_SAMPLE_RATE] = content.sampleRate;
  if ('isMultiFile' in content && content.isMultiFile != null)
    doc[SWARM_CAT_IS_MULTI_FILE] = content.isMultiFile;
  if ('modelArchitecture' in content && content.modelArchitecture != null)
    doc[SWARM_CAT_MODEL_ARCHITECTURE] = content.modelArchitecture;
  if ('parameters' in content && content.parameters != null)
    doc[SWARM_CAT_PARAMETERS] = content.parameters;

  // Croissant 1.1 fields for dataset type
  if (content.type === 'dataset' && content.recordSets && content.recordSets.length > 0) {
    doc[CR_CONFORMS_TO] = CROISSANT_CONFORMS_TO;
    doc[CR_RECORD_SET_PROP] = content.recordSets.map((rs) => ({
      '@type': CR_RECORD_SET,
      name: rs.name,
      [CR_FIELD_PROP]: rs.fields.map((f) => ({
        '@type': CR_FIELD,
        name: f.name,
        [CR_DATA_TYPE_PROP]: f.dataType,
      })),
    }));
  }

  // Protocol fields (aliased in @context, use bare names matching spec examples)
  const storage: Record<string, unknown> = {
    '@type': SWARM_CAT_SWARM_STORAGE,
    reference: item.storage.reference,
  };
  if (item.storage.contentSize != null) storage.contentSize = item.storage.contentSize;
  doc.storage = storage;
  doc.payment = item.payment.map((p) => {
    const entry: Record<string, unknown> = {
      '@type': SWARM_CAT_PAYMENT_REQUIREMENTS,
      scheme: p.scheme,
      chainId: p.chainId,
      asset: p.asset,
      amount: p.amount,
      payTo: p.payTo,
    };
    if (p.facilitator) entry.facilitator = p.facilitator;
    if (p.description) entry.description = p.description;
    return entry;
  });
  doc.lifecycle = item.lifecycle;

  if (item.sample) {
    const sampleDoc: Record<string, unknown> = {
      '@type': SWARM_CAT_SAMPLE_SPEC,
      kind: item.sample.kind,
      path: item.sample.path,
    };
    if (item.sample.encodingFormat) sampleDoc.encodingFormat = item.sample.encodingFormat;
    if (item.sample.contentSize != null) sampleDoc.contentSize = item.sample.contentSize;
    doc.sample = sampleDoc;
  }

  if (item.license) doc.license = item.license;
  if (item.tags && item.tags.length > 0) doc.tags = item.tags;
  if (item.version) doc.version = item.version;
  if (item.supersededBy) doc[SWARM_CAT_SUPERSEDED_BY] = item.supersededBy;
  doc.dateAdded = item.dateAdded;
  doc.dateModified = item.dateModified;

  return doc;
}

// Reverse the §7.4 co-typing: map a JSON-LD @type value back to its ContentSpec.type, or
// undefined when no content type matches. Uses the type-specific entries of CONTENT_TYPE_MAP
// (everything except swarm-cat:CatalogItem), so it never drifts from serializeItem().
export function contentTypeFromJsonLdType(atType: unknown): ContentType | undefined {
  const types = Array.isArray(atType) ? atType.map(String) : [String(atType)];
  for (const [contentType, mapped] of Object.entries(CONTENT_TYPE_MAP)) {
    if (mapped.some((t) => t !== SWARM_CAT_CATALOG_ITEM && types.includes(t))) {
      return contentType as ContentType;
    }
  }
  return undefined;
}

// Inline Mantaray fork metadata (§5.5, Appendix C.2) for an item's fork, as an advisory
// list-view cache. Built from the item.jsonld document so a lifecycle change patched straight
// into an existing document (no CatalogItem at hand) yields the same metadata as a full publish.
// All nine keys are always written, empty when the document has no value (Appendix C.2).
export function inlineMetadataFromItemDoc(doc: Record<string, unknown>): Record<string, string> {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const payment = (Array.isArray(doc.payment) ? doc.payment[0] : undefined) as
    | Record<string, unknown>
    | undefined;
  const tags = Array.isArray(doc.tags) ? doc.tags.map((t) => String(t).toLowerCase()) : [];
  return {
    [SWARM_CAT_INLINE_NAME]: str(doc.name),
    [SWARM_CAT_INLINE_CONTENT_TYPE]: contentTypeFromJsonLdType(doc['@type']) ?? '',
    [SWARM_CAT_INLINE_ENCODING_FORMAT]: str(doc.encodingFormat),
    [SWARM_CAT_INLINE_PRICE_MINOR]: str(payment?.amount),
    [SWARM_CAT_INLINE_PRICE_ASSET]: str(payment?.asset),
    [SWARM_CAT_INLINE_TAGS]: tags.join(','),
    [SWARM_CAT_INLINE_DATE_ADDED]: str(doc.dateAdded),
    [SWARM_CAT_INLINE_VERSION]: str(doc.version),
    [SWARM_CAT_INLINE_LIFECYCLE]: str(doc.lifecycle),
  };
}

// Inline fork metadata (§5.5) for a CatalogItem — the metadata of its serialized item.jsonld.
export function buildInlineMetadata(item: CatalogItem): Record<string, string> {
  return inlineMetadataFromItemDoc(serializeItem(item));
}

// Inline fork metadata (§5.5) as read back by a list view.
export interface InlineItemMetadata {
  name: string;
  contentType: ContentType;
  encodingFormat?: string;
  priceMinor?: string;
  priceAsset?: string;
  tags: string[];
  dateAdded?: string;
  version?: string;
  lifecycle: Lifecycle;
}

// Parse the §5.5 keys from a fork's metadata. Returns null when the metadata is missing or
// incomplete (no name, unknown content type or lifecycle), so the caller falls back to
// item.jsonld — which stays authoritative whenever the two disagree (§5.5).
export function parseInlineMetadata(
  metadata: Record<string, string> | null | undefined,
): InlineItemMetadata | null {
  if (!metadata) return null;
  const get = (key: string): string | undefined => {
    const v = metadata[key];
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  const name = get(SWARM_CAT_INLINE_NAME);
  const contentType = get(SWARM_CAT_INLINE_CONTENT_TYPE);
  const lifecycle = get(SWARM_CAT_INLINE_LIFECYCLE);
  if (
    !name ||
    !contentType ||
    !(contentType in CONTENT_TYPE_MAP) ||
    !lifecycle ||
    !(LIFECYCLE_VALUES as readonly string[]).includes(lifecycle)
  ) {
    return null;
  }
  const tags = get(SWARM_CAT_INLINE_TAGS);
  return {
    name,
    contentType: contentType as ContentType,
    encodingFormat: get(SWARM_CAT_INLINE_ENCODING_FORMAT),
    priceMinor: get(SWARM_CAT_INLINE_PRICE_MINOR),
    priceAsset: get(SWARM_CAT_INLINE_PRICE_ASSET),
    tags: tags ? tags.split(',') : [],
    dateAdded: get(SWARM_CAT_INLINE_DATE_ADDED),
    version: get(SWARM_CAT_INLINE_VERSION),
    lifecycle: lifecycle as Lifecycle,
  };
}

// Collection-level metadata for catalog.jsonld (§5.2). All fields optional; emitted
// only when set. Carries no agent-identity fields — agent attribution lives in the
// Agent Card (§3.4), not here.
export interface CatalogMeta {
  name?: string;
  description?: string;
  license?: string;
}

// Serialize the collection-level catalog.jsonld document (§5.2).
// `itemCount` is the catalog-wide total — the caller computes it from the final catalog
// Mantaray (count of /items/{itemId}/item.jsonld leaves), not from a partial staged set,
// so the count stays correct under copy-on-write publishes and removals.
// Carries no agent-identity fields — agent attribution lives in the Agent Card (§3.4).
export function serializeCatalog(
  itemCount: number,
  meta: CatalogMeta = {},
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    '@context': SWARM_CAT_CONTEXT,
    '@type': [SC_DATA_CATALOG, SWARM_CAT_CATALOG],
  };
  // Human-readable collection fields (schema.org names) — only when provided.
  if (meta.name) doc.name = meta.name;
  if (meta.description) doc.description = meta.description;
  if (meta.license) doc.license = meta.license;
  doc[SWARM_CAT_ITEM_COUNT] = itemCount;
  doc[SWARM_CAT_PROTOCOL_VERSION_PROP] = SWARM_CAT_PROTOCOL_VERSION;
  doc.dateModified = new Date().toISOString();
  return doc;
}
