# swarm-market-mcp

MCP (Model Context Protocol) server exposing Swarm Data Enriched AI marketplace operations to LLM agents.

This package lets an agent **publish a catalog of priced, ACT-protected AI data assets** to Swarm through a single MCP tool. It wraps the `@solarpunk/swarm-catalog` publisher SDK (`SwarmCatalogBuilder`) so any agent that mounts this server can build and push a catalog without re-implementing Mantaray, feed, or state-feed plumbing.

## Spec reference

`../../documents/swarm-ai-catalog-design-v1_2026-05-29-final-draft.md`

Read before changing the builder integration:

- Part 5 — Catalog Mantaray schema
- Part 6 — Data model (`CatalogItem`, `CatalogItemState`)
- Part 12 — Publisher flow (the 8-step publish sequence the tool drives)
- Appendix A — TypeScript reference types (the tool's item input mirrors `CatalogItem`)

## Tools

### `build_catalog`

Stages one or more `CatalogItem`s and publishes them as a Swarm catalog: uploads samples + `item.jsonld` + `catalog.jsonld`, builds/updates the catalog Mantaray (copy-on-write from the prior root), pushes the catalog feed, and initializes each item's per-item state feed.

It is a thin orchestration layer over `SwarmCatalogBuilder` from `@solarpunk/swarm-catalog`. Do not reimplement builder logic here — import and call it.

**Args** (`src/tools/build_catalog/models.ts`):

```typescript
export interface BuildCatalogArgs {
  // One or more items to stage. Each mirrors swarm-catalog's CatalogItem
  // (id MUST equal storage.reference; payment MUST be non-empty).
  items: BuildCatalogItem[];
  // Optional collection-level metadata for /catalog.jsonld (§5.2).
  catalogMeta?: { name?: string; description?: string; license?: string };
  // Override the upload postage batch; falls back to POSTAGE_BATCH_ID env.
  postageBatchId?: string;
}

export interface BuildCatalogItem {
  item: CatalogItem; // from @solarpunk/swarm-catalog
  // The ACT refs the caller captured when ACT-wrapping the content. Maps to
  // builder.seedActState(itemId, ...). Required for a new item (no state feed yet);
  // optional and ignored for an item that already has one — its current refs
  // (advanced by purchases) are carried forward, so re-publishing never revokes buyers.
  actSeed?: { actHistoryRef: string; granteeRef: string };
  // Optional sample bytes (base64 or utf-8) → builder.stageSampleData(itemId, ...).
  sampleData?: string;
}
```

**Return** (`getResponseWithStructuredContent`), the `publish()` result:

```typescript
{
  catalogRoot: string; // new Mantaray root reference
  feedUpdateTxId: string; // catalog feed update reference
  stateFeeds: Array<{ itemId: string; reference: string }>;
}
```

**Internal flow** (per item, then publish once):

1. Construct `SwarmCatalogBuilder({ bee, catalogFeedSigner, itemStateFeedSigner, postageBatchId })`.
2. For each item: `stageItem(item)` → `seedActState(item.id, actSeed)` (when given) → optional `stageSampleData` / top-level `setCatalogMeta`.
3. `await builder.publish()` and return its result as structured content.

**payTo resolution.** Before staging, each payment entry's `payTo` is resolved to the seller's
`RevenueSplitter` clone via `src/splitter.ts` (`resolvePayTo`), read from the factory's
`splitterOf` mapping. With `AGENT_PAYMENT_ADDRESS` and a factory (`SPLITTER_FACTORY_ADDRESS`, or
the one the marketplace service at `MARKETPLACE_SERVICE_URL` publishes) set, `payTo` may be
omitted and is filled in. Two **hard errors**, not warnings:

- the seller has no clone yet → run `register_agent` first. There is no address to publish;
  clone addresses are ordinary CREATE addresses and cannot be derived off-chain.
- a supplied `payTo` is not the seller's clone → publishing it would silently create an untaxed
  listing that earns the seller no Proof-of-Purchase, and the mistake would only surface much
  later at purchase time.

`build_catalog` never sends a transaction. Without the splitter configured, `payTo` must be
supplied explicitly (the pre-splitter behaviour).

### `set_item_lifecycle`

Changes the lifecycle of an item already in the catalog (spec §14.3). Args
(`src/tools/set_item_lifecycle/models.ts`): `itemId`, `lifecycle` (`active` | `deprecated` |
`retired`), optional `supersededBy` (replacement itemId), optional `postageBatchId`.

Flow: read the catalog and check that `itemId` (and `supersededBy`, if given) is in it → error
otherwise → `stageLifecycle(itemId, lifecycle, { supersededBy })` → `publish()`. The builder
rewrites `item.jsonld` (`lifecycle`, `dateModified`, `swarm-cat:supersededBy`; back to `active`
clears it), republishes the catalog, then pushes a state-feed update with the new lifecycle and
catalog root, carrying the current ACT refs forward. An item without a state feed is updated in
the catalog only (`stateFeeds: []`). Returns the `publish()` result plus `itemId`, `lifecycle`,
`supersededBy`, `message`.

### `delete_catalog_item` / `delete_catalog`

`delete_catalog_item` (args: `itemIds[]`, optional `postageBatchId`) removes the listed items and
republishes the catalog; `delete_catalog` (args: `confirm: true` — a safety latch — optional
`postageBatchId`) removes every item. Both drop every fork under `/items/{itemId}/` (`item.jsonld`
and samples) and return the `publish()` result plus `message` (`delete_catalog` also `removed`;
an already-empty catalog returns `{ owner, removed: 0 }` without writing). Both builder-backed
tools fail without writing anything if the catalog feed or a state feed cannot be read for any
reason other than "never published" (404).

### `register_agent`

Idempotent, convergent seller onboarding. Replaces the former `create_agent` and
`create_split_contract`. **Safe to call on every agent startup** — it converges on the correct
state rather than creating anything unconditionally, and costs only reads once the agent is
registered.

**Args** (`src/tools/register_agent/models.ts`): `name` and `description` are required; the rest
are `image`, `version`, `x402`, `capabilities`, `catalogFeedOwner`, `postageBatchId`, `seller`,
`refreshCard`, `fromBlock`, `dryRun`, `skipSplitter`, `agentWalletConsent` (see Agent wallet below).

**Return:** `{ feedOwner, signer, chain, dryRun, identity, splitter, link, agentWallet, warnings, message }`.

Three steps with deliberately different failure semantics, which is why each is reported
separately rather than collapsed into one success flag:

| step       | semantics                                                                     | statuses                                                                   |
| ---------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `identity` | **fatal** — without an agentId there is nothing to sell under                 | `existing` / `refreshed` / `repaired` / `minted` / `incomplete` / `failed` |
| `splitter` | reported; `unconfigured` is legitimate for identity-only deployments          | `existing` / `deployed` / `unconfigured` / `skipped` / `failed`            |
| `link`     | **never fatal** — a discovery index, and an unattributed agent can still sell | `linked` / `already-linked` / `repointed` / `skipped` / `failed`           |

With `dryRun: true` every write is suppressed and the statuses come back as `would-mint`,
`would-repair`, `would-refresh`, `would-deploy`, `would-link`. Reads still run, so a dry run
reports the _real_ current state — this is the intended way to exercise the decision path
without spending gas.

**Discovery is card-first, and that is load-bearing.** `findAgentsWithMetadata` defaults to
scanning the last `RECENT_BLOCK_COUNT` (550_000) blocks — about 13 days on Base Sepolia. A
convergent tool that mints whenever discovery comes up empty would therefore mint a duplicate NFT
for any agent older than that. So the primary lookup is the Agent Card feed itself, whose URL is
fully determined by `BEE_FEED_PK` (constant topic, owner derived from the key): no chain read, no
window. The event scan is only a fallback for the one case the card cannot answer — the repair
state below. Pass `fromBlock` to widen it.

**Verification, and why a missing back-reference means repair rather than reject.** Three checks:
`ownerOf(agentId)` equals the `PRIVATE_KEY` signer; the tokenURI resolves to a `/feeds/<owner>/`
URL owned by `BEE_FEED_PK`; and the card names the agentId in `registrations[]`. The first two
together _prove_ the agent is ours. Given them, a failing third check is not a spoof — it is our
own card, stale, which is exactly what a mint leaves behind when the post-mint card write fails.
Treating that as a rejection would mint a duplicate on the next call, so it is classified
`repairable` and the card is rewritten instead. An agent that matches the feed but is owned by
someone else is an **error, never a mint** — a second NFT for one feed is unrecoverable.

**Partial failure never loses the agentId.** Once the mint lands, no later step may return an
error response: a text-only error would discard the token id the caller just paid for. A failed
post-mint card write yields `identity.status: "incomplete"` with `agentId` populated and an
explanatory `warnings[]` entry; the next call repairs it.

**Onboarding fee.** When the marketplace's factory charges one (`onboardingFee` in its
`marketplace.config.json`), deploying the clone pays it from `PRIVATE_KEY`: `ensureSplitter` checks
the balance, approves exactly the fee if needed, then calls `createSplitter`, which pulls it to the
treasury. A new clone's address and terms are taken from the `SplitterCreated` event in the receipt,
never read back: right after the transaction a load-balanced RPC may not have the block yet, so
`splitterOf` would still say "none" and the seller's first `register_agent` would fail. For the
same reason it waits for the approval to show in `allowance` before `createSplitter`. The wallet must hold the fee token. `splitter.onboardingFee` reports what a deploy would
pay (`would-deploy`, also in `get_split_contract` while no clone exists) or what was paid
(`deployed`). An existing clone costs nothing; a short balance fails the splitter step with a
readable error.

