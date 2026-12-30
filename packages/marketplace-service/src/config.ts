import 'dotenv/config';
import { resolve } from 'node:path';
import { getAddress, isAddress } from 'ethers';
import {
  readMarketplaceConfig,
  type BatchProvisioning,
  type BatchTopUp,
  type MarketplaceConfig,
  type OnboardingFee,
} from './marketplace-config.js';

// Everything marketplace-specific comes from here — the repo is a framework for many
// marketplaces, so no marketplace value is hardcoded in the service logic. Marketplace values live
// in marketplace.config.json (MARKETPLACE_CONFIG); this instance's own settings live in env.
export interface ServiceConfig {
  port: number;
  network: string; // CAIP-2, e.g. "eip155:84532"
  chainId: bigint;
  rpcUrl: string;
  // Archive node for state at past blocks (PoP rule 2's historical link read). Optional when
  // rpcUrl already serves archive state.
  archiveRpcUrl?: string;
  erc8004Chain: string; // adapter chain name for registry defaults, e.g. "base-sepolia"
  identityRegistry?: string; // overrides the adapter default
  reputationRegistry?: string; // overrides the adapter default
  splitterFactory: string;
  // Start of the SplitterCreated scan that collects every clone's terms. Unset → only the
  // factory's current terms are accepted.
  splitterFactoryDeployBlock?: number;
  // Terms the config file asks the factory to have (applied on-chain by contracts' SyncTerms).
  desiredTerms: { treasury?: string; taxBps?: number; onboardingFee?: OnboardingFee };
  acceptedAssets: string[];
  valueFloor: { asset: string; amount: bigint }[];
  score: { min: number; max: number; decimals: number };
  maxChunksPerRequest: number;
  maxEnvelopesPerPurchase: number;
  requestMaxAgeSeconds: number;
  logRangeMax: number;
  beeApiUrl: string;
  // Per-seller review batch: bought on the seller's first review, or when the agent links a
  // splitter of this marketplace ("registration"); extended before expiry per `topUp`.
  reviewBatch: {
    provisioning: BatchProvisioning;
    sizeMb: number;
    ttlDays: number;
    retryAfterSeconds: number;
    topUp: BatchTopUp;
  };
  dbPath: string;
  // Origins allowed to read the GET endpoints from a browser; ['*'] = any (the data is public).
  corsAllowedOrigins: string[];
  indexer: {
    enabled: boolean;
    // First block to ingest. For a complete census use the ReputationRegistry deploy block.
    // Unset → head − RECENT_BLOCK_COUNT on first start (older reviews are then not indexed).
    startBlock?: number;
    confirmations: number;
    maxBlocksPerTick: number;
    verifyBatch: number;
    maxAttempts: number;
    pollSeconds: number;
  };
}

// Relative to the package directory, where `pnpm --filter` and `npx tsx` run.
export const DEFAULT_MARKETPLACE_CONFIG = '../../marketplace.config.json';

function int(name: string, fallback: number): number {
  return envInt(name) ?? fallback;
}

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

function address(name: string, value: string): string {
  if (!isAddress(value)) throw new Error(`${name}: not an address: "${value}"`);
  return getAddress(value);
}

// CAIP-2 "eip155:84532" → 84532n
export function parseChainId(caip2: string): bigint {
  const match = /^eip155:([1-9][0-9]*)$/.exec(caip2);
  if (!match) throw new Error(`Invalid CAIP-2 network identifier: ${caip2}`);
  return BigInt(match[1]);
}

// "0xToken:1000,0xOther:5" — amounts in token base units
export function parseValueFloor(raw: string): { asset: string; amount: bigint }[] {
  return list(raw).map((entry) => {
    const [asset, amount] = entry.split(':');
    if (!/^[0-9]+$/.test(amount ?? '')) throw new Error(`VALUE_FLOOR: bad amount in "${entry}"`);
    return { asset: address('VALUE_FLOOR', asset), amount: BigInt(amount) };
  });
}

