/**
 * Shared plumbing for the buyer review tools: the marketplace-service client, score scaling, and
 * the chain context (buyer wallet, ERC-8004 client, PoP reader). Review logic itself lives in
 * @solarpunk/erc8004-adapter — this file only wires it up.
 */
import {
  createERC8004Client,
  createPoPChainReader,
  type ERC8004Client,
  type PoPChainReader,
  type ProofOfPayment,
  type ReviewMarketplaceConfig,
  type WireEnvelope,
} from '@solarpunk/erc8004-adapter';
import { JsonRpcProvider, Wallet, getAddress, isAddress } from 'ethers';
import config from './config';
import { MARKETPLACE_TIMEOUT_MS } from './constants';
import { getBuyerStore, type BuyerStore } from './buyer-store';
import { getErrorMessage, getToolErrorResponse, type ToolResponse } from './utils';

/** A failure with a stable code (CLAUDE.md "Review tools spec" error lists). */
export class ReviewToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ReviewToolError';
  }
}

/** GET /v1/reviews/config, typed: this marketplace's terms. */
export interface MarketplaceTerms {
  review: ReviewMarketplaceConfig;
  score: { min: number; max: number; decimals: number };
  maxChunksPerRequest: number;
  maxEnvelopesPerPurchase: number;
  requestMaxAgeSeconds: number;
}