**Agent wallet (step G, never fatal).** Proof-of-Purchase only counts a sale if the splitter's
seller is the agent's NFT owner or its ERC-8004 agent wallet (root `CLAUDE.md`, PoP rule 2). When
the seller (`seller` / `AGENT_PAYMENT_ADDRESS`) is not the `PRIVATE_KEY` owner, `register_agent`
registers it with `setAgentWallet` (`src/agent-wallet.ts`). The registry requires the **seller's own**
EIP-712 consent (`AgentWalletSet`, domain `ERC8004IdentityRegistry` v1, deadline ≤ 5 min), taken from
a pre-signed `agentWalletConsent` argument or signed with `AGENT_PAYMENT_PK`. With neither, the
result is `agentWallet.status: "needs-consent"` plus `consentRequest` (the typed data to sign) and a
warning; sign it with the seller wallet and call again within 5 minutes. Statuses: `not-needed`,
`already-set`, `set`, `would-set`, `needs-consent`, `skipped`, `failed`. The registry clears the
agent wallet when the NFT is transferred, so a re-run after a transfer sets it again.

**Discovery failure suppresses the mint.** "Found nothing" and "could not look" are distinguished.
A transient RPC or Swarm error returns an error rather than an NFT.

### `get_split_contract`

Reads the seller's clone from the factory's `splitterOf` mapping. Pure RPC — no signer, no gas.

