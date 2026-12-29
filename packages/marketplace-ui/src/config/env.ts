/**
 * Parsed, validated environment. Read once at module load so a misconfiguration fails loudly at
 * boot rather than rendering an empty dashboard.
 *
 * Everything here is a Vite build-time var and public by definition — there is no secret in this
 * package.
 */
import { isAddress, getAddress } from 'viem';
import type { Address, Chain } from 'viem';
import { chainById, SUPPORTED_CHAIN_IDS } from './chain';
import { CURRENCIES } from './currencies';
import type { Currency } from './currencies';
import { DEFAULT_LOG_CHUNK_BLOCKS, IDENTITY_REGISTRIES } from './registry';

export interface AppConfig {
  /**
   * Treasury to show. Unset → the factory's own `treasury()`, which is what clones pay into; set it
   * only to watch a different address (the dashboard then warns about the mismatch).
   */
  treasury?: Address;
  factory: Address;
  chain: Chain;
  rpcUrl: string;
  refreshIntervalMs: number;
  currencies: Currency[];
  /**
   * Gateway used to resolve `bzz://` Agent Card URIs and the per-seller catalog link. Both are
   * fetched best-effort. A catalog only resolves on a node that holds it, so a local Bee
   * (`http://localhost:1633`) is usually the right value while developing.
   */
  swarmGateway: string;
  /**
   * Devcon demo page (`/claim-wallet`, alias `/devcon`). Off by default — they are demo scaffolding,
   * not product surface, so the nav item and both routes disappear when this is false.
   */
  showDemoFlow: boolean;
  /**
   * Base URL the claim page's share QR code points at. Undefined means `window.location.origin`, which is
   * only scannable when the dashboard is served over the network — a phone cannot resolve
   * localhost. Stored without a trailing slash.
   */
  demoFlowBaseUrl?: string;
  /**
   * agent-orchestration-api base URL (e.g. `http://192.168.1.20:8000`), which the Claim Wallet
   * page calls to have a buyer agent deployed for the visitor. Only read when the demo flow is on.
   *
   * Undefined leaves that page saying it is not configured — it must never block the dashboard,
   * and unlike the chain reads this is a service that may simply not be running.
   */
  devconApiUrl?: string;
  /**
   * marketplace-service base URL (e.g. `https://market.example`), whose indexer serves each
   * seller's reputation. Undefined hides reputation — like agent labels, it is supplementary and
   * must never block the dashboard. Stored without a trailing slash.
   */
  marketplaceServiceUrl?: string;
  /**
   * ERC-8004 Identity Registry, when one is known for this chain. Undefined disables agent
   * labelling — the link is supplementary and must never block the dashboard.
   */
  identityRegistry?: {
    address: Address;
    fromBlock: bigint;
    chunkBlocks: bigint;
  };
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
    this.name = 'ConfigError';
  }
}

const DEFAULT_CHAIN_ID = 84532;
/**
 * Not `https://sepolia.base.org`, which was the default until it was measured: it is fronted by
 * QuickNode with a 25-calls-per-second cap that counts each element of a JSON-RPC batch
 * separately, so every tick lost exactly the calls past 25 and the dashboard never refreshed.
 * Reads are aggregated through Multicall3 now and fit comfortably either way, but there is no
 * reason to default to the endpoint with the tightest cap.
 */
const DEFAULT_RPC_URL = 'https://base-sepolia-rpc.publicnode.com';
const DEFAULT_REFRESH_MS = 5000;
const DEFAULT_SWARM_GATEWAY = 'https://api.gateway.ethswarm.org';

function requireAddress(raw: string | undefined, name: string, problems: string[]): Address {
  if (!raw) {
    problems.push(`${name} is not set.`);
    return '0x';
  }
  if (!isAddress(raw)) {
    problems.push(`${name} is not a valid address: "${raw}"`);
    return '0x';
  }
  return getAddress(raw);
}

/** Accepts only "true"/"false" — a typo must fail loudly rather than silently read as off. */
function parseBool(raw: string | undefined, name: string, problems: string[]): boolean {
  if (raw === undefined || raw === '') return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  problems.push(`${name} must be "true" or "false" (got "${raw}").`);
  return false;
}

/**
 * A demo-flow URL. Only validated when the demo flow is on: a stale value left behind an off flag
 * must not stop the dashboard from booting.
 *
 * Trailing slashes are stripped because every caller appends its own path — the QR builder adds
 * `/claim-wallet` and the claim client adds `/devcon/...`, and a trailing slash would double it.
 */
function parseDemoUrl(
  raw: string | undefined,
  enabled: boolean,
  name: string,
  problems: string[],
): string | undefined {
  if (!raw || !enabled) return undefined;
  try {
    new URL(raw);
  } catch {
    problems.push(`${name} is not a valid URL: "${raw}"`);
    return undefined;
  }
  return raw.replace(/\/+$/, '');
}

