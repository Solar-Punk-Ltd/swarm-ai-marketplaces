# swarm-catalog

Publisher SDK for the Swarm AI Data Exchange catalog protocol. Implemented and tested; the consumers (`x402-swarm-server`, `swarm-market-mcp`, `catalogue-feed-browser`) import its types and helpers.

## Spec reference

`../../documents/swarm-ai-catalog-design-v1_2026-05-29-final-draft.md`

Read before implementing:

- Appendix A — TypeScript reference types (implement these exactly, field names are normative)
- Part 4 — Feed management (catalog feed + per-item state feeds)
- Part 5 — Catalog Mantaray schema (directory layout, inline fork metadata)
- Part 6 — Data model (SwarmStorage, PaymentRequirements, CatalogItem, CatalogItemState, ActGrantResult)
- Part 7 — JSON-LD serialization rules
- Part 12 — Publisher flow (the 8-step publish sequence)

## Source layout

```
src/
  types.ts        — all types from Appendix A
  feeds.ts        — feed topic derivation, feed read/write helpers
  paths.ts        — catalog Mantaray path schema (no leading slash), shared with readers
  jsonld.ts       — serialize CatalogItem → item.jsonld, collection → catalog.jsonld; §5.5 inline fork metadata build/parse
  builder.ts      — SwarmCatalogBuilder
  state.ts        — CatalogItemState read/write helpers
  index.ts        — barrel export
```

## types.ts

Implement all types from Appendix A verbatim:

- `SwarmStorage`
- `PaymentRequirements`
- `ContentSpec` — discriminated union: `ImageContent | VideoContent | AudioContent | TextContent | DocumentContent | DatasetContent | BytesContent`
- `SampleSpec`
- `CatalogItem` — publisher input type; `license` is optional (`license?: string`)
- `CroissantRecordSet`, `CroissantField`
- `CatalogItemState` — wire type, primary purpose is tracking ACT state (actHistoryRef + granteeRef)
- `ActGrantResult` — wire type
- `ApiError` — wire type
- `Eip712Domain`, `PurchaseIntentMessage`, `PURCHASE_INTENT_TYPES`, `PurchasePayload`

## feeds.ts

Two feed topics:

```typescript
// Fixed protocol constant — no chain or agent identity encoded
export const CATALOG_FEED_TOPIC = keccak256(toUtf8Bytes('swarm-ai-catalog.v1'));

// Per-item — binds state feed to its catalog
// Returns 0x-prefixed hex string (ethers keccak256 return type)
export function stateFeedTopic(catalogFeedOwner: string, itemId: string): string {
  return keccak256(
    concat([
      toUtf8Bytes('swarm-ai-catalog-state.v1'),
      getBytes(catalogFeedOwner), // 20-byte EOA address
      toUtf8Bytes(itemId), // 64-char hex itemId
    ]),
  );
}
// bee-js 12.x makeFeedWriter accepts string topics directly — no getBytes conversion needed
```

Catalog feed payload is a **bare 64-char hex string** — not JSON, not an envelope. `readCatalogFeedRoot` throws a plain (non-404) error on any other payload, so `isFeedNotFound()` never mistakes a malformed feed for an unpublished one.

## Inline fork metadata (§5.5)

The `items/{itemId}/item.jsonld` fork carries `Content-Type` / `Filename` plus the nine `swarm-cat:` list-view keys (`buildInlineMetadata` / `inlineMetadataFromItemDoc` in `jsonld.ts`). bee-js keeps metadata only on leaf forks, so it sits on the `item.jsonld` leaf rather than a `/items/{itemId}/` directory fork. It is rebuilt from the document whenever `item.jsonld` is rewritten (publish, lifecycle change) and removed with it. Readers use `parseInlineMetadata` (null when missing/incomplete → fetch `item.jsonld`, which is authoritative).

## jsonld.ts

Serialize `CatalogItem` to `item.jsonld`. Co-type correctly per §7.4:

| `ContentSpec.type` | `@type` array                                           |
| ------------------ | ------------------------------------------------------- |
| `image`            | `["swarm-cat:CatalogItem", "sc:ImageObject"]`           |
| `video`            | `["swarm-cat:CatalogItem", "sc:VideoObject"]`           |
| `audio`            | `["swarm-cat:CatalogItem", "sc:AudioObject"]`           |
| `text`             | `["swarm-cat:CatalogItem", "sc:TextDigitalDocument"]`   |
| `document`         | `["swarm-cat:CatalogItem", "sc:CreativeWork"]`          |
| `dataset`          | `["swarm-cat:CatalogItem", "cr:Dataset", "sc:Dataset"]` |
| `bytes`            | `["swarm-cat:CatalogItem", "sc:MediaObject"]`           |