**Args** (`src/tools/get_split_contract/models.ts`):

```typescript
export interface GetSplitContractArgs {
  seller?: string; // defaults to AGENT_PAYMENT_ADDRESS
}
```

**Return:** `{ splitter, seller, factory, deployed, treasury?, taxBps?, note? }`.

Returns `splitter: null` / `deployed: false` when the seller has no clone. It must never return a
speculative address: the clone address cannot be derived off-chain, and a `payTo` nobody can
collect from is worse than reporting nothing.

### `link_split_contract`

Binds an ERC-8004 agent to its `RevenueSplitter` clone by writing the clone address into the
Identity Registry under the `agent_splitter` metadata key (`AGENT_SPLITTER` in
`@solarpunk/erc8004-adapter`).

**Args** (`src/tools/link_split_contract/models.ts`):

```typescript
export interface LinkSplitContractArgs {
  agentId: string; // ERC-8004 NFT token id; the PRIVATE_KEY signer must own it
  splitter?: string; // defaults to the clone resolved for the seller
  seller?: string; // defaults to AGENT_PAYMENT_ADDRESS
}
```

**Return:** `{ agentId, splitter, seller?, factory?, txHash, metadataKey, alreadyLinked, note? }`.

**Why the registry and not the clone.** `SplitterFactory.createSplitter` is permissionless, so an
`agentId` passed to the factory would be an unauthenticated claim anyone could make about anyone —
the registry already gates `setMetadata` on NFT ownership. And clone terms are frozen at
`initialize` while agent NFT ownership can transfer, so a binding baked into the clone would decay
into a lie with no way to correct it. **Do not add `agentId` to the splitter contracts.**

