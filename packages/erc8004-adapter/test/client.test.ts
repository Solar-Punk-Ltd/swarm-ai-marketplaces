import { JsonRpcProvider } from 'ethers';
import { createERC8004Client, createERC8004ClientFromProvider } from '../src/client';
import { IDENTITY_REGISTRY, REPUTATION_REGISTRY } from './fixtures';

const CUSTOM_IDENTITY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const CUSTOM_REPUTATION = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
const contracts = { identityRegistry: CUSTOM_IDENTITY, reputationRegistry: CUSTOM_REPUTATION };

function deployBlockOf(client: ReturnType<typeof createERC8004Client>): number {
  return (client.identity as unknown as { deployBlock: number }).deployBlock;
}

/** A provider that reports `chainId` without any RPC. */
function providerOn(chainId: bigint) {
  const provider = new JsonRpcProvider();
  const getNetwork = jest.fn().mockResolvedValue({ chainId });
  (provider as unknown as { getNetwork: jest.Mock }).getNetwork = getNetwork;
  return { provider, getNetwork };
}

describe('createERC8004Client', () => {
  it('keeps the base-sepolia defaults', () => {
    const client = createERC8004Client({ provider: new JsonRpcProvider(), chain: 'base-sepolia' });
    expect(client.identity.contractAddress).toBe(IDENTITY_REGISTRY);
    expect(client.reputation.contractAddress).toBe(REPUTATION_REGISTRY);
    expect(client.identity.networkChainId).toBe(84532n);
    expect(client.reputation.networkChainId).toBe(84532n);
    expect(deployBlockOf(client)).toBe(40400000);
  });

  it('lets a known chain override its contracts and deploy block', () => {
    const client = createERC8004Client({
      provider: new JsonRpcProvider(),
      chain: 'base-sepolia',
      contracts,
      deployBlock: 123,
    });
    expect(client.identity.contractAddress).toBe(CUSTOM_IDENTITY);
    expect(client.reputation.contractAddress).toBe(CUSTOM_REPUTATION);
    expect(client.identity.networkChainId).toBe(84532n);
    expect(deployBlockOf(client)).toBe(123);
  });

  it('rejects a chainId that contradicts a known chain', () => {
    expect(() =>
      createERC8004Client({ provider: new JsonRpcProvider(), chain: 'base-sepolia', chainId: 1 }),
    ).toThrow(/does not match chain "base-sepolia"/);
  });

  it('still requires addresses for known chains without deployed registries', () => {
    expect(() => createERC8004Client({ provider: new JsonRpcProvider(), chain: 'base' })).toThrow(
      /Identity registry address not configured for chain "base"/,
    );
  });

  it('accepts a custom chain with explicit contracts and chainId', () => {
    const client = createERC8004Client({
      provider: new JsonRpcProvider(),
      chain: 'hardhat',
      chainId: 31337,
      contracts,
    });
    expect(client.identity.contractAddress).toBe(CUSTOM_IDENTITY);
    expect(client.reputation.contractAddress).toBe(CUSTOM_REPUTATION);
    expect(client.identity.networkChainId).toBe(31337n);
    expect(client.reputation.networkChainId).toBe(31337n);
    expect(deployBlockOf(client)).toBe(0);
  });

  it('names the missing value on a custom chain', () => {
    const provider = new JsonRpcProvider();
    expect(() =>
      createERC8004Client({
        provider,
        chain: 'hardhat',
        chainId: 31337,
        contracts: { reputationRegistry: CUSTOM_REPUTATION },
      }),
    ).toThrow(/config\.contracts\.identityRegistry/);
    expect(() =>
      createERC8004Client({
        provider,
        chain: 'hardhat',
        chainId: 31337,
        contracts: { identityRegistry: CUSTOM_IDENTITY },
      }),
    ).toThrow(/config\.contracts\.reputationRegistry/);
    expect(() => createERC8004Client({ provider, chain: 'hardhat', contracts })).toThrow(
      /Unknown chain "hardhat": pass config\.chainId/,
    );
  });
});

describe('createERC8004ClientFromProvider', () => {
  it('reads the chain id from the provider on a custom chain', async () => {
    const { provider, getNetwork } = providerOn(31337n);
    const client = await createERC8004ClientFromProvider({ provider, chain: 'hardhat', contracts });
    expect(getNetwork).toHaveBeenCalledTimes(1);
    expect(client.identity.networkChainId).toBe(31337n);
    expect(client.reputation.networkChainId).toBe(31337n);
  });

  it('does not query the provider when the chain id is known', async () => {
    const { provider, getNetwork } = providerOn(31337n);
    const known = await createERC8004ClientFromProvider({ provider, chain: 'base-sepolia' });
    const explicit = await createERC8004ClientFromProvider({
      provider,
      chain: 'hardhat',
      chainId: 1337n,
      contracts,
    });
    expect(getNetwork).not.toHaveBeenCalled();
    expect(known.identity.networkChainId).toBe(84532n);
    expect(explicit.identity.networkChainId).toBe(1337n);
  });
});