/** Optional marketplace-service URL; a malformed one fails loudly rather than silently hiding data. */
function parseServiceUrl(raw: string | undefined, problems: string[]): string | undefined {
  if (!raw) return undefined;
  try {
    new URL(raw);
  } catch {
    problems.push(`VITE_MARKETPLACE_SERVICE_URL is not a valid URL: "${raw}"`);
    return undefined;
  }
  return raw.replace(/\/+$/, '');
}

/**
 * Identity Registry for agent labelling. Optional everywhere: an unset or unknown registry means
 * seller rows show no agent, which is a degraded view rather than a broken one.
 */
function parseRegistry(chainId: number, problems: string[]): AppConfig['identityRegistry'] {
  const env = import.meta.env;
  const known = IDENTITY_REGISTRIES[chainId];
  const raw = env.VITE_IDENTITY_REGISTRY_ADDRESS || known?.address;
  if (!raw) return undefined;

  if (!isAddress(raw)) {
    problems.push(`VITE_IDENTITY_REGISTRY_ADDRESS is not a valid address: "${raw}"`);
    return undefined;
  }

  const fromBlockRaw = env.VITE_IDENTITY_REGISTRY_FROM_BLOCK;
  const fromBlock = fromBlockRaw ? Number(fromBlockRaw) : (known?.deployBlock ?? 0);
  if (!Number.isInteger(fromBlock) || fromBlock < 0) {
    problems.push(`VITE_IDENTITY_REGISTRY_FROM_BLOCK must be a non-negative integer.`);
    return undefined;
  }

  const chunkRaw = env.VITE_LOG_CHUNK_BLOCKS;
  const chunkBlocks = chunkRaw ? Number(chunkRaw) : DEFAULT_LOG_CHUNK_BLOCKS;
  if (!Number.isInteger(chunkBlocks) || chunkBlocks < 1) {
    problems.push(`VITE_LOG_CHUNK_BLOCKS must be a positive integer.`);
    return undefined;
  }

  return {
    address: getAddress(raw),
    fromBlock: BigInt(fromBlock),
    chunkBlocks: BigInt(chunkBlocks),
  };
}

function parseConfig(): AppConfig {
  const problems: string[] = [];
  const env = import.meta.env;

  const treasury = env.VITE_TREASURY_ADDRESS
    ? requireAddress(env.VITE_TREASURY_ADDRESS, 'VITE_TREASURY_ADDRESS', problems)
    : undefined;
  const factory = requireAddress(
    env.VITE_SPLITTER_FACTORY_ADDRESS,
    'VITE_SPLITTER_FACTORY_ADDRESS',
    problems,
  );

  const chainId = env.VITE_CHAIN_ID ? Number(env.VITE_CHAIN_ID) : DEFAULT_CHAIN_ID;
  const chain = chainById(chainId);
  if (!chain) {
    problems.push(
      `VITE_CHAIN_ID ${env.VITE_CHAIN_ID} is not supported. Expected one of ${SUPPORTED_CHAIN_IDS.join(', ')}.`,
    );
  }

  const currencies = CURRENCIES[chainId];
  if (chain && !currencies) {
    problems.push(`No currency config for chain ${chainId}. Add one to src/config/currencies.ts.`);
  }

  const refreshRaw = env.VITE_REFRESH_INTERVAL_MS;
  const refreshIntervalMs = refreshRaw ? Number(refreshRaw) : DEFAULT_REFRESH_MS;
  if (!Number.isFinite(refreshIntervalMs) || refreshIntervalMs < 1000) {
    problems.push(
      `VITE_REFRESH_INTERVAL_MS must be a number >= 1000 (got "${refreshRaw}"). Faster polling will hit RPC rate limits.`,
    );
  }

  const showDemoFlow = parseBool(env.VITE_SHOW_DEMO_FLOW, 'VITE_SHOW_DEMO_FLOW', problems);
  const demoFlowBaseUrl = parseDemoUrl(
    env.VITE_DEMO_FLOW_BASE_URL,
    showDemoFlow,
    'VITE_DEMO_FLOW_BASE_URL',
    problems,
  );
  const devconApiUrl = parseDemoUrl(
    env.VITE_DEVCON_API_URL,
    showDemoFlow,
    'VITE_DEVCON_API_URL',
    problems,
  );

  const marketplaceServiceUrl = parseServiceUrl(env.VITE_MARKETPLACE_SERVICE_URL, problems);

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    treasury,
    factory,
    chain: chain!,
    rpcUrl: env.VITE_RPC_URL || DEFAULT_RPC_URL,
    refreshIntervalMs,
    currencies: currencies!,
    swarmGateway: env.VITE_SWARM_GATEWAY_URL || DEFAULT_SWARM_GATEWAY,
    showDemoFlow,
    demoFlowBaseUrl,
    devconApiUrl,
    marketplaceServiceUrl,
    identityRegistry: parseRegistry(chainId, problems),
  };
}

/** Throws ConfigError at import time; App renders the message instead of a blank page. */
export let config: AppConfig;
export let configError: ConfigError | undefined;

try {
  config = parseConfig();
} catch (err) {
  configError = err as ConfigError;
  config = undefined as unknown as AppConfig;
}