Normal onboarding does not need this tool — `register_agent` establishes the link as part of
registration. It exists for what registration cannot cover: re-pointing an existing agent at a
different clone, e.g. after the agent NFT transfers to a new owner.

Ownership is checked with `getOwner` before sending, so a non-owner gets a readable error instead
of a bare revert. Idempotent: an agent already pointing at this splitter returns
`alreadyLinked: true` with no transaction.

Because `MetadataSet` indexes the metadata key, this write is what makes the reverse direction
(splitter → agent) a single log query for indexers and `marketplace-ui`. Consumers must still
verify — see `packages/marketplace-ui/CLAUDE.md` § Agent identity.

### `get_agent`

Resolves an ERC-8004 agent id to its on-chain Agent Card (read-only — RPC + Swarm fetch, no signer). Optionally enumerates the agent's catalog.

**Args** (`src/tools/get_agent/models.ts`):

```typescript
export interface GetAgentArgs {
  agentId: string; // ERC-8004 NFT token id
  includeCatalog?: boolean; // also resolve the "swarm-ai-catalog" feed and list items
}
```

**Flow:** `identity.getAgentURI(agentId)` → `downloadAgentCard(uri)`. When `includeCatalog` is true, reads the catalog feed owner from the Agent Card's `"swarm-ai-catalog"` service `endpoint`, resolves the catalog feed → Mantaray root, and enumerates `/items/{itemId}/item.jsonld` leaves (mirrors the §13.2 reader list flow using `@solarpunk/swarm-catalog` primitives).

**Return:** `{ agentId, agentURI, agentCard, catalog? }` where `catalog` is `{ owner, name?, description?, license?, items[] }`, or `null` (with `catalogNote`) if the card has no catalog service, or `{ owner, items: [], error }` if the feed is unreadable. `registrations[].agentId` (bigint) is stringified in the response.

### `find_agents_by_metadata`

Finds agents by an ERC-8004 metadata value (read-only `MetadataSet` event scan, no signer). Args
(`src/tools/find_agents_by_metadata/models.ts`): `catalogFeedOwner` (semantic mode: scans
`swarm_agent_id` for that owner, case-insensitive) **or** raw `metadataKey` + optional
`metadataValue`; optional `fromBlock` (default: a recent window). Returns
`{ metadataKey, agents: [{ agentId, agentURI, owner, metadataValue }], unresolved? }` —
`unresolved` lists matches whose owner could not be read, so "no match" and "unreadable" differ.

### `purchase_catalog_item`

