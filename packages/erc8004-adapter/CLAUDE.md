# erc8004-adapter

ERC-8004 identity, reputation, and Agent Card lifecycle SDK (ethers v6), plus the reviews module shared by `swarm-market-mcp` and `marketplace-service`. Both consumers import it from the package entry point (`src/index.ts`).

## Spec reference

- ERC-8004 standard: https://eips.ethereum.org/EIPS/eip-8004
- How this POC uses it: `../../documents/ERC-8004.md`
- Catalog spec (Agent Card `swarm-ai-catalog` service): `../../documents/swarm-ai-catalog-design-v1_2026-05-29-final-draft.md` §4.1 and §3.4
- Reputation layer: repo-root `CLAUDE.md` ("Settled design decisions", "Review tools spec")

## Layout

| Path                          | What it holds                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/client.ts`               | `createERC8004Client` → `{ identity, reputation, aggregate }`; default registry addresses per chain                                              |
| `src/modules/identity.ts`     | Register, URI, metadata, agent wallet (`setAgentWallet` / `signAgentWalletAuth` / `unsetAgentWallet`), discovery scans                           |
| `src/modules/reputation.ts`   | `postFeedback` (`giveFeedback`), `revokeFeedback`, `appendResponse`, reads, `getSummary`, paged `NewFeedback` / revoke / response logs           |
| `src/modules/aggregate.ts`    | `calculateReputation(agentId, clientAddresses, { minScore, minCount })`                                                                          |
| `src/modules/reviews/`        | Review file, feed writing, `verifyPoP` + `createPoPChainReader`, `verifyReview`, `verifyReviewRecord`, `findAnchoredPurchase`, envelope requests |
| `src/agent-card.ts`           | `generateAgentCard`, (de)serialization, `uploadAgentCard` / `downloadAgentCard`, `agentCardFeedUrl`                                              |
| `src/splitter-link.ts`        | Agent → splitter link (`agent_splitter` metadata)                                                                                                |
| `src/constants.ts`            | Metadata keys (`SWARM_AI_CAPABLE`, `AGENT_SPLITTER`), `AGENT_CARD_TOPIC`, `RECENT_BLOCK_COUNT`, defaults                                         |
| `tools/`                      | CLIs: `create-agent`, `discover-agents`, `get-agent`                                                                                             |
| `src/scripts/test-sepolia.ts` | Live integration script (`pnpm test:sepolia`; sends transactions)                                                                                |

## Agent Card

- The card lives on a Swarm feed (topic `AGENT_CARD_TOPIC`); the NFT's `agentURI` is the feed URL, so the card can change without an on-chain update.
- The catalog entry point is the `services` entry `{ name: "swarm-ai-catalog", endpoint: <catalog feed owner address> }` (`create-agent --catalogFeedOwner`). There is no `swarm` service entry and no `--swarm` flag; do not reintroduce them.
- After registration, `create-agent` writes `registrations[]` (`agentRegistry` = CAIP-10 `eip155:<identity.networkChainId>:<identity.contractAddress>`) and re-uploads the card. Never hardcode the chain id or registry address.
- `AgentRegistration.agentId` is a bigint: `serializeAgentCard` stringifies bigints and `parseAgentCard` rehydrates them. Keep that in the helpers, not at call sites.

## Discovery

`getRegisteredAgents`, `getAgentsByMetadata` and `findAgentsWithMetadata` scan logs in 2,000-block pages. Without `fromBlock` they cover only the last `RECENT_BLOCK_COUNT` blocks; pass `fromBlock` for older agents. The CLIs `discover-agents` and `get-agent` are read-only and take no private key.

## Reputation and reviews

Read the repo-root `CLAUDE.md` before changing `modules/reputation.ts` or `modules/reviews/`.

- `ReputationModule` takes the content hash as `feedbackHash` and never hashes the URI. `FeedbackAuth` is gone: the live registry has no such parameter.
- The registry's `getSummary` already returns the **average** (reference implementation divides by count). Empty tag filters mean "no filter" — confirmed against the deployed Base Sepolia registry for `getSummary` and `readAllFeedback`.
- `getSummary` / `calculateReputation` take an explicit client set: pass the PoP-valid set, never `getClients()`.
- `feedbackURI` exists only in the `NewFeedback` event, so lookups scan logs, paged to the RPC's range cap.
- Keep chain access behind `PoPChainReader` so the PoP rules stay unit-testable; `createPoPChainReader` (archive reads at N − 1, same-block `MetadataSet` replay) has its own tests with a fake ethers provider (`test/pop-reader.test.ts`).
- `PurchaseIntent` types and EIP-712 descriptor come from `@solarpunk/swarm-catalog`; do not copy them.

## Testing

- `pnpm --filter @solarpunk/erc8004-adapter test` (Jest, `test/`, no network). Mock Bee and RPC.
- `pnpm test:sepolia` runs against Base Sepolia and needs a funded `PRIVATE_KEY`.

## Everything else

Do not change the Identity or AgentCard modules without a specific reason.
