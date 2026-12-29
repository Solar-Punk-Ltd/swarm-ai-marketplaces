import { useCallback } from 'react';
import { parseEventLogs } from 'viem';
import type { Address, TransactionReceipt } from 'viem';
import {
  MAX_UINT256,
  SPLITTER_FACTORY_ABI,
  distributeAll,
  distributeForMany,
} from '@solarpunk/contracts';
import { useMarketplace } from '../context/MarketplaceContext';
import { useWallet } from '../context/WalletContext';
import { config } from '../config/env';
import { erc20Currencies } from '../config/currencies';
import { useTxLifecycle } from './useTxLifecycle';
import type { TxLifecycle } from './useTxLifecycle';

const NO_ROWS: ReadonlySet<string> = new Set();

/**
 * The clones the factory passed over, lower-cased. A clone that reverts is skipped rather than
 * propagated (SplitterFactory.sol:162-167), so a batch can half-succeed and the UI must say so.
 *
 * `writeContract` returns only a tx hash, so the `(swept, skipped)` return values are unreachable
 * that way — the receipt's `DistributeSkipped` logs are the accessible source. The event names the
 * clone and the token but carries no reason.
 */
function skippedFrom(receipt: TransactionReceipt): Set<string> {
  return new Set(
    parseEventLogs({
      abi: SPLITTER_FACTORY_ABI,
      eventName: 'DistributeSkipped',
      logs: receipt.logs,
    }).map((log) => log.args.splitter.toLowerCase()),
  );
}

export function useDistributeAll(): TxLifecycle & {
  distributeAllFunded: () => Promise<void>;
} {
  const lifecycle = useTxLifecycle();
  const { client, refresh, fundedSplitters, stale, registry, setBatchSweep } = useMarketplace();
  const { requireWalletClient } = useWallet();

  const distributeAllFunded = useCallback(async () => {
    const tokens = erc20Currencies(config.currencies);

    // Prefer the explicit set: we already polled `pending` for every clone, so we know exactly
    // which hold a balance and need not pay to walk the idle ones. Fall back to the full registry
    // walk only when that data cannot be trusted.
    const useExplicitSet = !stale && fundedSplitters.length > 0;
    const targets: Address[] = useExplicitSet
      ? [...fundedSplitters]
      : (registry?.sellers.map((seller) => seller.splitter) ?? []);
    const targetRows: ReadonlySet<string> = new Set(targets.map((s) => s.toLowerCase()));

    // A new batch replaces the last one's flags; skips accumulate across this batch's tokens.
    const skipped = new Map<string, string[]>();
    setBatchSweep({ pending: NO_ROWS, skipped: new Map() });

    try {
      // Each ERC-20 is its own transaction — both batch helpers take a single token, not an array.
      // With USDC as the only ERC-20 in the currency config, this loop runs exactly once.
      for (const token of tokens) {
        const outcome = await lifecycle.run(
          async () => {
            // Rows are pending while a transaction is in flight, not while the wallet asks.
            setBatchSweep((prev) => ({ ...prev, pending: NO_ROWS }));
            const wallet = requireWalletClient();
            return useExplicitSet
              ? distributeForMany(wallet, config.factory, targets, token.address)
              : distributeAll(wallet, config.factory, token.address, 0n, MAX_UINT256);
          },
          async (hash) => {
            setBatchSweep((prev) => ({ ...prev, pending: targetRows }));
            return client.waitForTransactionReceipt({ hash });
          },
          (receipt) => {
            const skippedNow = skippedFrom(receipt);
            for (const splitter of skippedNow) {
              skipped.set(splitter, [...(skipped.get(splitter) ?? []), token.symbol]);
            }
            setBatchSweep((prev) => ({ ...prev, skipped: new Map(skipped) }));
            const swept = Math.max(targets.length - skippedNow.size, 0);
            return skippedNow.size > 0
              ? `${token.symbol}: swept ${swept}, skipped ${skippedNow.size}`
              : `${token.symbol}: swept ${swept}`;
          },
        );

        // Stop the sequence on the first failure rather than prompting for the next signature.
        if (outcome.status === 'failed') break;
      }

      // Swept rows stay pending until their new balances are on screen.
      await refresh();
    } finally {
      setBatchSweep((prev) => ({ ...prev, pending: NO_ROWS }));
    }
  }, [
    lifecycle,
    client,
    refresh,
    requireWalletClient,
    fundedSplitters,
    stale,
    registry,
    setBatchSweep,
  ]);

  return { ...lifecycle, distributeAllFunded };
}