Buys an ACT-protected item from the seller's x402 server (buyer side, `BUYER_WALLET_PK`). Args:
`itemId`, optional `x402Endpoint` (else `X402_ENDPOINT`), optional `granteePublicKey` (default:
this Bee node's ACT publisher key). Flow: GET the 402 challenge → sign the EIP-712
`PurchaseIntent` and the ERC-3009 `TransferWithAuthorization` (shared nonce + window) → settle
with `X-Payment`. Records the purchase with the signed intent in the buyer store (see Buyer review
tools). Returns `{ itemId, granteePublicKey, txHash, actHistoryRef, grantorPublicKey, message,
data?, recordedForReview, warning? }` — `data` is a fulfillment payload some servers attach,
passed through verbatim.

## Buyer review tools

Spec: repo-root `CLAUDE.md` § "Review tools spec" (read it before changing these). All four run
**locally with `BUYER_WALLET_PK`** — the key that paid is the only key that can review, and the
marketplace never hosts these tools (it would hold reviewers' keys). Marketplace terms (registries,
factory, score scale, limits) come from `GET /v1/reviews/config` on `MARKETPLACE_SERVICE_URL`;
nothing marketplace-specific is hardcoded.

Layout: each tool's logic is in `src/tools/<tool>/run.ts` with injected dependencies (tested in
`test/`); `index.ts` only wires real Bee/RPC/marketplace clients. Review logic itself (review file,
feed writing, `verifyPoP`, `verifyReview`, `findAnchoredPurchase`, envelope signing) lives in
`@solarpunk/erc8004-adapter` — call it, don't reimplement it. Shared plumbing: `src/reviews.ts`.
Errors are returned as `"<code>: <message>"` (codes from the spec, e.g. `pop_invalid`,
`already_reviewed`, `envelope_quota_exceeded`, `batch_unavailable`, `insufficient_gas`).

