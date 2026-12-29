# @solarpunk/erc8004-dashboard

React + Vite app that discovers SwarmAI-capable agents registered on the ERC-8004 identity registry (Base Sepolia) and displays their full Agent Cards fetched from Swarm.

## Prerequisites

- Node.js 22+
- [pnpm](https://pnpm.io/) (the monorepo uses pnpm workspaces)

## Running the dev server

From the **monorepo root**:

```sh
pnpm install
pnpm --filter @solarpunk/erc8004-dashboard dev
```

Or from this directory:

```sh
pnpm dev
```

The app is served at `http://localhost:5173` by default.

## Other commands

| Command          | Description                                          |
| ---------------- | ---------------------------------------------------- |
| `pnpm dev`       | Start the Vite dev server with HMR                   |
| `pnpm build`     | Type-check and produce a production build in `dist/` |
| `pnpm preview`   | Serve the production build locally                   |
| `pnpm typecheck` | Run `tsc --noEmit` without building                  |

## How it works

1. **Agent discovery** — on load, the app queries the ERC-8004 Identity Registry on Base Sepolia for agents that have the `SwarmAICapable` metadata flag set to `1`.
2. **Card fetching** — for each discovered agent the `agentURI` (a Swarm feed URL) is used to download the latest `AgentCard` JSON directly from the Swarm gateway. Cards load progressively; the list appears immediately while individual cards fill in.
3. **Display** — each card shows the agent name, description, active/inactive status, x402 payment support, services, capabilities, and supported trust mechanisms. When the card has a `swarm-ai-catalog` service (the catalog feed owner), a **Browse Catalog** button opens the catalogue feed browser; browsing is free, so no x402 endpoint is needed (it is passed along when present).
4. **Reputation** — when `VITE_MARKETPLACE_SERVICE_URL` is set, each card shows the seller's score, review count and last review date from the marketplace-service indexer (`GET /v1/sellers/:agentId/reputation`). Only reviews anchored on-chain with a valid Proof-of-Purchase count. Display only: the indexer is a cache, and buyer agents re-verify against the chain. Unset or unreachable → nothing is shown; the service must list this app's origin in `CORS_ALLOWED_ORIGINS`.

## Configuration

Set these in a `.env` file in this directory (Vite reads `VITE_*` variables at build time):

| Variable                       | Default                    | Purpose                                                                             |
| ------------------------------ | -------------------------- | ----------------------------------------------------------------------------------- |
| `VITE_RPC_URL`                 | `https://sepolia.base.org` | Base Sepolia JSON-RPC endpoint (use an Alchemy / Infura URL if you hit rate limits) |
| `VITE_MARKETPLACE_SERVICE_URL` | _(unset)_                  | marketplace-service base URL for seller reputation; unset hides reputation          |

Both are read in [`src/constants.ts`](src/constants.ts).

## Notes

- `@ethersphere/bee-js` is excluded from the browser bundle — Swarm uploads are server/script-side only. The frontend fetches Agent Cards via plain `fetch` directly from the Swarm gateway.
- `dotenv` is mocked in the browser via `src/mocks/dotenv.ts` so the shared `erc8004-adapter` package can be imported without modification.
- `@solarpunk/erc8004-adapter` is resolved directly to its TypeScript source via a Vite alias, so no separate build step is needed for the adapter during development.