export interface ApiErrorBody {
  error: string;
  message: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

export interface EnvelopeRequestBody {
  agentId: string;
  proofOfPayment: unknown;
  chunkAddresses: string[];
  timestamp: number;
  signature: string;
}

export type EnvelopeResult =
  | { ok: true; batchId: string; envelopes: WireEnvelope[] }
  | { ok: false; status: number; error: ApiErrorBody };

export interface MarketplaceApi {
  getTerms(): Promise<MarketplaceTerms>;
  requestEnvelopes(body: EnvelopeRequestBody): Promise<EnvelopeResult>;
  /** The indexer's answer, or null when the marketplace runs no indexer (404). */
  getSellerReputation(agentId: string): Promise<Record<string, unknown> | null>;
}

export function marketplaceApi(baseUrl: string): MarketplaceApi {
  const base = baseUrl.replace(/\/+$/, '');
  const get = (path: string) =>
    fetch(`${base}${path}`, { signal: AbortSignal.timeout(MARKETPLACE_TIMEOUT_MS) });

  return {
    async getTerms() {
      const res = await get('/v1/reviews/config');
      if (!res.ok) throw new Error(`GET /v1/reviews/config → ${res.status}: ${await res.text()}`);
      return parseTerms(await res.json());
    },

    async requestEnvelopes(body) {
      const res = await fetch(`${base}/v1/reviews/envelopes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MARKETPLACE_TIMEOUT_MS),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) {
        return {
          ok: true,
          batchId: json.batchId as string,
          envelopes: json.envelopes as WireEnvelope[],
        };
      }
      return {
        ok: false,
        status: res.status,
        error: {
          error: typeof json.error === 'string' ? json.error : 'http_error',
          message: typeof json.message === 'string' ? json.message : `HTTP ${res.status}`,
          details: json.details as Record<string, unknown> | undefined,
          retryable: json.retryable as boolean | undefined,
        },
      };
    },

    async getSellerReputation(agentId) {
      const res = await get(`/v1/sellers/${agentId}/reputation`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`GET reputation → ${res.status}: ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    },
  };
}

export function parseTerms(json: unknown): MarketplaceTerms {
  const j = json as Record<string, unknown>;
  const terms = j.splitterTerms as { treasury: string; taxBps: number }[];
  const floor = j.valueFloor as { asset: string; amount: string }[];
  return {
    review: {
      chainId: BigInt(j.chainId as string),
      identityRegistry: getAddress(j.identityRegistry as string),
      reputationRegistry: getAddress(j.reputationRegistry as string),
      splitterFactory: getAddress(j.splitterFactory as string),
      splitterTerms: terms.map((t) => ({ treasury: getAddress(t.treasury), taxBps: t.taxBps })),
      acceptedAssets: (j.acceptedAssets as string[]).map((a) => getAddress(a)),
      valueFloor: floor.map((f) => ({ asset: getAddress(f.asset), amount: BigInt(f.amount) })),
    },
    score: j.score as MarketplaceTerms['score'],
    maxChunksPerRequest: j.maxChunksPerRequest as number,
    maxEnvelopesPerPurchase: j.maxEnvelopesPerPurchase as number,
    requestMaxAgeSeconds: j.requestMaxAgeSeconds as number,
  };
}

/**
 * Decimal score → fixed-point `value` at the marketplace's decimals. Rejects values outside the
 * marketplace's range (in score units) and values with more precision than it allows.
 */
export function toFixedPointScore(score: number, scale: MarketplaceTerms['score']): bigint {
  if (!Number.isFinite(score) || score < scale.min || score > scale.max) {
    throw new ReviewToolError(
      'score_out_of_range',
      `Score must be between ${scale.min} and ${scale.max}`,
      { scale },
    );
  }
  const factor = 10 ** scale.decimals;
  const fixed = Math.round(score * factor);
  if (Math.abs(fixed / factor - score) > 1e-9) {
    throw new ReviewToolError(
      'score_out_of_range',
      `Score allows at most ${scale.decimals} decimal place(s)`,
      { scale },
    );
  }
  return BigInt(fixed);
}

export interface ReadChain {
  provider: JsonRpcProvider;
  erc8004: ERC8004Client;
  // Read-only client on ARCHIVE_RPC_URL (else RPC_URL), for state at a past block (census).
  archive: ERC8004Client;
  reader: PoPChainReader;
}

export interface ReviewChain extends ReadChain {
  wallet: Wallet; // the buyer: paid, signs the review feed, sends giveFeedback
}

/** Read-only chain access for one marketplace, using the registries the marketplace reports. */
export function readChain(
  terms: MarketplaceTerms,
  signer?: (p: JsonRpcProvider) => Wallet,
): ReadChain & { wallet?: Wallet } {
  const chainId = Number(terms.review.chainId);
  const provider = new JsonRpcProvider(config.chain.rpcUrl, chainId, { staticNetwork: true });
  const archiveProvider = config.review.archiveRpcUrl
    ? new JsonRpcProvider(config.review.archiveRpcUrl, chainId, { staticNetwork: true })
    : undefined;
  const wallet = signer?.(provider);
  const contracts = {
    identityRegistry: terms.review.identityRegistry,
    reputationRegistry: terms.review.reputationRegistry,
  };
  const erc8004 = createERC8004Client({
    provider,
    signer: wallet,
    chain: config.chain.chain,
    contracts,
  });
  const archive = archiveProvider
    ? createERC8004Client({ provider: archiveProvider, chain: config.chain.chain, contracts })
    : erc8004;
  const reader = createPoPChainReader({
    provider,
    archiveProvider,
    identityRegistry: terms.review.identityRegistry,
  });
  return { provider, erc8004, archive, reader, wallet };
}

/** Chain access signing as the buyer (BUYER_WALLET_PK). */
export function reviewChain(terms: MarketplaceTerms): ReviewChain {
  const walletPk = config.payment.walletPrivateKey;
  if (!walletPk) {
    throw new ReviewToolError(
      'wallet_missing',
      'BUYER_WALLET_PK is not set (the buyer signs reviews).',
    );
  }
  const key = walletPk.startsWith('0x') ? walletPk : `0x${walletPk}`;
  const chain = readChain(terms, (provider) => new Wallet(key, provider));
  return { ...chain, wallet: chain.wallet as Wallet };
}

export function resolveMarketplace(url?: string): MarketplaceApi {
  const base = url || config.review.marketplaceServiceUrl;
  if (!base) {
    throw new ReviewToolError(
      'marketplace_missing',
      'Missing marketplace service: pass marketplaceServiceUrl or set MARKETPLACE_SERVICE_URL.',
    );
  }
  return marketplaceApi(base);
}

export function buyerStore(): BuyerStore {
  return getBuyerStore(config.review.buyerDbPath);
}

export async function loadTerms(api: MarketplaceApi): Promise<MarketplaceTerms> {
  try {
    return await api.getTerms();
  } catch (err) {
    throw new ReviewToolError(
      'marketplace_unavailable',
      `Could not load the marketplace's review config: ${getErrorMessage(err)}`,
    );
  }
}

/** ERC-8004's suggested 0–100 scale: the scale reported when the marketplace's is unknown. */
export const DEFAULT_SCORE_SCALE: MarketplaceTerms['score'] = { min: 0, max: 100, decimals: 0 };

/** What the chain-only fallback cannot check the way the marketplace would. */
export const CHAIN_ONLY_LIMITATIONS = [
  'marketplace config unavailable: registries from the ERC8004_CHAIN defaults, splitter factory from SPLITTER_FACTORY_ADDRESS',
  'value floor not checked (PoP rule 3 floor unknown)',
  'accepted tokens not checked: any token the signed PurchaseIntent names counts',
  "splitter terms: any genuine factory clone's own (treasury, taxBps) is accepted, as the marketplace accepts every clone's creation terms",
  "scale is the ERC-8004 default (0-100), not necessarily the marketplace's",
];

/**
 * Terms for get_seller_reputation when the marketplace service is unreachable (CLAUDE.md: "If
 * unreachable, compute directly from chain"). Registries come from the adapter's chain defaults
 * (or ERC8004_CHAIN), the factory from SPLITTER_FACTORY_ADDRESS — without one, PoP rule 2 cannot be
 * checked at all, so this fails with `indexer_unavailable`. Accepted splitter terms and tokens are
 * filled per review by `chainOnlyPoPConfig`; there is no value floor.
 */
export function chainOnlyTerms(reason: string): MarketplaceTerms {
  const unavailable = (why: string) =>
    new ReviewToolError(
      'indexer_unavailable',
      `Marketplace service unavailable (${reason}) and the chain fallback cannot run: ${why}`,
    );
  const factory = config.splitter.factoryAddress;
  if (!factory || !isAddress(factory)) {
    throw unavailable('SPLITTER_FACTORY_ADDRESS is not set (needed to check Proof-of-Purchase).');
  }
  let client: ERC8004Client;
  try {
    // Addresses only: building the client makes no RPC call.
    client = createERC8004Client({
      provider: new JsonRpcProvider(config.chain.rpcUrl),
      chain: config.chain.chain,
    });
  } catch (err) {
    throw unavailable(getErrorMessage(err));
  }
  return {
    review: {
      chainId: client.reputation.networkChainId,
      identityRegistry: getAddress(client.identity.contractAddress),
      reputationRegistry: getAddress(client.reputation.contractAddress),
      splitterFactory: getAddress(factory),
      splitterTerms: [],
      acceptedAssets: [],
      valueFloor: [],
    },
    score: DEFAULT_SCORE_SCALE,
    maxChunksPerRequest: 0,
    maxEnvelopesPerPurchase: 0,
    requestMaxAgeSeconds: 0,
  };
}

/**
 * Per-review PoP config for the chain-only fallback. The marketplace accepts the terms of every
 * clone its factory created (frozen at creation), so a clone's own terms are accepted here —
 * `checkAgentSplitter` still requires it to be the factory's genuine clone for this agent. The
 * accepted token is the one the buyer's signed intent names (the marketplace's list is unknown).
 */
export async function chainOnlyPoPConfig(
  base: ReviewMarketplaceConfig,
  pop: ProofOfPayment,
  reader: Pick<PoPChainReader, 'getSplitterInfo'>,
): Promise<ReviewMarketplaceConfig> {
  const info = isAddress(pop.toAddress) ? await reader.getSplitterInfo(pop.toAddress) : null;
  const asset = caip19Address(pop.purchaseIntent?.message?.payment?.asset);
  return {
    ...base,
    splitterTerms: info ? [{ treasury: getAddress(info.treasury), taxBps: info.taxBps }] : [],
    acceptedAssets: asset ? [asset] : [],
    valueFloor: [],
  };
}

/** "eip155:84532/erc20:0xabc…" (or a bare address) → checksummed address, else null. */
function caip19Address(asset: string | undefined): string | null {
  if (!asset) return null;
  const address = asset.slice(asset.lastIndexOf(':') + 1);
  return isAddress(address) ? getAddress(address) : null;
}

/** ethers marks a reverted call (e.g. ownerOf on a nonexistent token) with CALL_EXCEPTION. */
export function isCallException(err: unknown): boolean {
  return (err as { code?: string })?.code === 'CALL_EXCEPTION';
}

/** ethers marks a funding failure with code INSUFFICIENT_FUNDS. */
export function isInsufficientFunds(err: unknown): boolean {
  return (err as { code?: string })?.code === 'INSUFFICIENT_FUNDS';
}

/** MCP error response; review failures carry their stable code first. */
export function toolError(err: unknown): ToolResponse {
  if (err instanceof ReviewToolError) {
    const details = err.details ? ` ${JSON.stringify(err.details)}` : '';
    return getToolErrorResponse(`${err.code}: ${err.message}${details}`);
  }
  return getToolErrorResponse(getErrorMessage(err));
}