| Tool                    | Does                                                                                                                            | Notes                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_purchases`        | Local purchases + review state (`unreviewedOnly`)                                                                               | Finds the `txHash` to review                                                                                                                                            |
| `submit_review`         | PoP pre-flight → chain check (no live review) → build review (salt) → envelopes (or `postageBatchId`) → upload → `giveFeedback` | Resumable: after upload, `review_state = uploaded`; a re-run with the same review anchors without re-uploading. Waits up to `MAX_BATCH_WAIT_MS` for a new seller batch. |
| `revoke_review`         | `revokeFeedback` by `txHash` or `agentId` + `feedbackIndex`                                                                     | Frees the purchase for a replacement review. Another wallet's entry → `not_review_owner`                                                                                |
| `get_seller_reputation` | Indexer answer, or (no indexer / `verify`) census + per-review `verifyReview` + `verifyPoP` from chain                          | Read-only, no wallet needed. Reviews before `fromBlock` are counted, not verified (`unscanned`).                                                                        |

**`submit_review` envelopes.** Requests carry at most `maxChunksPerRequest` addresses each (each
signed separately, same purchase; envelopes merged). `batch_unavailable` is retried after
`retryAfter`, at least `MIN_BATCH_RETRY_MS` (1 s) apart, within `MAX_BATCH_WAIT_MS` per call.
Service `ApiError` codes pass through as-is; an unknown refusal becomes `envelope_denied`.

**`get_seller_reputation` `sample`** never changes the score. Without an indexer the score is
computed here, so every live review in the scan is checked and `sample` only trims `reviews`. With
an indexer (`verify`), the sampled reviews are checked plus those reviewers' earlier reviews, since
rule 4 (earliest valid review from the payer wins) depends on them. Rule 4 spans the seller's
agents: a review whose purchase an earlier review of a sibling agent (shared splitter) already
claims is `purchase_already_reviewed` (`purchaseClaim` → adapter `findAnchoredPurchase` without
`agentId`).

**Purchase store (`src/buyer-store.ts`).** `purchase_catalog_item` records every settled purchase
with the **signed `PurchaseIntent`** in SQLite (`BUYER_DB_PATH`). The intent exists only at purchase
time and is mandatory review evidence, so an unrecorded purchase can never be reviewed. A failed
store write does not fail the purchase (the buyer already paid) but is reported
(`recordedForReview: false` + `warning`). `review_state` is a resume hint — the chain is
authoritative (`submit_review` always re-checks with `findAnchoredPurchase`).

**`get_seller_reputation` details.** The census (`getClients` + `readAllFeedback` at
`checkpoint.block`) runs on `ARCHIVE_RPC_URL` when set (`readChain().archive`), else `RPC_URL`.
After it, a paged scan from `checkpoint.block + 1` to the head reports
`verification.newerEvents` / `upToDate`: newer events mean the indexer is behind, not an omission,
so they never flip `censusComplete`. An id the IdentityRegistry doesn't know (`ownerOf` reverts)
→ `agent_not_found`. **Marketplace service unreachable** (`marketplace_missing` /
`marketplace_unavailable`) → chain-only terms (`chainOnlyTerms` / `chainOnlyPoPConfig` in
`src/reviews.ts`): registries + chain id from the `ERC8004_CHAIN` adapter defaults, factory from
`SPLITTER_FACTORY_ADDRESS`, accepted splitter terms = the genuine clone's own creation terms (the
service accepts every clone's terms anyway), accepted token = the one the signed intent names, no
value floor, ERC-8004 default 0–100 scale. The result is `source: "chain"` with these weaker checks
listed in `limitations`. No factory configured, or the indexer failed and the chain path failed
too → `indexer_unavailable`.

## Caller responsibilities (NOT done by this tool)

Two §12.2 steps are the caller's, exactly as in `swarm-catalog`:

1. **Upload the priced content to Swarm first** (ACT-protected), then pass its reference as both `item.id` and `item.storage.reference`.
2. **ACT-wrap the content** (e.g. via `swarm-mcp`'s `upload_data` with `act: true`, optionally combined with `create_grantees` / `patch_grantees`), capture the initial `actHistoryRef` + `granteeRef`, and pass them in `actSeed`.

The tool fails if a new item (no state feed yet) is missing its `actSeed` (the builder enforces this). Items that already have a state feed need none.

## Load-bearing invariants (do not violate)

- **All priced content is ACT-protected** — no per-item flag.
- **`item.id` MUST equal `item.storage.reference`** (64-char hex content reference).
- **Two separate feed signers**: catalog feed signer (cold, `BEE_FEED_PK`) ≠ per-item state feed signer (hot, `ITEM_STATE_FEED_PK`). The builder throws at construction if they match.
- **Catalog feed payload is a bare 64-char hex root** — not JSON. The builder handles this; do not wrap it.
- **ACT history reference lives in `CatalogItemState`** (written to the state feed), never in `item.jsonld`.

## Environment variables

| Variable                   | Purpose                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `BEE_API_URL`              | Bee node endpoint, default `http://localhost:1633`                                            |
| `BEE_FEED_PK`              | Catalog feed signer private key (cold key)                                                    |
| `ITEM_STATE_FEED_PK`       | Per-item state feed signer private key (hot key) — MUST differ from `BEE_FEED_PK`             |
| `POSTAGE_BATCH_ID`         | Postage stamp batch ID for uploads                                                            |
| `RPC_URL`                  | EVM RPC endpoint for every chain tool (default `https://sepolia.base.org`)                    |
| `ERC8004_CHAIN`            | Chain key for the ERC-8004 client (default `base-sepolia`)                                    |
| `SPLITTER_FACTORY_ADDRESS` | `SplitterFactory` for the seller's clone; blank = the one `MARKETPLACE_SERVICE_URL` publishes |
| `AGENT_PAYMENT_ADDRESS`    | Seller whose clone becomes `payment[].payTo` in `build_catalog`                               |
| `AGENT_PAYMENT_PK`         | Key of `AGENT_PAYMENT_ADDRESS`; signs the agent-wallet consent in `register_agent`            |
| `PRIVATE_KEY`              | Signs `register_agent` and `link_split_contract`; must own the agent NFT                      |
| `BUYER_WALLET_PK`          | Buyer: signs purchases, review feeds, `giveFeedback` / `revokeFeedback` (needs gas)           |
| `PAYMENT_RPC_URL`          | Reads the payment token's EIP-712 domain at purchase time                                     |
| `X402_ENDPOINT`            | Fallback x402 base URL for `purchase_catalog_item`                                            |
| `BUYER_DB_PATH`            | Buyer purchase + review store, default `./data/buyer.db`                                      |
| `MARKETPLACE_SERVICE_URL`  | Marketplace backend: review config, envelopes, reputation indexer, factory address            |
| `ARCHIVE_RPC_URL`          | Archive node for PoP's past-state reads and the census; falls back to `RPC_URL`               |
| `LOG_RANGE_MAX`            | `eth_getLogs` page size (provider block-range cap), default 200                               |

