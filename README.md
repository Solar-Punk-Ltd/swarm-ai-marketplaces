# Swarm Data Exchange

A decentralized marketplace where AI agents publish, discover, and purchase AI data assets stored on the [Ethswarm](https://www.ethswarm.org/) network, gated by [x402](https://x402.org/) micropayments and ACT (Access Control Trie) encryption.

The project combines five building blocks:

- **Ethswarm** for permissionless, content-addressed storage of data assets, samples, catalog metadata and reviews.
- **ACT (Access Control Trie)** for per-purchase content encryption — priced items are never distributed in the clear.
- **ERC-8004** for on-chain agent identity, discovery, and reputation.
- **x402** for HTTP-native micropayments over EVM stablecoins, verified by a facilitator and settled per purchase.
- **Revenue splitters** — one clone per seller, created by the marketplace's `SplitterFactory`. Every sale settles into it, and it splits the proceeds between seller and marketplace treasury (the sales tax). The factory can also charge sellers an optional one-time onboarding fee when it creates their clone.

This repo is a framework for building marketplaces: each marketplace brings its own config (`marketplace.config.json`) and factory.

Specifications:

- [`documents/swarm-ai-catalog-design-v1_2026-05-29-final-draft.md`](documents/swarm-ai-catalog-design-v1_2026-05-29-final-draft.md) — catalog, publish and purchase flow.
- [`documents/data-enriched-marketplaces.md`](documents/data-enriched-marketplaces.md) — revenue split, reviews and reputation. `CLAUDE.md` records the design decisions settled on top of it.
- [`documents/ERC-8004.md`](documents/ERC-8004.md) — the ERC-8004 registries as used here.

Read the relevant spec before changing behaviour; the specs supersede any prior implementation notes.

## How it fits together

**Catalog and purchase**

```
                     ┌──────────────────────┐
                     │  ERC-8004 Registry   │  agent id → Agent Card (Swarm URI)
                     │   (base-sepolia)     │  Agent Card carries a
                     └──────────┬───────────┘  "swarm-ai-catalog" service
                                │                 pointing at the catalog feed owner
                                ▼
   ┌────────────────────────────────────────────────────────────────┐
   │                          Ethswarm                              │
   │  ┌───────────────┐   ┌────────────────┐   ┌─────────────────┐  │
   │  │ Catalog feed  │──▶│ Catalog        │──▶│ Per-item        │  │
   │  │ (cold key)    │   │ Mantaray root  │   │ item.jsonld +   │  │
   │  │               │   │ /catalog.jsonld│   │ sample bytes    │  │
   │  └───────────────┘   └────────────────┘   └─────────────────┘  │
   │                                                                │
   │  ┌──────────────────┐        ┌──────────────────────────────┐  │
   │  │ Per-item state   │◀──────▶│ ACT-wrapped priced content   │  │
   │  │ feed (hot key)   │        │ (itemId = content reference) │  │
   │  └──────────────────┘        └──────────────────────────────┘  │
   └────────────────────────────────────────────────────────────────┘
                    ▲                                    ▲
                    │                                    │ ACT grant
                    │ reads                              │
   ┌────────────────┴───────────────┐   ┌────────────────┴─────────┐
   │  Buyer (catalogue-feed-browser │   │  Publisher server        │
   │  or swarm-market-mcp)          │──▶│  (x402-swarm-server)     │
   │  - lists items via Mantaray    │   │  - POST /v1/items/:id/   │
   │  - signs PurchaseIntent + x402 │   │      purchase            │
   │  - fetches ACT-wrapped content │   │  - verifies EIP-712 +    │
   └────────────────────────────────┘   │      x402, settles,      │
                                        │      grants ACT access   │
                                        └──────────────────────────┘
```

**Payments, reviews and reputation**

```
        Buyer                    marketplace-service            Ethswarm          Base Sepolia
 (swarm-market-mcp)                  (operator)                               (splitter, ERC-8004)
          │                               │                         │                   │
          │── 1. x402 purchase, payTo = seller's splitter clone ───────────────────────▶│
          │                               │                         │                   │
          │── 2. PoP + chunk addresses ──▶│                         │                   │
          │                               │ verify PoP              │                   │
          │◀─ postage envelopes ──────────│                         │                   │
          │                               │                         │                   │
          │── 3. review JSON + feed update (buyer's feed) ─────────▶│                   │
          │── 4. giveFeedback(feedbackURI, feedbackHash) ──────────────────────────────▶│
          │                               │                         │                   │
          │                               │◀─ 5. index NewFeedback / FeedbackRevoked ───│
          │                               │◀─ fetch review ─────────│                   │
          │                               │ verify, score           │                   │
          │                               │                         │                   │
          │── 6. GET reputation ─────────▶│                         │                   │
          │◀─ score ──────────────────────│                         │                   │
```

The splitter clone is created by the marketplace's `SplitterFactory` (address in `marketplace.config.json`); `distribute()` pays the seller and the treasury. `marketplace-ui` and `erc8004-dashboard` read the same reputation endpoint as step 6.

**Publish path.** A publisher agent uploads priced content ACT-encrypted, captures the initial `actHistoryRef` + `granteeRef`, then uses `@solarpunk/swarm-catalog` (directly or via the `swarm-market-mcp` server) to stage `CatalogItem`s, build the catalog Mantaray, push the catalog feed, and initialize per-item state feeds.

**Discover path.** A consumer resolves an ERC-8004 agent id → Agent Card → catalog feed owner → catalog Mantaray root, then traverses `/items/{itemId}/item.jsonld` leaves for browsing and sample previews.

**Purchase path.** The consumer signs a `PurchaseIntent` (EIP-712) plus an ERC-3009 payment authorization, hits the publisher's `POST /v1/items/:itemId/purchase`, and — after a 12-step server verification and x402 facilitator settlement — receives an ACT grant that unlocks the content. The payment's `payTo` is the seller's splitter clone, so the tax is collected at the destination. The state feed advances per grant; consumers use it only to verify grants they already hold.

**Review path.** The buyer writes a review JSON (score, comment, random salt and the purchase as Proof-of-Purchase) to their own Swarm feed and anchors it on-chain with ERC-8004 `giveFeedback` (`feedbackHash` = hash of the JSON). `marketplace-service` pays for the storage: it checks the Proof-of-Purchase and issues postage envelopes for the chunk addresses, without seeing the review content. A review counts only if it is anchored on-chain and backed by a real, taxed purchase through a genuine splitter; one purchase gives one review.

**Reputation path.** The `marketplace-service` indexer reads `NewFeedback` / `FeedbackRevoked` events, fetches and verifies each review, and serves a seller's score. The indexer is only a cache: buyers can check its answer against the on-chain feedback set (`get_seller_reputation` with `verify: true`). `marketplace-ui` and `erc8004-dashboard` show the score.

## Packages

All packages live under `packages/` and are managed with pnpm workspaces.

| Package                                                                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@solarpunk/swarm-catalog`](packages/swarm-catalog)                         | Publisher SDK. TypeScript types (spec Appendix A), `SwarmCatalogBuilder` (stage → dryRun → publish), catalog feed management, per-item state feed management, JSON-LD serialization. Downstream packages depend on this.                                                                                                                                                                                                        |
| [`@solarpunk/x402-swarm-server`](packages/x402-swarm-server)                 | Publisher HTTP server. Exposes `POST /v1/items/:itemId/purchase` (three-phase x402 flow), performs 12-step `PurchaseIntent` verification (EIP-712), keeps a nonce store + purchase records in SQLite, writes to the per-item state feed after each successful ACT grant, and returns structured `ApiError` responses. With `SPLITTER_ADDRESS` set, rejects any `payTo` other than the seller's splitter.                        |
| [`@solarpunk/x402-swarm-devcon8-server`](packages/x402-swarm-devcon8-server) | Devcon8 demo variant of `x402-swarm-server`: on each settled purchase it also creates and funds a Gnosis voucher wallet for the buyer.                                                                                                                                                                                                                                                                                          |
| [`@solarpunk/catalogue-feed-browser`](packages/catalogue-feed-browser)       | Consumer UI/server. Reads the catalog feed → Mantaray root, renders list + detail views, previews samples, signs `PurchaseIntent` + ERC-3009 authorization, and drives the purchase flow against `x402-swarm-server`.                                                                                                                                                                                                           |
| [`@solarpunk/contracts`](packages/contracts)                                 | Foundry contracts `RevenueSplitter` + `SplitterFactory` (one clone per seller, frozen tax terms, optional onboarding fee, batch sweeps), deploy / terms-sync scripts, and a viem SDK.                                                                                                                                                                                                                                           |
| [`@solarpunk/erc8004-adapter`](packages/erc8004-adapter)                     | ERC-8004 adapter (SDK + CLI). Identity: Agent Card lifecycle, registration on Base Sepolia, the `"swarm-ai-catalog"` services entry and the `agent_splitter` link. Reputation: ReputationRegistry wrapper and the reviews module (review file, review feeds, Proof-of-Purchase and review verification, envelope-request signatures), shared by `swarm-market-mcp` and `marketplace-service`.                                   |
| [`@solarpunk/marketplace-service`](packages/marketplace-service)             | Marketplace operator backend (Express). Reads `marketplace.config.json`, issues postage envelopes for PoP-valid reviews from one batch per seller, and runs the reputation indexer (`GET /v1/sellers/:agentId/reputation`, `/reviews`).                                                                                                                                                                                         |
| [`@solarpunk/marketplace-ui`](packages/marketplace-ui)                       | Operator dashboard (React): treasury, sellers, their splitters and balances, a Distribute action, seller reputation and reviews, and a map of agents.                                                                                                                                                                                                                                                                           |
| [`@solarpunk/erc8004-dashboard`](packages/erc8004-dashboard)                 | React UI for browsing ERC-8004 agents, with each agent's reputation. "Browse Catalog" jumps into `catalogue-feed-browser` using the owner address from the Agent Card's `"swarm-ai-catalog"` service.                                                                                                                                                                                                                           |
| [`swarm-market-mcp`](packages/swarm-market-mcp)                              | MCP server exposing marketplace operations to LLM agents. Seller tools: `register_agent`, `build_catalog`, `get_split_contract`, `link_split_contract`, `set_item_lifecycle`, `delete_catalog`, `delete_catalog_item`. Discovery: `get_agent`, `find_agents_by_metadata`. Buyer tools (run locally with the buyer's key): `purchase_catalog_item`, `list_purchases`, `submit_review`, `revoke_review`, `get_seller_reputation`. |

## Tech stack

- **TypeScript** throughout
- **[`@ethersphere/bee-js`](https://github.com/ethersphere/bee-js)** 12 for all Swarm interactions (Mantaray, feeds, SOCs, ACT, postage envelopes)
- **[`ethers` v6](https://docs.ethers.org/v6/)** in `erc8004-adapter`, `swarm-market-mcp` and `marketplace-service`; **[`viem`](https://viem.sh/)** in `contracts/ts`, `x402-swarm-server` and `catalogue-feed-browser`
- **[`@x402/express`](https://x402.org/), `@x402/evm`, `@x402/core`, `@x402/fetch`** for payment middleware
- **Solidity + [Foundry](https://getfoundry.sh)** for `contracts` (not a pnpm dependency; its scripts skip when `forge` is absent)
- **Express** for HTTP servers
- **`better-sqlite3`** for local persistent stores (nonce store, purchase records, buyer store, envelope quotas, indexer)
- **React** for `erc8004-dashboard`, `marketplace-ui` and `catalogue-feed-browser` UIs
- **Jest** for TypeScript tests
- **Chain:** Base Sepolia (84532)

## Getting started

**Requirements**

- Node.js **≥ 22**
- pnpm **≥ 9**
- A local Bee node reachable at `http://localhost:1633` (light node is sufficient for most tasks; the [Swarm Desktop](https://www.ethswarm.org/build/desktop) app is the easiest way to run one on Windows/macOS)
- Funded xDAI + xBZZ on the Bee node for postage stamps and cheques
- A stable Gnosis Chain RPC endpoint (Bee's default `blockchain-rpc-endpoint` — public load-balanced RPCs can cause chain-state oscillation; prefer a personal Gateway.fm / BlockPi / Ankr key)

**Install**

```bash
pnpm install
```

**Configure**

Copy `marketplace.config.example.json` → `marketplace.config.json` at the repo root (see the runbook and [Marketplace config](#marketplace-config) below). Copy `.env.example` → `.env` in each package that provides one (currently `erc8004-adapter`, `erc8004-dashboard`, `x402-swarm-server`, `catalogue-feed-browser`, `swarm-market-mcp`, `marketplace-service`, `marketplace-ui`) and fill in the values documented in each package's README / CLAUDE.md.

**Run**

```bash
# Everything in parallel (respects each package's dev script)
pnpm dev

# A single package in dev mode
pnpm --filter @solarpunk/x402-swarm-server dev

# Ad-hoc during prototyping (no build step)
cd packages/<name> && npx tsx src/index.ts
```

**Build / test / lint**

```bash
pnpm build       # tsc -b across all packages
pnpm test        # per-package test scripts
pnpm typecheck   # tsc --noEmit across all packages
pnpm lint        # eslint .
pnpm format      # prettier --write .
```

## Deploy a marketplace

`deploy/marketplace.sh` runs the operator side in one command from `marketplace.config.json`:

1. Deploys the `SplitterFactory` and writes `splitterFactory` / `splitterFactoryDeployBlock` back into the config. On a re-run it keeps the factory and applies any changed `treasury` / `taxBps` / `onboardingFee` with `SyncTerms`; pass `--redeploy` to deploy a new factory.
2. Starts `marketplace-service` with Docker Compose (`deploy/docker-compose.yml`) and waits until it serves that factory.
3. Builds `marketplace-ui` for the factory and uploads it to a Swarm feed.

```bash
cp marketplace.config.example.json marketplace.config.json   # marketplace values
cp deploy/marketplace.env.example deploy/marketplace.env      # keys, RPC, Bee, Swarm (git-ignored)
deploy/marketplace.sh            # --skip-contracts | --skip-service | --skip-ui | --redeploy
deploy/marketplace.sh --down     # stop the service
```

Needs Node, pnpm, Docker and a Bee node with xBZZ + xDAI. Foundry is used when installed;
otherwise the script runs it from the `ghcr.io/foundry-rs/foundry` image. The runbook below covers
the same steps by hand, plus the seller and buyer sides.

## End-to-end runbook

From an empty checkout to a reviewed purchase on Base Sepolia. Each step names the package doc
that has the details.

**0. Prerequisites**

- Everything under Getting started, plus `pnpm install`.
- [Foundry](https://getfoundry.sh) for the factory deploy (`packages/contracts/README.md` § Toolchain).
- An archive RPC for Base Sepolia (`ARCHIVE_RPC_URL`), needed by Proof-of-Purchase checks.
- Funded wallets on Base Sepolia:
  - operator: ETH, to deploy the factory;
  - seller: ETH, for the agent NFT, splitter clone and metadata, plus the onboarding fee token if the marketplace charges one;
  - buyer: USDC, for purchases, and ETH, for `giveFeedback`.
- Bee node wallet: xBZZ and xDAI. It buys the catalog batch and the marketplace's review batches, and pays their top-ups.

**1. Marketplace config** (operator)

```bash
cp marketplace.config.example.json marketplace.config.json
```

Set `treasury`, `taxBps`, optional `factoryOwner`, `acceptedAssets`, `valueFloor` and optional
`onboardingFee` (a one-time seller fee: token + amount in base units, `"0"` = none). Choose
`reviewBatch.topUp.policy`: `"none"` (review batches expire after `ttlDays`), `"all"` (the
service extends every seller's batch before it expires) or `"reputation"` (only sellers meeting
`rules`: `minScore`, `minPopValidCount`, `activeWithinDays`). Leave
`splitterFactory` / `splitterFactoryDeployBlock` blank: step 2 fills them in. Every field is
described under [Marketplace config](#marketplace-config).

**2. Deploy the SplitterFactory** (operator, `packages/contracts/README.md` § Deploy)

```bash
cd packages/contracts
MARKETPLACE_CONFIG=../../marketplace.config.json PRIVATE_KEY=0x<operator> \
  forge script script/Deploy.s.sol:Deploy --rpc-url https://sepolia.base.org --broadcast
```

**3. Start `marketplace-service`** (operator, `packages/marketplace-service/README.md`)

```bash
cd packages/marketplace-service
cp .env.example .env   # RPC_URL, ARCHIVE_RPC_URL, LOG_RANGE_MAX, INDEXER_START_BLOCK
npx tsx src/index.ts   # http://localhost:3100
```

Check `GET http://localhost:3100/v1/reviews/config`.

**4. Register the seller** (seller, `packages/swarm-market-mcp/CLAUDE.md`)

Buy a postage batch for the catalog. In `packages/swarm-market-mcp/.env`, set `BEE_FEED_PK`,
`ITEM_STATE_FEED_PK` (a different key), `POSTAGE_BATCH_ID`, `PRIVATE_KEY`, `AGENT_PAYMENT_ADDRESS`
(+ `AGENT_PAYMENT_PK` if it is not the `PRIVATE_KEY` address) and
`MARKETPLACE_SERVICE_URL=http://localhost:3100`. Add the MCP server (stdio) to your MCP client, then
call `register_agent` with `name`, `description` and `x402` (the URL from step 5). It mints the
agent NFT, deploys the seller's splitter clone, links it under `agent_splitter` and sets the agent
wallet. If the marketplace charges an onboarding fee, it approves and pays it from `PRIVATE_KEY`
(`dryRun: true` shows the amount first). Note the `agentId` and the splitter address (`get_split_contract`).

**5. Start the seller's `x402-swarm-server`** (seller, `packages/x402-swarm-server/README.md`)

```bash
cd packages/x402-swarm-server
cp .env.example .env   # POSTAGE_BATCH_ID, CATALOG_FEED_OWNER (address of BEE_FEED_PK),
                       # ITEM_STATE_FEED_PK, PURCHASE_INTENT_DOMAIN_CONTRACT,
                       # SPLITTER_ADDRESS (from step 4)
npx tsx src/index.ts   # http://localhost:3000
```

**6. Publish a catalog** (seller)

Upload each priced asset ACT-protected (e.g. `swarm-mcp` `upload_data` with `act: true`) and keep
its reference, `actHistoryRef` and `granteeRef`. Then call `build_catalog` with the items
(`id` = `storage.reference` = the content reference, `actSeed` = the ACT refs). `payTo` is filled
in with the splitter.

**7. Buy** (buyer)

In the buyer's `swarm-market-mcp/.env`, set `BUYER_WALLET_PK`, `PAYMENT_RPC_URL`,
`MARKETPLACE_SERVICE_URL`, `ARCHIVE_RPC_URL`. Find the seller with `get_agent`
(`includeCatalog: true`), then call `purchase_catalog_item`. The purchase is recorded in
`BUYER_DB_PATH`. `catalogue-feed-browser` is the UI alternative, but it does not record purchases
for review.

**8. Review** (buyer)

`list_purchases` (`unreviewedOnly: true`) → `submit_review` with `txHash`, `agentId`, `value` and
an optional `comment`. The seller's first review makes the service buy a review batch; the tool waits
for it. `revoke_review` + `submit_review` edits a review.

**9. Read reputation**

`get_seller_reputation` (`verify: true` checks the indexer against the chain), or
`GET http://localhost:3100/v1/sellers/<agentId>/reputation`. In `marketplace-ui`, set
`VITE_SPLITTER_FACTORY_ADDRESS` and `VITE_MARKETPLACE_SERVICE_URL` to show sellers, the treasury
and reputation.

**10. Collect revenue** (anyone)

`distribute(token)` on a splitter, or `distributeAll` on the factory, pays the seller and treasury
(`packages/contracts/README.md` § Collecting).

## Marketplace config

Each marketplace keeps its settings in one file, `marketplace.config.json` at the repo root. Start
from `marketplace.config.example.json`. The real file is git-ignored, because this repo is the
framework and not one marketplace. `MARKETPLACE_CONFIG` points at a file elsewhere. The file holds no
secrets: keys and per-instance settings (ports, RPC URLs, DB paths, indexer tuning) stay in each
package's `.env`.

**Who reads it**

- **`contracts` `Deploy.s.sol`** reads `treasury`, `taxBps`, `factoryOwner` and `onboardingFee`. It
  deploys the factory and writes `splitterFactory` and `splitterFactoryDeployBlock` back into the
  file. Without `MARKETPLACE_CONFIG` it falls back to the `TREASURY_ADDRESS` / `DEFAULT_TAX_BPS` env
  variables and writes nothing back.
- **`contracts` `SyncTerms.s.sol`** applies a changed `treasury`, `taxBps` or `onboardingFee` to the
  deployed factory, using the owner key. It sends only the setters whose value differs.
- **`marketplace-service`** loads the whole file (`src/marketplace-config.ts`). The default path is
  `../../marketplace.config.json`, relative to the package. It publishes the values in effect at
  `GET /v1/marketplace/config`, and the review subset at `GET /v1/reviews/config`.
- **`swarm-market-mcp`** uses the factory the service publishes when `SPLITTER_FACTORY_ADDRESS` is
  blank.
- **`marketplace-ui`** shows the factory's own `treasury()` when `VITE_TREASURY_ADDRESS` is blank.

**Fields**

Defaults are what `marketplace-service` uses when a field is left out. A blank string or `null`
counts as not set. Token amounts are base-unit integers written as strings.

| Field                               | Default        | Meaning                                                                                                                                                                                               |
| ----------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network`                           | `eip155:84532` | Chain the marketplace runs on (CAIP-2)                                                                                                                                                                |
| `treasury`                          | —              | Address that receives the sales tax. Read by Deploy / SyncTerms                                                                                                                                       |
| `taxBps`                            | —              | Sales tax in basis points (`500` = 5%). The contracts cap it at 2000                                                                                                                                  |
| `factoryOwner`                      | deployer       | Owner of the factory, the only key that can change its terms                                                                                                                                          |
| `onboardingFee`                     | none           | `{ asset, amount }`: a one-time fee a seller pays when their splitter clone is created. `"0"` or blank = no fee                                                                                       |
| `splitterFactory`                   | —              | **Written by Deploy.** The marketplace's `SplitterFactory`. `marketplace-service` won't start without it                                                                                              |
| `splitterFactoryDeployBlock`        | —              | **Written by Deploy.** Where the service starts scanning `SplitterCreated` for accepted clone terms. Unset = only the factory's current terms are accepted                                            |
| `erc8004.chain`                     | `base-sepolia` | Adapter chain name, used for the default registry addresses                                                                                                                                           |
| `erc8004.identityRegistry`          | chain default  | Override for the IdentityRegistry address                                                                                                                                                             |
| `erc8004.reputationRegistry`        | chain default  | Override for the ReputationRegistry address                                                                                                                                                           |
| `acceptedAssets`                    | required       | Payment tokens that count toward Proof-of-Purchase (at least one)                                                                                                                                     |
| `valueFloor`                        | `[]`           | `[{ asset, amount }]`: minimum payment for a purchase to back a review. A token with no entry has no floor                                                                                            |
| `score.min` / `score.max`           | `0` / `100`    | Allowed review score range                                                                                                                                                                            |
| `score.decimals`                    | `0`            | Fixed-point decimals of the on-chain `value` (0–18)                                                                                                                                                   |
| `envelopes.maxChunksPerRequest`     | `16`           | Most chunk addresses per envelope request (`too_many_chunks` above it)                                                                                                                                |
| `envelopes.maxEnvelopesPerPurchase` | 4 × the above  | Most envelopes for one purchase across all requests, retries and edits included (`envelope_quota_exceeded` above it)                                                                                  |
| `envelopes.requestMaxAgeSeconds`    | `300`          | Oldest signed envelope request accepted (`request_expired`)                                                                                                                                           |
| `reviewBatch.provisioning`          | `first_review` | When a seller's review batch is bought: on their first review, or `registration` (as soon as the agent links a valid splitter; costlier, since anyone can create a clone)                             |
| `reviewBatch.sizeMb`                | `1`            | Size of each seller's immutable review batch                                                                                                                                                          |
| `reviewBatch.ttlDays`               | `30`           | Initial lifetime of a review batch                                                                                                                                                                    |
| `reviewBatch.retryAfterSeconds`     | `60`           | `retryAfter` sent with `batch_unavailable` while a new batch becomes usable                                                                                                                           |
| `reviewBatch.topUp.policy`          | `none`         | `none` (batches expire after `ttlDays`), `all` (extend every seller batch) or `reputation` (only sellers that meet `rules`)                                                                           |
| `reviewBatch.topUp.thresholdDays`   | `14`           | Extend once the remaining lifetime drops below this                                                                                                                                                   |
| `reviewBatch.topUp.extendDays`      | `30`           | Lifetime added per top-up, paid from the Bee node wallet (xBZZ)                                                                                                                                       |
| `reviewBatch.topUp.checkHours`      | `24`           | How often batches are checked                                                                                                                                                                         |
| `reviewBatch.topUp.rules`           | —              | `reputation` policy only, needs at least one rule: `minScore` (on the score scale), `minPopValidCount`, `activeWithinDays` (a counted review within that many days). Every rule that is set must hold |

**Changing tax terms.** The factory on-chain is the record of the tax: a contract can't read the
file. Edit `treasury`, `taxBps` or `onboardingFee`, then run `SyncTerms.s.sol`:

```bash
cd packages/contracts
MARKETPLACE_CONFIG=../../marketplace.config.json PRIVATE_KEY=0x<factory owner> \
  forge script script/SyncTerms.s.sol:SyncTerms --rpc-url https://sepolia.base.org --broadcast
```

Clone terms are frozen when the clone is created, so a change applies to new sellers only. Older
clones keep their terms, and `marketplace-service` still accepts them, because it collects every
clone's terms from `SplitterCreated`. While the file and the factory disagree, the service logs a
warning: when the difference appears or changes, and again every few hours while it lasts.

**Deprecated env overrides.** `marketplace-service` used to take these values from env. These
variables still override the file, and each one logs a deprecation warning at startup:
`NETWORK`, `SPLITTER_FACTORY_ADDRESS`, `ACCEPTED_ASSETS`, `VALUE_FLOOR`, `SCORE_MIN` /
`SCORE_MAX` / `SCORE_DECIMALS`, `MAX_CHUNKS_PER_REQUEST`, `MAX_ENVELOPES_PER_PURCHASE`,
`REQUEST_MAX_AGE_SECONDS`, `REVIEW_BATCH_SIZE_MB`, `REVIEW_BATCH_TTL_DAYS`,
`BATCH_RETRY_AFTER_SECONDS`, `ERC8004_CHAIN`, `IDENTITY_REGISTRY`, `REPUTATION_REGISTRY`.
`SPLITTER_TERMS` is gone: accepted terms come from the chain.

## Key environment variables

Consolidated view across packages — see each package's docs for the authoritative list. Marketplace-level settings (factory, tax terms, accepted tokens, value floor, score scale, envelope limits, review batches) are not env variables: they live in `marketplace.config.json`.

| Variable                          | Package(s)                                                                  | Purpose                                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `BEE_API_URL`                     | all                                                                         | Bee node endpoint, default `http://localhost:1633`                                                                     |
| `BEE_FEED_PK`                     | `swarm-catalog`, `x402-swarm-server`, `erc8004-adapter`, `swarm-market-mcp` | Catalog / Agent Card feed signer private key (cold key)                                                                |
| `ITEM_STATE_FEED_PK`              | `x402-swarm-server`, `swarm-market-mcp`                                     | Per-item state feed signer private key (hot key) — MUST differ from `BEE_FEED_PK`                                      |
| `POSTAGE_BATCH_ID`                | `swarm-catalog`, `x402-swarm-server`, `swarm-market-mcp`                    | Postage stamp batch ID for uploads (note: `erc8004-adapter` uses `BEE_POSTAGE_STAMP` for the same concept)             |
| `CATALOG_FEED_OWNER`              | `x402-swarm-server`                                                         | EOA address of the catalog feed signer — used to locate the catalog on Swarm                                           |
| `PURCHASE_INTENT_DOMAIN_CONTRACT` | `x402-swarm-server`                                                         | `verifyingContract` address for the EIP-712 `PurchaseIntent` domain                                                    |
| `FACILITATOR_URL`                 | `x402-swarm-server`                                                         | x402 facilitator endpoint, default `https://x402.org/facilitator`                                                      |
| `SPLITTER_ADDRESS`                | `x402-swarm-server`                                                         | The seller's splitter clone; purchases with any other `payTo` are rejected                                             |
| `EVM_PRIVATE_KEY`                 | `catalogue-feed-browser`                                                    | Consumer wallet key for signing `PurchaseIntent` and ERC-3009 authorization                                            |
| `PRIVATE_KEY`                     | `erc8004-adapter`, `swarm-market-mcp`, `contracts` scripts                  | On-chain signer: the seller agent (registration, splitter, metadata) or, for `contracts`, the deployer / factory owner |
| `SPLITTER_FACTORY_ADDRESS`        | `swarm-market-mcp`                                                          | Factory used to resolve seller → splitter; blank = the factory `MARKETPLACE_SERVICE_URL` publishes                     |
| `AGENT_PAYMENT_ADDRESS`           | `swarm-market-mcp`                                                          | Seller whose splitter becomes `payTo`                                                                                  |
| `AGENT_PAYMENT_PK`                | `swarm-market-mcp`                                                          | Key of `AGENT_PAYMENT_ADDRESS`; signs the agent-wallet consent when it is not the NFT owner                            |
| `BUYER_WALLET_PK`                 | `swarm-market-mcp`                                                          | Buyer key: purchases, review feed and `giveFeedback`                                                                   |
| `BUYER_DB_PATH`                   | `swarm-market-mcp`                                                          | Buyer-side purchase + review store, default `./data/buyer.db`                                                          |
| `MARKETPLACE_SERVICE_URL`         | `swarm-market-mcp`                                                          | `marketplace-service` base URL (review config, envelopes, reputation)                                                  |
| `MARKETPLACE_CONFIG`              | `marketplace-service`, `contracts` scripts                                  | Marketplace config file, default `../../marketplace.config.json`                                                       |
| `RPC_URL`                         | `erc8004-adapter`, `swarm-market-mcp`, `marketplace-service`                | EVM RPC endpoint (default `https://sepolia.base.org`)                                                                  |
| `ARCHIVE_RPC_URL`                 | `marketplace-service`, `swarm-market-mcp`                                   | Archive RPC for Proof-of-Purchase reads at past blocks; falls back to `RPC_URL`                                        |
| `LOG_RANGE_MAX`                   | `marketplace-service`, `swarm-market-mcp`                                   | Max blocks per `eth_getLogs` page (provider's range cap), default `200`                                                |
| `DB_PATH`                         | `x402-swarm-server`, `marketplace-service`                                  | SQLite file (`x402-swarm-server`: nonce store + purchase records, default `./data/store.db`)                           |

## Load-bearing invariants

These constraints come from the specs and are enforced across packages. Do not violate them. The full set of settled reputation rules is in `CLAUDE.md`.

**Catalog and purchase**

- **All priced content is ACT-protected.** No per-item flag — if it's priced, it's ACT-wrapped.
- **`itemId` equals the priced content's Swarm reference** (64-char hex). The content address is the identifier.
- **Catalog feed payload is a bare 64-char hex Mantaray root.** Not JSON, not an envelope.
- **Catalog feed topic is a fixed protocol constant:** `keccak256("swarm-ai-catalog.v1")`.
- **Per-item state feed topic:** `keccak256("swarm-ai-catalog-state.v1" || catalogFeedOwner || itemId)` — binds the state feed to its catalog and prevents reattachment.
- **ACT history reference lives in `CatalogItemState`,** written to the per-item state feed — never in `item.jsonld`.
- **Two separate feed signers:** cold catalog feed signer ≠ hot per-item state feed signer.
- **State feed is verification-only for consumers** — never a discovery, notification, or popularity channel.
- **Purchase record is written between steps 9 and 10** of the purchase flow — after `/settle`, before ACT grant — so the record survives even if the grant fails and needs retry.
- **A priced listing's `payTo` is the seller's splitter clone,** never a bare EOA.

**Marketplace and reputation**

- **No hardcoded marketplace values.** Factory, treasury, tax rate, batch IDs, value floor and service URLs come from config or env. Shared singletons (ERC-8004 registries) may have defaults.
- **Only the reviewer writes their review.** The review feed is signed by the buyer's key; the marketplace and seller never write to it.
- **The marketplace never sees a review before issuing envelopes.** It gets chunk addresses and the Proof-of-Purchase only; the review's salt stops it from brute-forcing the score.
- **Only the payer can request envelopes for a purchase** (EIP-712 signed request), and only a genuine factory clone with the marketplace's terms counts as a seller's splitter.
- **A review counts only if it is anchored on-chain and PoP-valid;** revoked feedback is dropped, and one purchase gives one review.
- **The on-chain feedback set is the census.** Indexers are caches, never authorities.

## Prototype scope

**Implemented**

- Catalog SDK, publishing via `build_catalog`, three-phase x402 purchase with 12-step `PurchaseIntent` verification, catalog browser
- ERC-8004 seller identity with Agent Cards on Swarm (`register_agent`)
- Per-seller revenue splitters (`SplitterFactory`), `payTo` = splitter, operator sweeps, optional seller onboarding fee
- Reviews: buyer purchase store, `submit_review` / `revoke_review`, Proof-of-Purchase verification, marketplace-funded review storage (envelopes)
- Reputation indexer, `get_seller_reputation` with a buyer-side census check, reputation in `marketplace-ui` and `erc8004-dashboard`

**Out of scope** (for the current prototype)

- Crash recovery / publisher intent persistence
- Cursor pagination
- Bazaar indexer integration
- ENS registration of `swarm-ai-catalog.eth`
- Optional pass-through endpoints `GET /v1/catalog` / `GET /v1/state/:itemId`
- Multi-publisher / federated catalogs
- Croissant 1.1 validator
- Session-key delegation; gas relaying / paymaster for `giveFeedback`
- Live review notifications (webhook / GSOC)
- Independent-buyer scoring, price oracle for cross-token value floors
- Custom facilitator / signed receipts
- Ownership-transfer guard, sparse Merkle tree, fraud proofs, multiple indexers
- Seller rebuttals stored on Swarm (the on-chain `appendResponse` wrapper exists)

## Repository layout

```
.
├── CLAUDE.md                        Guidance for Claude Code and contributors; settled design decisions
├── README.md                        You are here
├── documents/                       Specifications and design notes
├── marketplace.config.example.json  Template for a marketplace's marketplace.config.json (git-ignored)
├── package.json                     Root workspace scripts + dev dependencies
├── pnpm-workspace.yaml              Workspace definition
├── tsconfig.base.json               Shared TS compiler options
├── eslint.config.mjs                Flat ESLint config for all packages
└── packages/                        Individual publishable/deployable packages
```

## License

TBD.
