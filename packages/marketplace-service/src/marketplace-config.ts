import { existsSync, readFileSync } from 'node:fs';
import { getAddress, isAddress } from 'ethers';

export type BatchProvisioning = 'first_review' | 'registration';

/** One-time fee a seller pays when their splitter clone is created (base units of `asset`). */
export interface OnboardingFee {
  asset: string;
  amount: bigint;
}

/**
 * The marketplace's own settings, read from `marketplace.config.json` (see the repo-root
 * `marketplace.config.example.json`). One file per marketplace: the contracts deploy script reads
 * the tax terms from it and writes the factory address back, this service loads it and publishes
 * it at GET /v1/marketplace/config. Instance settings (ports, RPC URLs, paths) stay in env.
 */
export interface MarketplaceConfig {
  network: string; // CAIP-2, e.g. "eip155:84532"
  // Desired factory terms. The factory on-chain is the record; contracts' SyncTerms applies these.
  treasury?: string;
  taxBps?: number;
  factoryOwner?: string;
  // Desired seller onboarding fee; undefined = none. Also applied by the deploy script / SyncTerms.
  onboardingFee?: OnboardingFee;
  // Written by the contracts deploy script.
  splitterFactory?: string;
  splitterFactoryDeployBlock?: number;
  erc8004: { chain: string; identityRegistry?: string; reputationRegistry?: string };
  acceptedAssets: string[];
  valueFloor: { asset: string; amount: bigint }[];
  score: { min: number; max: number; decimals: number };
  envelopes: {
    maxChunksPerRequest: number;
    maxEnvelopesPerPurchase?: number;
    requestMaxAgeSeconds: number;
  };
  reviewBatch: {
    provisioning: BatchProvisioning;
    sizeMb: number;
    ttlDays: number;
    retryAfterSeconds: number;
  };
}

type Json = Record<string, unknown>;

/** Reads the file, or returns null when it does not exist. */
export function readMarketplaceConfig(path: string): MarketplaceConfig | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path}: not valid JSON (${err instanceof Error ? err.message : err})`);
  }
  return parseMarketplaceConfig(raw, path);
}

export function parseMarketplaceConfig(
  raw: unknown,
  source = 'marketplace config',
): MarketplaceConfig {
  const fail = (field: string, problem: string): never => {
    throw new Error(`${source}: ${field} ${problem}`);
  };
  const obj = (value: unknown, field: string): Json =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Json)
      : fail(field, 'must be an object');
  // Blank strings and nulls mean "not set" — the example file ships placeholders.
  const optAddress = (value: unknown, field: string): string | undefined => {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !isAddress(value)) return fail(field, 'must be an address');
    return getAddress(value);
  };
  const address = (value: unknown, field: string): string =>
    optAddress(value, field) ?? fail(field, 'is required');
  const optInt = (value: unknown, field: string, max = Number.MAX_SAFE_INTEGER) => {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
      return fail(field, `must be an integer between 0 and ${max}`);
    }
    return value;
  };
  const int = (value: unknown, field: string, fallback: number, max?: number): number =>
    optInt(value, field, max) ?? fallback;

  const root = obj(raw, 'root');

  const network = root.network ?? 'eip155:84532';
  if (typeof network !== 'string' || !/^eip155:[1-9][0-9]*$/.test(network)) {
    fail('network', 'must be a CAIP-2 id like "eip155:84532"');
  }

  const erc8004 = obj(root.erc8004 ?? {}, 'erc8004');
  const chain = erc8004.chain ?? 'base-sepolia';
  if (typeof chain !== 'string') fail('erc8004.chain', 'must be a string');

  if (!Array.isArray(root.acceptedAssets)) fail('acceptedAssets', 'must be an array of addresses');
  const acceptedAssets = (root.acceptedAssets as unknown[]).map((a, i) =>
    address(a, `acceptedAssets[${i}]`),
  );

  const floors = root.valueFloor ?? [];
  if (!Array.isArray(floors)) fail('valueFloor', 'must be an array');
  const valueFloor = (floors as unknown[]).map((entry, i) => {
    const f = obj(entry, `valueFloor[${i}]`);
    const amount = typeof f.amount === 'number' ? String(f.amount) : f.amount;
    if (typeof amount !== 'string' || !/^[0-9]+$/.test(amount)) {
      fail(`valueFloor[${i}].amount`, 'must be a base-unit integer (string)');
    }
    return { asset: address(f.asset, `valueFloor[${i}].asset`), amount: BigInt(amount as string) };
  });

  let onboardingFee: OnboardingFee | undefined;
  if (root.onboardingFee !== undefined && root.onboardingFee !== null) {
    const f = obj(root.onboardingFee, 'onboardingFee');
    const raw = typeof f.amount === 'number' ? String(f.amount) : (f.amount ?? '');
    if (typeof raw !== 'string' || !/^[0-9]*$/.test(raw)) {
      fail('onboardingFee.amount', 'must be a base-unit integer (string)');
    }
    const amount = BigInt((raw as string) || '0');
    // Blank or "0" = no fee; the example file ships that placeholder.
    if (amount > 0n) {
      onboardingFee = { asset: address(f.asset, 'onboardingFee.asset'), amount };
    }
  }

  const score = obj(root.score ?? {}, 'score');
  const parsedScore = {
    min: int(score.min, 'score.min', 0),
    max: int(score.max, 'score.max', 100),
    decimals: int(score.decimals, 'score.decimals', 0, 18),
  };
  if (parsedScore.min > parsedScore.max) fail('score.min', 'must not exceed score.max');

  const envelopes = obj(root.envelopes ?? {}, 'envelopes');
  const batch = obj(root.reviewBatch ?? {}, 'reviewBatch');
  const provisioning = batch.provisioning ?? 'first_review';
  if (provisioning !== 'first_review' && provisioning !== 'registration') {
    fail('reviewBatch.provisioning', 'must be "first_review" or "registration"');
  }

  return {
    network: network as string,
    treasury: optAddress(root.treasury, 'treasury'),
    taxBps: optInt(root.taxBps, 'taxBps', 10_000),
    factoryOwner: optAddress(root.factoryOwner, 'factoryOwner'),
    onboardingFee,
    splitterFactory: optAddress(root.splitterFactory, 'splitterFactory'),
    splitterFactoryDeployBlock: optInt(
      root.splitterFactoryDeployBlock,
      'splitterFactoryDeployBlock',
    ),
    erc8004: {
      chain: chain as string,
      identityRegistry: optAddress(erc8004.identityRegistry, 'erc8004.identityRegistry'),
      reputationRegistry: optAddress(erc8004.reputationRegistry, 'erc8004.reputationRegistry'),
    },
    acceptedAssets,
    valueFloor,
    score: parsedScore,
    envelopes: {
      maxChunksPerRequest: int(envelopes.maxChunksPerRequest, 'envelopes.maxChunksPerRequest', 16),
      maxEnvelopesPerPurchase: optInt(
        envelopes.maxEnvelopesPerPurchase,
        'envelopes.maxEnvelopesPerPurchase',
      ),
      requestMaxAgeSeconds: int(
        envelopes.requestMaxAgeSeconds,
        'envelopes.requestMaxAgeSeconds',
        300,
      ),
    },
    reviewBatch: {
      provisioning: provisioning as BatchProvisioning,
      sizeMb: int(batch.sizeMb, 'reviewBatch.sizeMb', 1),
      ttlDays: int(batch.ttlDays, 'reviewBatch.ttlDays', 30),
      retryAfterSeconds: int(batch.retryAfterSeconds, 'reviewBatch.retryAfterSeconds', 60),
    },
  };
}
