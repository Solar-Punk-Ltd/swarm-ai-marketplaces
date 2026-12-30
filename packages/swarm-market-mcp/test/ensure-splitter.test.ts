import { SPLITTER_FACTORY_ABI, ensureSplitter } from '@solarpunk/contracts';
import { Wallet } from 'ethers';
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  type Address,
  type PublicClient,
} from 'viem';

const addr = () => getAddress(Wallet.createRandom().address) as Address;
const FACTORY = addr();
const SELLER = addr();
const SPLITTER = addr();
const TREASURY = addr();
const FEE_TOKEN = addr();
const PAYER = addr();
const ZERO = '0x0000000000000000000000000000000000000000';
const NO_WAIT = { attempts: 5, delayMs: 0 };

function splitterCreatedLog(seller = SELLER) {
  return {
    address: FACTORY,
    topics: encodeEventTopics({
      abi: SPLITTER_FACTORY_ABI,
      eventName: 'SplitterCreated',
      args: { seller, splitter: SPLITTER },
    }),
    data: encodeAbiParameters([{ type: 'address' }, { type: 'uint16' }], [TREASURY, 500]),
  };
}

/**
 * A load-balanced RPC that lags: `splitterOf` and `allowance` keep answering the old state for
 * `staleReads` calls after the write, whatever the receipt says, and the clone's own getters
 * fail (no code yet) for `staleCloneReads` calls.
 */
function clients(
  opts: { fee?: bigint; staleReads?: number; staleCloneReads?: number; logs?: unknown[] } = {},
) {
  const fee = opts.fee ?? 0n;
  let stale = opts.staleReads ?? Number.MAX_SAFE_INTEGER;
  let staleClone = opts.staleCloneReads ?? 0;
  let written = false;
  const terms: Record<string, unknown> = { seller: SELLER, treasury: TREASURY, taxBps: 500 };
  const readContract = jest.fn(async ({ functionName }: { functionName: string }) => {
    if (functionName in terms) {
      if (staleClone-- > 0) throw new Error('returned no data ("0x")');
      return terms[functionName];
    }
    const fresh = written && stale-- <= 0;
    switch (functionName) {
      case 'splitterOf':
        return fresh ? SPLITTER : ZERO;
      case 'onboardingFee':
        return fee;
      case 'onboardingFeeToken':
        return FEE_TOKEN;
      case 'balanceOf':
        return fee;
      case 'allowance':
        return fresh ? fee : 0n;
      default:
        throw new Error(`unexpected read ${functionName}`);
    }
  });
  const publicClient = {
    readContract,
    waitForTransactionReceipt: jest.fn(async () => ({
      status: 'success',
      logs: opts.logs ?? [splitterCreatedLog()],
    })),
  } as unknown as PublicClient;
  const writeContract = jest.fn(async ({ functionName }: { functionName: string }) => {
    written = true;
    return (functionName === 'approve' ? `0x${'a'.repeat(64)}` : `0x${'c'.repeat(64)}`) as Address;
  });
  const walletClient = {
    account: { address: PAYER },
    chain: { id: 84532 },
    writeContract,
  } as unknown as Parameters<typeof ensureSplitter>[1];
  return { publicClient, walletClient, readContract, writeContract };
}

describe('ensureSplitter', () => {
  it('takes a new clone and its terms from the creation event, even while the RPC lags', async () => {
    const { publicClient, walletClient } = clients(); // splitterOf never catches up
    const result = await ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT);

    expect(result).toMatchObject({
      splitter: SPLITTER,
      deployed: true,
      txHash: `0x${'c'.repeat(64)}`,
      terms: { seller: SELLER, treasury: TREASURY, taxBps: 500 },
    });
  });

  it('waits for the approval to show before creating the clone', async () => {
    const { publicClient, walletClient, writeContract } = clients({
      fee: 1_000_000n,
      staleReads: 2,
    });
    const result = await ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT);

    expect(writeContract.mock.calls.map(([c]) => c.functionName)).toEqual([
      'approve',
      'createSplitter',
    ]);
    expect(result.feePaid).toMatchObject({ token: FEE_TOKEN, amount: 1_000_000n });
  });

  it('stops with a clear error when the approval never shows', async () => {
    const { publicClient, walletClient, writeContract } = clients({ fee: 1_000_000n });
    await expect(
      ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT),
    ).rejects.toThrow(/still reports an allowance of 0/);
    expect(writeContract).toHaveBeenCalledTimes(1); // no createSplitter that would revert
  });

  it('reads back a clone created by someone else first (no event), retrying while the RPC lags', async () => {
    const { publicClient, walletClient } = clients({
      logs: [],
      staleReads: 2,
      staleCloneReads: 4, // the first two terms attempts hit a node without the clone
    });
    const result = await ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT);
    expect(result).toMatchObject({
      splitter: SPLITTER,
      deployed: false,
      terms: { seller: SELLER, treasury: TREASURY, taxBps: 500 },
    });
  });

  it('surfaces the real error when the clone terms never become readable', async () => {
    const { publicClient, walletClient } = clients({
      logs: [],
      staleReads: 0,
      staleCloneReads: Number.MAX_SAFE_INTEGER,
    });
    await expect(
      ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT),
    ).rejects.toThrow(/returned no data/);
  });

  it('ignores a creation event for another seller', async () => {
    const { publicClient, walletClient } = clients({
      logs: [splitterCreatedLog(addr())],
      staleReads: 0,
    });
    const result = await ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT);
    expect(result).toMatchObject({ splitter: SPLITTER, deployed: false });
  });

  it('fails on a reverted transaction instead of reporting a clone', async () => {
    const { publicClient, walletClient } = clients();
    (publicClient.waitForTransactionReceipt as jest.Mock).mockResolvedValueOnce({
      status: 'reverted',
      logs: [],
    });
    await expect(
      ensureSplitter(publicClient, walletClient, FACTORY, SELLER, NO_WAIT),
    ).rejects.toThrow(/createSplitter reverted/);
  });
});