Use schema.org property names where schema.org has them (`encodingFormat`, `width`, `height`, `duration`, `contentSize`, `inLanguage`, `wordCount`, `bitrate`). Use `swarm-cat:` prefix only for extensions the spec defines (`colorSpace`, `fps`, `codec`, `hasAudio`, `channels`, `sampleRate`, `modelArchitecture`, `parameters`, `isMultiFile`).

`@context` is `"https://swarm-ai-catalog.eth/v1"`.

## builder.ts — SwarmCatalogBuilder

Constructor (matches Appendix A.4 exactly — keep these names and types):

```typescript
new SwarmCatalogBuilder({
  bee: Bee,
  catalogFeedSigner: FeedSigner, // cold key — signs catalog feed updates
  itemStateFeedSigner: FeedSigner, // hot key — signs per-item state feed updates
  postageBatchId: string,
});
```

`FeedSigner` is bee-js's signing primitive. The builder constructs `FeedWriter` instances internally. Confirmed bee-js 12.0.0 signature (no feed-type string argument):

```typescript
bee.makeFeedWriter(topic: Topic | Uint8Array | string, signer?: PrivateKey | Uint8Array | string): FeedWriter
```

`topic` accepts a `string` directly — the 0x-prefixed hex from `keccak256(...)` can be passed as-is without `getBytes` conversion. `signer` is optional if provided in the `Bee` constructor but SHOULD be passed explicitly here. One `FeedWriter` is created per feed: one for the catalog feed topic, one per item's state feed topic.

Public API (signatures from Appendix A.4 are normative — keep them exact):

- `stageItem(input: CatalogItem): void` — queue an item for the next publish (matches Appendix A)
- `stageRemove(itemId: string): void` — queue a removal; `publish()` drops every fork under `/items/{itemId}/` (`item.jsonld` and samples)
- `stageLifecycle(itemId: string, lifecycle: 'active' | 'deprecated' | 'retired', opts?: { supersededBy?: string }): void` — queue a lifecycle change (§14.3). `opts` is a prototype extension (Appendix A has two arguments). `publish()` rewrites the item's `item.jsonld` (`lifecycle`, `dateModified`, `swarm-cat:supersededBy`; back to `active` clears it) and pushes a state-feed update with the current ACT refs carried forward
- `dryRun(): Promise<{ root: string, manifest: any }>` — compute the new Mantaray locally without uploading
- `publish(): Promise<{ catalogRoot: string, feedUpdateTxId: string, stateFeeds: Array<{itemId, reference}> }>`

**Prototype-only extension** (not in Appendix A):

- `seedActState(itemId: string, state: { actHistoryRef: string, granteeRef: string }): void` — provide the initial ACT history and grantee refs for a staged item, so `publish()` can write the initial state feed at step 8. Required only for an item with no state feed yet. For an item that already has one, `publish()` reads it and carries `actHistoryRef` / `granteeRef` forward (they advance with every purchase; re-seeding them would revoke buyers); a seed given for such an item is ignored with a warning.
- `setCatalogMeta(meta: { name?: string; description?: string; license?: string }): void` — set collection-level metadata for `/catalog.jsonld` (§5.2). Merges across calls; only provided keys are written, and each field is emitted only when non-empty. A URL-shaped `license` that is not a valid IRI is rejected (same rule as item-level `license`). `serializeCatalog(items, meta)` performs the emission; the `CatalogMeta` type is exported from the package barrel for reader-side parsing. This is a prototype convenience: the spec's §5.2 lists `name`/`description`/`license` as a "suggested shape", so they are optional and carry no agent-identity (agent attribution stays in the Agent Card, §3.4).

This extra method exists because the spec's §12.2 step 2 (ACT wrapping) is the caller's responsibility in this prototype, not the builder's. The caller wraps the content with ACT, captures the initial `actHistoryRef` and `granteeRef`, and passes them in via `seedActState` before calling `publish()`. In a production implementation aligned with the full spec, the builder would handle ACT wrapping itself and `seedActState` would not exist.

