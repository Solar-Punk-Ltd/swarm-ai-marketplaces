import {
  Interface,
  Wallet,
  ZeroAddress,
  hexlify,
  id,
  toBeHex,
  zeroPadValue,
  type Provider,
} from 'ethers';
import { IDENTITY_REGISTRY_ABI } from '../src/abis/IdentityRegistry';
import { AGENT_SPLITTER } from '../src/constants';
import { createPoPChainReader } from '../src/modules/reviews/pop';
import { encodeSplitterMetadata } from '../src/splitter-link';
import { IDENTITY_REGISTRY } from './fixtures';

const AGENT_ID = 42n;
const BLOCK = 1_000;
const TRANSFER_LOG_INDEX = 5;

const iface = new Interface(IDENTITY_REGISTRY_ABI);
const linkedBefore = Wallet.createRandom().address;
const owner = Wallet.createRandom().address;

/** A `MetadataSet(agentId, "agent_splitter", …)` log in block BLOCK; `splitter: null` unlinks. */
interface SameBlockLink {
  index: number;
  splitter: string | null;
}

interface CallRecord {
  name: string;
  blockTag: unknown;
}

/**
 * Minimal ethers runner: answers IdentityRegistry `eth_call`s from fixed state and serves the given
 * same-block `MetadataSet` logs. Records what was asked so tests can check block tags and filters.
 */
function fakeProvider(
  state: {
    linkBefore?: string | null;
    sameBlock?: SameBlockLink[];
    agentWallet?: string;
    minted?: boolean;
  } = {},
) {
  const calls: CallRecord[] = [];
  const logFilters: {
    address?: unknown;
    topics?: unknown;
    fromBlock?: unknown;
    toBlock?: unknown;
  }[] = [];

  const provider = {
    async call(tx: { data: string; blockTag?: unknown }) {
      const parsed = iface.parseTransaction({ data: tx.data });
      if (!parsed) throw new Error('unknown call');
      calls.push({ name: parsed.name, blockTag: tx.blockTag });
      switch (parsed.name) {
        case 'getMetadata': {
          const link = state.linkBefore === undefined ? linkedBefore : state.linkBefore;
          return iface.encodeFunctionResult('getMetadata', [
            link ? hexlify(encodeSplitterMetadata(link)) : '0x',
          ]);
        }
        case 'ownerOf':
          if (state.minted === false) throw new Error('ERC721NonexistentToken');
          return iface.encodeFunctionResult('ownerOf', [owner]);
        case 'getAgentWallet':
          return iface.encodeFunctionResult('getAgentWallet', [state.agentWallet ?? ZeroAddress]);
        default:
          throw new Error(`unexpected call ${parsed.name}`);
      }
    },
    async getLogs(filter: (typeof logFilters)[number]) {
      logFilters.push(filter);
      return (state.sameBlock ?? []).map((link) => {
        const { topics, data } = iface.encodeEventLog('MetadataSet', [
          AGENT_ID,
          AGENT_SPLITTER,
          AGENT_SPLITTER,
          link.splitter ? hexlify(encodeSplitterMetadata(link.splitter)) : '0x',
        ]);
        return {
          address: IDENTITY_REGISTRY,
          topics,
          data,
          index: link.index,
          blockNumber: BLOCK,
          blockHash: zeroPadValue('0x01', 32),
          transactionHash: zeroPadValue(toBeHex(link.index + 1), 32),
          transactionIndex: 0,
          removed: false,
        };
      });
    },
  } as Record<string, unknown>;
  provider.provider = provider;

  return { provider: provider as unknown as Provider, calls, logFilters };
}

function readerWith(state: Parameters<typeof fakeProvider>[0]) {
  const fake = fakeProvider(state);
  const reader = createPoPChainReader({
    provider: fake.provider,
    identityRegistry: IDENTITY_REGISTRY,
  });
  return { reader, ...fake };
}