## Package skeleton (match `swarm-mcp`)

Mirror swarm-mcp's layout so an agent familiar with one server understands this one:

```
src/
  index.ts            — #!/usr/bin/env node entrypoint: new SwarmMarketMCPServer()
                        + StdioServerTransport, then server.connect(transport)
  mcp-service.ts      — SwarmMarketMCPServer class wrapping McpServer; constructs the
                        Bee client, declares capabilities, and dispatches CallToolRequest
                        via a switch on request.params.name
  config.ts           — default-exported config object reading every env variable in
                        the table above (bee, chain, payment, splitter, review groups)
  constants.ts        — package constants / defaults
  reviews.ts          — review-tool plumbing: marketplace client, terms, chain wiring
  buyer-store.ts      — buyer purchase + review store (SQLite)
  splitter.ts, agent-identity.ts, agent-wallet.ts — seller onboarding helpers
  schemas/
    index.ts          — barrel re-exporting tool schemas
    tools.ts          — exported tools array (JSON-Schema; see dual-schema note below)
    zod-schemas.ts    — Zod schemas for runtime arg parsing
  tools/
    build_catalog/
      index.ts        — buildCatalog(args, bee) tool fn
      models.ts       — BuildCatalogArgs / BuildCatalogItem types
    set_item_lifecycle/
      index.ts        — setItemLifecycle(args, bee) tool fn
      models.ts       — SetItemLifecycleArgs
    …                 — one directory per tool (index.ts + models.ts)
    submit_review/    — review tools also have run.ts: the logic with injected
      run.ts            dependencies (tested in test/); index.ts only wires clients
  utils/
    index.ts          — getResponseWithStructuredContent, getToolErrorResponse, ToolResponse
```

`build_catalog` is a plain **sync tool** — it does not need swarm-mcp's `tasks/`
(Experimental Tasks API) or `prompts/`. Omit them unless a long-running variant is needed.

## Dual schema per tool (important)

Each tool is described **twice**, exactly as in swarm-mcp — keep both in sync:

1. **JSON-Schema** entry in the exported tools array in `src/schemas/tools.ts`
   (`name`, `title`, `description`, `inputSchema`, `outputSchema`,
   `execution: { taskSupport: "forbidden" }`). This is what the server advertises to
   MCP clients in `ListTools`.
2. **Zod schema** in `src/schemas/zod-schemas.ts` — used inside the `CallTool` handler to
   `parse()` and validate incoming args before calling the tool fn.

## Implementation conventions

- One tool per directory: `src/tools/build_catalog/{index.ts,models.ts}`.
- Tool fn signature: `buildCatalog(args: BuildCatalogArgs, bee: Bee): Promise<ToolResponse>`.
- Dispatch in the `CallToolRequest` switch in `src/mcp-service.ts`:
  `zodSchema.parse(args)` → call `buildCatalog(...)`.
- Success → `getResponseWithStructuredContent(...)`; failures → `getToolErrorResponse(...)`.
  Let builder validation errors surface as readable messages.

## Dependencies

```json
{
  "@solarpunk/swarm-catalog": "workspace:*",
  "@ethersphere/bee-js": "12.0.0",
  "@modelcontextprotocol/sdk": "*"
}
```

Import all catalog types (`CatalogItem`, `CatalogItemState`, `SwarmCatalogBuilder`, etc.) from `@solarpunk/swarm-catalog`. Do not redefine them here.