function list(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(): ServiceConfig {
  const path = resolve(process.env.MARKETPLACE_CONFIG || DEFAULT_MARKETPLACE_CONFIG);
  const file: MarketplaceConfig | null = readMarketplaceConfig(path);
  if (!file && process.env.MARKETPLACE_CONFIG) {
    throw new Error(`MARKETPLACE_CONFIG: no file at ${path}`);
  }

  // Marketplace values used to live in env. Those variables still win over the file, so existing
  // deployments keep working, but each one is reported so it can be moved into the file.
  const overridden: string[] = [];
  const fromEnv = <T>(name: string, parse: (raw: string) => T): T | undefined => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return undefined;
    overridden.push(name);
    return parse(raw);
  };
  const envNumber = (name: string) => fromEnv(name, () => envInt(name) as number);
  const envPositive = (name: string) =>
    fromEnv(name, () => {
      const value = envInt(name) as number;
      if (value < 1) throw new Error(`${name} must be at least 1`);
      return value;
    });
  const missing = (field: string, envName: string) =>
    new Error(`Missing ${field} in ${path} (or the deprecated ${envName} env variable)`);

  const network = fromEnv('NETWORK', (s) => s) ?? file?.network ?? 'eip155:84532';
  const splitterFactory =
    fromEnv('SPLITTER_FACTORY_ADDRESS', (s) => address('SPLITTER_FACTORY_ADDRESS', s)) ??
    file?.splitterFactory;
  if (!splitterFactory) throw missing('splitterFactory', 'SPLITTER_FACTORY_ADDRESS');
  const acceptedAssets =
    fromEnv('ACCEPTED_ASSETS', (s) => list(s).map((a) => address('ACCEPTED_ASSETS', a))) ??
    file?.acceptedAssets;
  if (!acceptedAssets || acceptedAssets.length === 0) {
    throw missing('acceptedAssets', 'ACCEPTED_ASSETS');
  }

  const score = {
    min: envNumber('SCORE_MIN') ?? file?.score.min ?? 0,
    max: envNumber('SCORE_MAX') ?? file?.score.max ?? 100,
    decimals: envNumber('SCORE_DECIMALS') ?? file?.score.decimals ?? 0,
  };
  if (score.min > score.max) throw new Error('score.min (SCORE_MIN) must not exceed score.max');
  if (score.decimals > 18) throw new Error('score.decimals must be 0–18 (registry limit)');

  const maxChunksPerRequest =
    envNumber('MAX_CHUNKS_PER_REQUEST') ?? file?.envelopes.maxChunksPerRequest ?? 16;

  const config: ServiceConfig = {
    port: int('PORT', 3100),
    network,
    chainId: parseChainId(network),
    rpcUrl: process.env.RPC_URL ?? 'https://sepolia.base.org',
    archiveRpcUrl: process.env.ARCHIVE_RPC_URL || undefined,
    erc8004Chain: fromEnv('ERC8004_CHAIN', (s) => s) ?? file?.erc8004.chain ?? 'base-sepolia',
    identityRegistry:
      fromEnv('IDENTITY_REGISTRY', (s) => address('IDENTITY_REGISTRY', s)) ??
      file?.erc8004.identityRegistry,
    reputationRegistry:
      fromEnv('REPUTATION_REGISTRY', (s) => address('REPUTATION_REGISTRY', s)) ??
      file?.erc8004.reputationRegistry,
    splitterFactory,
    splitterFactoryDeployBlock: file?.splitterFactoryDeployBlock,
    desiredTerms: {
      treasury: file?.treasury,
      taxBps: file?.taxBps,
      onboardingFee: file?.onboardingFee,
    },
    acceptedAssets,
    valueFloor: fromEnv('VALUE_FLOOR', parseValueFloor) ?? file?.valueFloor ?? [],
    score,
    maxChunksPerRequest,
    maxEnvelopesPerPurchase:
      envNumber('MAX_ENVELOPES_PER_PURCHASE') ??
      file?.envelopes.maxEnvelopesPerPurchase ??
      4 * maxChunksPerRequest,
    requestMaxAgeSeconds:
      envNumber('REQUEST_MAX_AGE_SECONDS') ?? file?.envelopes.requestMaxAgeSeconds ?? 300,
    logRangeMax: int('LOG_RANGE_MAX', 200),
    beeApiUrl: process.env.BEE_API_URL ?? 'http://localhost:1633',
    reviewBatch: {
      provisioning: file?.reviewBatch.provisioning ?? 'first_review',
      sizeMb: envPositive('REVIEW_BATCH_SIZE_MB') ?? file?.reviewBatch.sizeMb ?? 1,
      ttlDays: envPositive('REVIEW_BATCH_TTL_DAYS') ?? file?.reviewBatch.ttlDays ?? 30,
      retryAfterSeconds:
        envNumber('BATCH_RETRY_AFTER_SECONDS') ?? file?.reviewBatch.retryAfterSeconds ?? 60,
      topUp: file?.reviewBatch.topUp ?? {
        policy: 'none',
        thresholdDays: 14,
        extendDays: 30,
        checkHours: 24,
        rules: {},
      },
    },
    dbPath: process.env.DB_PATH ?? './data/marketplace.db',
    corsAllowedOrigins: list(process.env.CORS_ALLOWED_ORIGINS ?? '*'),
    indexer: {
      enabled: (process.env.INDEXER_ENABLED ?? 'true') !== 'false',
      startBlock: process.env.INDEXER_START_BLOCK ? int('INDEXER_START_BLOCK', 0) : undefined,
      confirmations: int('INDEXER_CONFIRMATIONS', 5),
      maxBlocksPerTick: int('INDEXER_MAX_BLOCKS_PER_TICK', 10 * int('LOG_RANGE_MAX', 200)),
      verifyBatch: int('INDEXER_VERIFY_BATCH', 20),
      maxAttempts: int('INDEXER_MAX_ATTEMPTS', 5),
      pollSeconds: int('INDEXER_POLL_SECONDS', 15),
    },
  };

  if (overridden.length > 0) {
    console.warn(
      `Deprecated: ${overridden.join(', ')} set in env. Marketplace settings belong in ` +
        `${path}; the env values override the file for now.`,
    );
  }
  return config;
}
