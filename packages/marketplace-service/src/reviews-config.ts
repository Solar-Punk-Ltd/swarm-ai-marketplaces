import type { RequestHandler } from 'express';
import type { ReviewMarketplaceConfig } from '@solarpunk/erc8004-adapter';
import type { ServiceConfig } from './config.js';
import type { SplitterTerms } from './db.js';
import type { OnboardingFee } from './marketplace-config.js';

/** The JSON body of GET /v1/reviews/config. Bigints are decimal strings. */
export interface PublicReviewConfig {
  chainId: string;
  identityRegistry: string;
  reputationRegistry: string;
  splitterFactory: string;
  splitterTerms: { treasury: string; taxBps: number }[];
  score: { min: number; max: number; decimals: number };
  valueFloor: { asset: string; amount: string }[];
  acceptedAssets: string[];
  maxChunksPerRequest: number;
  maxEnvelopesPerPurchase: number;
  requestMaxAgeSeconds: number;
}

export function publicReviewConfig(
  review: ReviewMarketplaceConfig,
  config: Pick<
    ServiceConfig,
    'score' | 'maxChunksPerRequest' | 'maxEnvelopesPerPurchase' | 'requestMaxAgeSeconds'
  >,
): PublicReviewConfig {
  return {
    chainId: review.chainId.toString(),
    identityRegistry: review.identityRegistry,
    reputationRegistry: review.reputationRegistry,
    splitterFactory: review.splitterFactory,
    splitterTerms: review.splitterTerms,
    score: config.score,
    valueFloor: review.valueFloor.map((f) => ({ asset: f.asset, amount: f.amount.toString() })),
    acceptedAssets: review.acceptedAssets,
    maxChunksPerRequest: config.maxChunksPerRequest,
    maxEnvelopesPerPurchase: config.maxEnvelopesPerPurchase,
    requestMaxAgeSeconds: config.requestMaxAgeSeconds,
  };
}

/** The JSON body of GET /v1/marketplace/config: every marketplace setting in effect. */
export interface PublicMarketplaceConfig {
  network: string;
  chainId: string;
  identityRegistry: string;
  reputationRegistry: string;
  splitterFactory: string;
  splitterFactoryDeployBlock: number | null;
  // What the factory gives new clones now; read from chain, the on-chain record of the tax.
  factoryTerms: SplitterTerms;
  // Every clone's terms that PoP accepts (factoryTerms plus earlier rates).
  splitterTerms: SplitterTerms[];
  // What a seller pays when their clone is created; read from chain. Null = no fee.
  onboardingFee: { asset: string; amount: string } | null;
  acceptedAssets: string[];
  valueFloor: { asset: string; amount: string }[];
  score: { min: number; max: number; decimals: number };
  envelopes: {
    maxChunksPerRequest: number;
    maxEnvelopesPerPurchase: number;
    requestMaxAgeSeconds: number;
  };
  reviewBatch: ServiceConfig['reviewBatch'];
}

export function publicMarketplaceConfig(
  review: ReviewMarketplaceConfig,
  config: ServiceConfig,
  factoryTerms: SplitterTerms,
  onboardingFee: OnboardingFee | null,
): PublicMarketplaceConfig {
  return {
    network: config.network,
    chainId: review.chainId.toString(),
    identityRegistry: review.identityRegistry,
    reputationRegistry: review.reputationRegistry,
    splitterFactory: review.splitterFactory,
    splitterFactoryDeployBlock: config.splitterFactoryDeployBlock ?? null,
    factoryTerms,
    splitterTerms: review.splitterTerms,
    onboardingFee: onboardingFee
      ? { asset: onboardingFee.asset, amount: onboardingFee.amount.toString() }
      : null,
    acceptedAssets: review.acceptedAssets,
    valueFloor: review.valueFloor.map((f) => ({ asset: f.asset, amount: f.amount.toString() })),
    score: config.score,
    envelopes: {
      maxChunksPerRequest: config.maxChunksPerRequest,
      maxEnvelopesPerPurchase: config.maxEnvelopesPerPurchase,
      requestMaxAgeSeconds: config.requestMaxAgeSeconds,
    },
    reviewBatch: config.reviewBatch,
  };
}

/**
 * Serves a config body built per request: the accepted splitter terms change while running (a
 * tax change on the factory shows up within one watcher tick).
 */
export function configHandler(body: () => unknown): RequestHandler {
  return (_req, res) => {
    res.json(body());
  };
}
