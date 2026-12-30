import { existsSync, readFileSync } from 'node:fs';
import { getAddress, isAddress } from 'ethers';

export type BatchProvisioning = 'first_review' | 'registration';

/** Which seller review batches are extended before expiry: none, all, or those meeting `rules`. */
export type TopUpPolicy = 'none' | 'all' | 'reputation';

/** Automatic extension of seller review batches, paid from the Bee node wallet (xBZZ). */
export interface BatchTopUp {
  policy: TopUpPolicy;
  thresholdDays: number; // extend when the remaining TTL drops below this
  extendDays: number; // added to the TTL per top-up
  checkHours: number; // how often the batches are checked
  // "reputation" only: a batch is extended when every rule that is set holds.
  rules: { minScore?: number; minPopValidCount?: number; activeWithinDays?: number };
}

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
    topUp: BatchTopUp;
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

  const topUp = obj(batch.topUp ?? {}, 'reviewBatch.topUp');
  const policy = topUp.policy ?? 'none';
  if (policy !== 'none' && policy !== 'all' && policy !== 'reputation') {
    fail('reviewBatch.topUp.policy', 'must be "none", "all" or "reputation"');
  }
  const positive = (value: unknown, field: string, fallback: number): number => {
    const n = int(value, field, fallback);
    return n > 0 ? n : fail(field, 'must be at least 1');
  };
  const rules = obj(topUp.rules ?? {}, 'reviewBatch.topUp.rules');
  const minScore = rules.minScore;
  if (minScore !== undefined && (typeof minScore !== 'number' || !Number.isFinite(minScore))) {
    fail('reviewBatch.topUp.rules.minScore', 'must be a number on the score scale');
  }
  const parsedRules = {
    minScore: minScore as number | undefined,
    minPopValidCount: optInt(rules.minPopValidCount, 'reviewBatch.topUp.rules.minPopValidCount'),
    activeWithinDays: optInt(rules.activeWithinDays, 'reviewBatch.topUp.rules.activeWithinDays'),
  };
  if (policy === 'reputation' && Object.values(parsedRules).every((v) => v === undefined)) {
    fail('reviewBatch.topUp.rules', 'needs at least one rule for the "reputation" policy');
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
      sizeMb: positive(batch.sizeMb, 'reviewBatch.sizeMb', 1),
      ttlDays: positive(batch.ttlDays, 'reviewBatch.ttlDays', 30),
      retryAfterSeconds: int(batch.retryAfterSeconds, 'reviewBatch.retryAfterSeconds', 60),
      topUp: {
        policy: policy as TopUpPolicy,
        thresholdDays: positive(topUp.thresholdDays, 'reviewBatch.topUp.thresholdDays', 14),
        extendDays: positive(topUp.extendDays, 'reviewBatch.topUp.extendDays', 30),
        checkHours: positive(topUp.checkHours, 'reviewBatch.topUp.checkHours', 24),
        rules: parsedRules,
      },
    },
  };
}
