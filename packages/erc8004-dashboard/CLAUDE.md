# erc8004-dashboard

React UI for discovering ERC-8004 registered agents. Largely complete — do not refactor without a specific reason.

## Catalog link

The catalog feed owner is a separate EOA stored directly as the `endpoint` of the Agent Card's `"swarm-ai-catalog"` services entry (cold catalog signer, distinct from the Agent Card signer). The catalog feed URL is fully determined by it:

```
catalog feed URL = feeds/<swarm-ai-catalog.endpoint>/<keccak256("swarm-ai-catalog.v1")>
```

In `src/components/AgentList.tsx`, `catalogOwner` comes from that entry. The "Browse Catalog" button shows whenever `catalogOwner` is known — browsing and sample preview are free (catalog spec §3.2) — and adds `&x402=<endpoint>` only when the card has an `x402` service, so the browser can pre-fill the purchase endpoint. The feed pill shows `catalogOwner`, falling back to the feed id of `uri` (the on-chain agentURI).

There is no `swarm` service entry any more: do not read or write it. `AddAgentModal` builds draft cards with an optional **Catalog Feed Owner** field (validated as an address) that becomes the `swarm-ai-catalog` entry.

## Reputation

Each agent card shows `★ 87/100 · 3 reviews · last <date>` from the marketplace-service indexer
(`GET /v1/sellers/:agentId/reputation`, `VITE_MARKETPLACE_SERVICE_URL`, `src/reputation.ts`). Display
only — the indexer is a cache that buyer agents re-verify against the chain; the tooltip says only
reviews anchored on-chain with a valid Proof-of-Purchase count. Fetched once per agent load in
`AgentsContext`, independent of the card fetch. Any failure (no URL, unreachable, CORS) shows
nothing; a `503` shows "Reviews syncing…". No splitter-link check is needed here: the card is the
agent itself, and the indexer's count already applies PoP's seller check.

`vite.config.ts` aliases `@solarpunk/swarm-catalog` to its source as well as the adapter: the
adapter's reviews module imports `PURCHASE_INTENT_TYPES` from it, and Rollup cannot see that export
through the package's CommonJS `dist`.

## Everything else

The existing agent discovery, card rendering, and AddAgentModal are complete. Drafts made in `AddAgentModal` are local only; on-chain registration goes through the `erc8004-adapter` `create-agent` CLI or the MCP `register_agent` tool.
