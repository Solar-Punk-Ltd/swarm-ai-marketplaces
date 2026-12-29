import { useMemo, useState } from 'react';
import { useMarketplace } from '../context/MarketplaceContext';
import { config } from '../config/env';
import { erc20Currencies } from '../config/currencies';
import { formatTaxBps } from '../lib/format';
import { isFunded, totalPending } from '../lib/reads';
import type { SellerRecord } from '../lib/reads';
import AddressLink from './AddressLink';
import AgentBadge from './AgentBadge';
import CatalogLink from './CatalogLink';
import Balance, { Skeleton, formatAmount } from './Balance';
import DistributeButton from './DistributeButton';
import HistoryTable from './HistoryTable';
import AgentFace from './AgentFace';
import RoleTip from './RoleTip';
import ReputationBadge from './ReputationBadge';
import SellerReviews from './SellerReviews';
import { formatScore } from '../lib/reputation';
import styles from './styles.module.css';

/**
 * One seller, in one line: who it is, what it has earned that is waiting to be paid out, and the
 * button that pays it out. Everything an operator needs only when investigating — the addresses,
 * the seller's own wallet, the frozen tax rate, the split and the row's activity — sits behind
 * "Details", laid out as the decks' ledger: dotted key/value rows.
 */
export default function SellerRow({ record }: { record: SellerRecord }) {
  const { balances, history, agentLinks, reputations, batchSweep } = useMarketplace();
  const [open, setOpen] = useState(false);

  // Filtered from the single global sweep — a row must never fetch its own logs.
  const rowHistory = useMemo(
    () => history.entries.filter((e) => e.splitter.toLowerCase() === record.splitter.toLowerCase()),
    [history.entries, record.splitter],
  );

  const sellerBalances = balances?.sellers[record.seller];
  const pendingMap = balances?.splitters[record.splitter];
  const funded = isFunded(pendingMap);
  const link = agentLinks.bySplitter.get(record.splitter.toLowerCase());
  const linked = link !== undefined;
  const repEntry =
    link?.status === 'verified' ? reputations.get(link.agentId.toString()) : undefined;
  const reputation = repEntry?.state === 'ok' ? repEntry.reputation : undefined;
  // A clone the last batch passed over must not look like one it never touched.
  const skippedByBatch = batchSweep.skipped.has(record.splitter.toLowerCase());

  // ERC-20 only. RevenueSplitter has no receive(), so a clone's ETH balance is structurally zero
  // and rendering it here would read as a bug.
  const tokens = erc20Currencies(config.currencies);

  return (
    <div className={`${styles.sellerCard} ${skippedByBatch ? styles.sellerCardSkipped : ''}`}>
      <div className={styles.sellerTop}>
        <div className={styles.splitterFacts}>
          {/* The agent's own avatar when its card has one that loads, its stall otherwise —
              dimmed when no agent has claimed this splitter. */}
          <RoleTip label={linked ? 'Seller agent' : 'Seller · no agent linked'}>
            <AgentFace link={link} size={40} muted={!linked} />
          </RoleTip>
          <AgentBadge splitter={record.splitter} seller={record.seller} />
          <ReputationBadge link={link} />
          <CatalogLink splitter={record.splitter} />
          {/* With no agent to name it, the seller's address is the only identity the row has. */}
          {!linked && <AddressLink address={record.seller} label="Seller" />}
        </div>

        <div className={styles.sellerEarned}>
          {tokens.map((currency) => {
            const split = pendingMap?.[currency.symbol];
            return (
              <div key={currency.symbol} className={styles.sellerEarnedValue}>
                <div className={styles.balanceLabel}>To distribute</div>
                <div className={`${styles.accrued} ${funded ? styles.accruedLive : ''}`}>
                  {split === undefined ? (
                    <Skeleton />
                  ) : (
                    <>
                      {formatAmount(totalPending(split), currency)}
                      <span className={styles.inlineBalanceUnit}>{currency.symbol}</span>
                    </>
                  )}
                </div>
              </div>
            );
          })}
          <DistributeButton splitter={record.splitter} funded={funded} />
        </div>
      </div>

      <button
        type="button"
        className={styles.historyToggle}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {open ? '▾' : '▸'} details
        <span className={styles.historyCount}>
          {rowHistory.length} event{rowHistory.length === 1 ? '' : 's'}
        </span>
      </button>

      {open && (
        <div className={styles.sellerDetails}>
          <dl className={styles.ledger}>
            {linked && (
              <div className={styles.ledgerRow}>
                <dt>Seller</dt>
                <dd>
                  <AddressLink address={record.seller} />
                </dd>
              </div>
            )}
            <div className={styles.ledgerRow}>
              <dt title="The seller's own wallet. Not marketplace revenue.">Seller wallet</dt>
              <dd className={styles.inlineBalances}>
                {config.currencies.map((currency) => (
                  <Balance
                    key={currency.symbol}
                    amount={sellerBalances?.[currency.symbol]}
                    currency={currency}
                  />
                ))}
              </dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt title="The contract every sale is paid into. It splits revenue between seller and treasury.">
                Splitter contract
              </dt>
              <dd>
                <AddressLink address={record.splitter} />
              </dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt title="Share of every sale forwarded to the marketplace treasury. Frozen when the splitter was created.">
                Marketplace tax
              </dt>
              <dd>{formatTaxBps(record.taxBps)}</dd>
            </div>
            {tokens.map((currency) => {
              const split = pendingMap?.[currency.symbol];
              if (split === undefined) return null;
              return (
                <div key={currency.symbol} className={styles.ledgerRow}>
                  <dt>Distribution would pay</dt>
                  <dd>
                    {formatAmount(split.sellerAmount, currency)} seller ·{' '}
                    {formatAmount(split.treasuryAmount, currency)} treasury
                  </dd>
                </div>
              );
            })}
            {reputation && (
              <>
                <div className={styles.ledgerRow}>
                  <dt title="Average of the reviews that count: anchored on-chain, backed by a valid Proof-of-Purchase, one per purchase.">
                    Reputation
                  </dt>
                  <dd>
                    {reputation.score === null
                      ? '—'
                      : `${formatScore(reputation.score, reputation.scale)} of ${reputation.scale.min}–${reputation.scale.max}`}
                  </dd>
                </div>
                <div className={styles.ledgerRow}>
                  <dt title="Reviews anchored on-chain and not revoked, how many of them count, and how many are still being verified.">
                    Reviews
                  </dt>
                  <dd>
                    {reputation.popValidCount} counted of {reputation.count} anchored
                    {reputation.pendingCount > 0 ? ` · ${reputation.pendingCount} verifying` : ''}
                  </dd>
                </div>
                {reputation.recency && (
                  <div className={styles.ledgerRow}>
                    <dt>Last review</dt>
                    <dd>{new Date(reputation.recency).toLocaleString()}</dd>
                  </div>
                )}
                {reputation.responseCount > 0 && (
                  <div className={styles.ledgerRow}>
                    <dt title="Replies the seller appended to reviews (ERC-8004 appendResponse).">
                      Seller responses
                    </dt>
                    <dd>{reputation.responseCount}</dd>
                  </div>
                )}
                <div className={styles.ledgerRow}>
                  <dt title="The reputation indexer is a cache; buyer agents verify it against the chain before paying.">
                    Indexed through block
                  </dt>
                  <dd>{reputation.checkpoint.block.toLocaleString()}</dd>
                </div>
              </>
            )}
          </dl>

          {reputation && link && (
            <SellerReviews agentId={link.agentId.toString()} reputation={reputation} />
          )}

          <HistoryTable
            entries={rowHistory}
            showSeller={false}
            initial={5}
            emptyLabel="No activity for this seller in the scanned window."
          />
        </div>
      )}
    </div>
  );
}
