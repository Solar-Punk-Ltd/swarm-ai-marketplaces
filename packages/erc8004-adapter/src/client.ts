import type { Signer, Provider } from 'ethers';
import { IdentityModule } from './modules/identity';
import { ReputationModule } from './modules/reputation';
import { AggregateModule } from './modules/aggregate';
import type { ERC8004Config } from './types';

interface ChainDefaults {
  identityRegistry: string;
  reputationRegistry: string;
  chainId: bigint;
  deployBlock: number;
}

// Contract addresses are set once deployed. Override via config.contracts if needed.
const CHAIN_DEFAULTS: Record<string, ChainDefaults> = {
  'base-sepolia': {
    identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputationRegistry: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    chainId: 84532n,
    deployBlock: 40400000, // block to start scanning from
  },
  base: {
    identityRegistry: '',
    reputationRegistry: '',
    chainId: 8453n,
    deployBlock: 0,
  },
  mainnet: {
    identityRegistry: '',
    reputationRegistry: '',
    chainId: 1n,
    deployBlock: 0,
  },
};

export interface ERC8004Client {
  identity: IdentityModule;
  reputation: ReputationModule;
  aggregate: AggregateModule;
}

/**
 * Builds the client synchronously. A `chain` missing from the pre-configured list works when
 * `contracts.identityRegistry`, `contracts.reputationRegistry` and `chainId` are all given; use
 * `createERC8004ClientFromProvider` to read the chain id from the provider instead.
 */
export function createERC8004Client(config: ERC8004Config): ERC8004Client {
  const defaults: ChainDefaults | undefined = CHAIN_DEFAULTS[config.chain];

  const identityAddress = config.contracts?.identityRegistry ?? defaults?.identityRegistry;
  const reputationAddress = config.contracts?.reputationRegistry ?? defaults?.reputationRegistry;

  if (!identityAddress) {
    throw new Error(
      `Identity registry address not configured for chain "${config.chain}". Pass it via config.contracts.identityRegistry.`,
    );
  }
  if (!reputationAddress) {
    throw new Error(
      `Reputation registry address not configured for chain "${config.chain}". Pass it via config.contracts.reputationRegistry.`,
    );
  }

  const configuredChainId = config.chainId === undefined ? undefined : BigInt(config.chainId);
  if (defaults && configuredChainId !== undefined && configuredChainId !== defaults.chainId) {
    throw new Error(
      `config.chainId ${configuredChainId} does not match chain "${config.chain}" (chain id ${defaults.chainId}).`,
    );
  }
  const chainId = configuredChainId ?? defaults?.chainId;
  if (chainId === undefined) {
    throw new Error(
      `Unknown chain "${config.chain}": pass config.chainId, or use createERC8004ClientFromProvider to read it from the provider.`,
    );
  }
  const deployBlock = config.deployBlock ?? defaults?.deployBlock ?? 0;

  const runner: Signer | Provider = config.signer ?? config.provider;

  const identity = new IdentityModule(identityAddress, runner, chainId, deployBlock);
  const reputation = new ReputationModule(reputationAddress, runner, chainId);
  const aggregate = new AggregateModule(reputation);

  return { identity, reputation, aggregate };
}

/**
 * Like `createERC8004Client`, but on a chain that is not pre-configured and has no
 * `config.chainId`, takes the chain id from `config.provider.getNetwork()`.
 */
export async function createERC8004ClientFromProvider(
  config: ERC8004Config,
): Promise<ERC8004Client> {
  if (config.chainId !== undefined || CHAIN_DEFAULTS[config.chain]) {
    return createERC8004Client(config);
  }
  const { chainId } = await config.provider.getNetwork();
  return createERC8004Client({ ...config, chainId });
}