The `publish()` method maps to spec §12.2's 8 steps. Spec steps 1 and 2 are delegated to the caller in this prototype, so `publish()` itself performs 6 numbered actions (3–8 below). The full mapping:

| Spec step                                                         | Where it happens in the prototype                                                                                                                                                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Upload priced content                                          | **Delegated to caller** before `stageItem()`. Reference is passed in as `item.storage.reference` and `item.id`.                                                                                                    |
| 2. Wrap with ACT (capture initial `actHistoryRef` + `granteeRef`) | **Delegated to caller** before `seedActState()`. The two refs are passed in via `seedActState(itemId, { actHistoryRef, granteeRef })`.                                                                             |
| 3. Upload samples                                                 | Inside `publish()`                                                                                                                                                                                                 |
| 4. Build and upload `item.jsonld` (+ `catalog.jsonld`)            | Inside `publish()` — capture all references before touching the Mantaray                                                                                                                                           |
| 5. Build/update the catalog Mantaray                              | Inside `publish()` — incorporate `/catalog.jsonld` + all `/items/{itemId}/item.jsonld` + sample nodes; copy-on-write from the last catalog root if the feed has one, otherwise build from scratch                  |
| 6. Upload the new Mantaray                                        | Inside `publish()` — capture root reference                                                                                                                                                                        |
| 7. Push catalog feed update with the new root                     | Inside `publish()` — bare 64-char hex payload, no envelope                                                                                                                                                         |
| 8. Initialize/update per-item state feeds                         | Inside `publish()` — re-reads each state feed; an existing state keeps its ACT refs (only `lifecycle` / `version` / `catalogRootAtUpdate` / `dateModified` change), a new item uses the refs from `seedActState()` |

Feed-read errors: only "never published" (bee-js `BeeResponseError` with status 404, see `isFeedNotFound()` in `feeds.ts`) means "start a fresh catalog" or "no state feed". Any other error reading the catalog feed, loading the previous Mantaray or reading a state feed fails `publish()` before anything is uploaded. Never fall back to an empty catalog or to the ACT seed on a transient error.

**Note:** For the prototype, the builder receives pre-uploaded, ACT-protected content references. ACT encryption (wrapping content with `bee.createActSession` / initial grantees) is the caller's responsibility before calling `stageItem`.

## Validation rules (§12.3)

The builder MUST reject inputs that violate any of these rules (throw on `stageItem`):

- `id` does not equal `storage.reference`
- `payment` array is empty
- `lifecycle` is not one of `"active" | "deprecated" | "retired"`
- Required fields per content type are missing:
  - `image` / `video`: `width`, `height`
  - `video` / `audio`: `duration`
  - all types: `encodingFormat`
- Any URL field is not a valid IRI (`license` URL, `payment[].facilitator`)
- Duplicate `tags` (§6.3 MUST be unique; compared after lowercasing)

The builder SHOULD warn (log, do not throw) on:

- `license` missing or empty (recommended for non-trivial value assets per spec §6.3)
- `tags` exceeding 20 entries (soft cap)
- `tags` with uppercase letters (lowercased before staging, §6.3) or containing a comma (the §5.5 inline tag list is comma-separated)
- `sample` missing on items where `payment[0].amount` indicates a non-trivial price (suggested threshold: ≥ 1 USDC equivalent)

## state.ts

Helpers used by both the builder and `x402-swarm-server`:

```typescript
// Read current state from per-item state feed. Throws NoStateFeedError only on a 404 (never
// written); other errors are rethrown unchanged.
// `catalogFeedOwner` computes the topic; `stateFeedOwner` (the hot state-feed signer's EOA)
// owns the feed and is what the reader actually addresses.
readItemState(bee: Bee, catalogFeedOwner: string, itemId: string, stateFeedOwner: string): Promise<CatalogItemState>

// Write updated state after a grant
// `signer` is a bee-js FeedSigner; the helper constructs the FeedWriter internally using stateFeedTopic(catalogFeedOwner, state.itemId)
// Returns the Swarm reference of the newly-uploaded state JSON (the same value the feed update now points at)
writeItemState(bee: Bee, signer: FeedSigner, catalogFeedOwner: string, state: CatalogItemState, postageBatchId: string): Promise<string>
```

## Prototype exclusions

Do NOT implement:

- Crash recovery / intent persistence (§12.5)
- Croissant 1.1 field validation

## Dependencies

```json
{
  "@ethersphere/bee-js": "12.0.0",
  "ethers": "^6.13.0"
}
```
