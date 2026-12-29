import 'dotenv/config';
import { PrivateKey } from '@ethersphere/bee-js';

// Server configuration loaded from the environment. Fail fast on missing required values.
export interface ServerConfig {
  port: number;
  network: string; // CAIP-2, e.g. "eip155:84532"
  chainId: number; // numeric chain id parsed from network
  facilitatorUrl: string;
  purchaseIntentDomainContract: string;
  beeApiUrl: string;
  postageBatchId: string;
  catalogFeedOwner: string;
  itemStateFeedPk: string;
  // EOA of itemStateFeedPk — the per-item state feed is owned by the hot key, so reads must
  // address this owner (the topic stays bound to catalogFeedOwner).
  itemStateFeedOwner: string;
  dbPath: string;
  // This seller's RevenueSplitter clone — the only settlement destination that earns valid
  // Proof-of-Purchase. When set, a purchase whose advertised payTo is anything else is
  // rejected before /settle. Optional so dev setups without a deployed factory still run.
  splitterAddress?: string;
  // State-feed write retry (§14.1: the publisher MUST retry until the on-Swarm record converges).
  // Bounded in-memory exponential backoff; durable retry across restarts is out of prototype scope.
  stateFeedRetry: { attempts: number; baseDelayMs: number; maxDelayMs: number };
  // ACT grant retry (§11.5: once /settle succeeds the publisher MUST issue the grant). Runs while
  // the consumer waits, inside the per-item grant lock, so the budget is short; after it the
  // consumer gets `act_grant_failed` (the purchase record already exists).
  actGrantRetry: { attempts: number; baseDelayMs: number; maxDelayMs: number };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

// CAIP-2 "eip155:84532" → 84532
export function parseChainId(caip2: string): number {
  const parts = caip2.split(':');
  const id = Number(parts[parts.length - 1]);
  if (!Number.isInteger(id)) {
    throw new Error(`Invalid CAIP-2 network identifier: ${caip2}`);
  }
  return id;
}

export function loadConfig(): ServerConfig {
  const network = process.env.NETWORK ?? 'eip155:84532';
  const itemStateFeedPk = required('ITEM_STATE_FEED_PK');
  return {
    port: Number(process.env.PORT ?? 3000),
    network,
    chainId: parseChainId(network),
    facilitatorUrl: process.env.FACILITATOR_URL ?? 'https://x402.org/facilitator',
    purchaseIntentDomainContract: required('PURCHASE_INTENT_DOMAIN_CONTRACT'),
    beeApiUrl: process.env.BEE_API_URL ?? 'http://localhost:1633',
    postageBatchId: required('POSTAGE_BATCH_ID'),
    catalogFeedOwner: required('CATALOG_FEED_OWNER'),
    itemStateFeedPk,
    itemStateFeedOwner: '0x' + new PrivateKey(itemStateFeedPk).publicKey().address().toHex(),
    dbPath: process.env.DB_PATH ?? './data/store.db',
    splitterAddress: process.env.SPLITTER_ADDRESS,
    stateFeedRetry: {
      attempts: Number(process.env.STATE_FEED_RETRY_ATTEMPTS ?? 8),
      baseDelayMs: Number(process.env.STATE_FEED_RETRY_BASE_MS ?? 500),
      maxDelayMs: Number(process.env.STATE_FEED_RETRY_MAX_MS ?? 30_000),
    },
    actGrantRetry: {
      attempts: Number(process.env.ACT_GRANT_RETRY_ATTEMPTS ?? 5),
      baseDelayMs: Number(process.env.ACT_GRANT_RETRY_BASE_MS ?? 500),
      maxDelayMs: Number(process.env.ACT_GRANT_RETRY_MAX_MS ?? 8_000),
    },
  };
}