describe('createPoPChainReader — getAgentSplitterAt', () => {
  it('returns the link as of block N − 1 when block N has no re-link', async () => {
    const { reader, calls, logFilters } = readerWith({ sameBlock: [] });

    await expect(reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX)).resolves.toBe(
      linkedBefore,
    );

    expect(calls).toEqual([{ name: 'getMetadata', blockTag: BLOCK - 1 }]);
    // One single-block query, filtered by agentId and the indexed key topic.
    expect(logFilters).toHaveLength(1);
    expect(logFilters[0]).toMatchObject({
      address: IDENTITY_REGISTRY,
      fromBlock: BLOCK,
      toBlock: BLOCK,
      topics: [
        iface.getEvent('MetadataSet')!.topicHash,
        zeroPadValue(toBeHex(AGENT_ID), 32),
        id(AGENT_SPLITTER),
      ],
    });
  });

  it('returns null when the agent had no link at N − 1 and none in block N', async () => {
    const { reader } = readerWith({ linkBefore: null });
    await expect(
      reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX),
    ).resolves.toBeNull();
  });

  it('applies a same-block re-link that lands before the settlement Transfer', async () => {
    const relinked = Wallet.createRandom().address;
    const { reader } = readerWith({ sameBlock: [{ index: 2, splitter: relinked }] });

    await expect(reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX)).resolves.toBe(
      relinked,
    );
  });

  it('applies a same-block unlink that lands before the settlement Transfer', async () => {
    const { reader } = readerWith({ sameBlock: [{ index: 2, splitter: null }] });
    await expect(
      reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX),
    ).resolves.toBeNull();
  });

  it('ignores a same-block re-link that lands after the settlement Transfer', async () => {
    const { reader } = readerWith({
      sameBlock: [{ index: TRANSFER_LOG_INDEX + 2, splitter: Wallet.createRandom().address }],
    });

    await expect(reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX)).resolves.toBe(
      linkedBefore,
    );
  });

  it('takes the last re-link before the Transfer when there are several (logs unsorted)', async () => {
    const first = Wallet.createRandom().address;
    const last = Wallet.createRandom().address;
    const after = Wallet.createRandom().address;
    const { reader } = readerWith({
      sameBlock: [
        { index: TRANSFER_LOG_INDEX + 1, splitter: after },
        { index: 3, splitter: last },
        { index: 1, splitter: first },
      ],
    });

    await expect(reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX)).resolves.toBe(
      last,
    );
  });

  it('reads state from the archive provider and logs from the regular provider', async () => {
    const relinked = Wallet.createRandom().address;
    const regular = fakeProvider({ sameBlock: [{ index: 1, splitter: relinked }] });
    const archive = fakeProvider({});
    const reader = createPoPChainReader({
      provider: regular.provider,
      archiveProvider: archive.provider,
      identityRegistry: IDENTITY_REGISTRY,
    });

    await expect(reader.getAgentSplitterAt(AGENT_ID, BLOCK, TRANSFER_LOG_INDEX)).resolves.toBe(
      relinked,
    );
    expect(archive.calls).toEqual([{ name: 'getMetadata', blockTag: BLOCK - 1 }]);
    expect(archive.logFilters).toHaveLength(0);
    expect(regular.calls).toHaveLength(0);
    expect(regular.logFilters).toHaveLength(1);
  });
});

describe('createPoPChainReader — getAgentPayees', () => {
  it('reads the NFT owner and agent wallet at the requested block (N − 1)', async () => {
    const agentWallet = Wallet.createRandom().address;
    const { reader, calls } = readerWith({ agentWallet });

    await expect(reader.getAgentPayees(AGENT_ID, BLOCK - 1)).resolves.toEqual({
      owner,
      agentWallet,
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        { name: 'ownerOf', blockTag: BLOCK - 1 },
        { name: 'getAgentWallet', blockTag: BLOCK - 1 },
      ]),
    );
    expect(calls).toHaveLength(2);
  });

  it('reports an unset agent wallet as null', async () => {
    const { reader } = readerWith({});
    await expect(reader.getAgentPayees(AGENT_ID, BLOCK - 1)).resolves.toEqual({
      owner,
      agentWallet: null,
    });
  });

  it('returns null when the agent was not minted yet at that block', async () => {
    const { reader } = readerWith({ minted: false });
    await expect(reader.getAgentPayees(AGENT_ID, BLOCK - 1)).resolves.toBeNull();
  });
});
