import type { Address } from 'viem';
import { useDistribute } from '../hooks/useDistribute';
import { useMarketplace } from '../context/MarketplaceContext';
import { useWallet } from '../context/WalletContext';
import { config } from '../config/env';
import TxNote from './TxNote';
import styles from './styles.module.css';

export interface DistributeButtonProps {
  splitter: Address;
  /** False when the clone holds nothing — `distribute` would no-op, so the button says so. */
  funded: boolean;
}

/**
 * Sweep one clone to its seller and the treasury.
 *
 * Gas is paid by the connected wallet, which on this dashboard is the marketplace operator. That
 * is deliberate: `distribute` is permissionless so a seller never needs to hold gas to receive
 * revenue, and never depends on the operator to reach their funds either.
 */
/** Why a funded clone cannot be swept from this browser right now. */
export function blockedReason(
  available: boolean,
  account: string | undefined,
  wrongChain: boolean,
): string {
  if (!available) return 'Needs a browser wallet to distribute';
  if (!account) return 'Connect a wallet to distribute';
  if (wrongChain) return 'Switch network to distribute';
  return '';
}

export default function DistributeButton({ splitter, funded }: DistributeButtonProps) {
  const { state, busy, distribute } = useDistribute(splitter);
  const { account, wrongChain, switchChain } = useWallet();
  const { batchSweep } = useMarketplace();

  const key = splitter.toLowerCase();
  // "Distribute all" is sweeping this clone right now; a second send would race it.
  const batchPending = batchSweep.pending.has(key);
  const skippedTokens = batchSweep.skipped.get(key);

  // Chain mismatch is a first-class state: offer the switch rather than a dead button.
  if (wrongChain && !busy && !batchPending) {
    return (
      <div className={styles.actionCell}>
        <button
          type="button"
          className={styles.button}
          onClick={() => void switchChain()}
          title={`Switch the wallet to ${config.chain.name} to distribute`}
        >
          Switch network
        </button>
        <TxNote state={state} />
      </div>
    );
  }

  const blocked = !account || wrongChain;
  const disabled = !funded || busy || blocked || batchPending;

  const title = !funded
    ? 'Nothing accrued — distribute would be a no-op'
    : !account
      ? 'Connect a wallet to distribute'
      : wrongChain
        ? 'Switch to the configured network first'
        : 'Sweep this splitter to its seller and the treasury';

  return (
    <div className={styles.actionCell}>
      <button
        type="button"
        className={styles.button}
        onClick={() => void distribute()}
        disabled={disabled}
        title={title}
      >
        {busy || batchPending ? 'Distributing…' : 'Distribute'}
      </button>
      {batchPending && state.status === 'idle' && (
        <span className={styles.txNote}>Pending in Distribute all</span>
      )}
      {skippedTokens && !batchPending && state.status === 'idle' && (
        <span
          className={`${styles.txNote} ${styles.txNoteError}`}
          title="The factory's DistributeSkipped event gives no reason: this clone's distribute reverted, or the address has no code. Distribute this row alone to see the revert."
        >
          Skipped by Distribute all ({skippedTokens.join(', ')})
        </span>
      )}
      <TxNote state={state} />
    </div>
  );
}
