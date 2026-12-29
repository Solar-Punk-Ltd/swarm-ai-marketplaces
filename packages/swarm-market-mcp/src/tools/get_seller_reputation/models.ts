export interface GetSellerReputationArgs {
  agentId: string;
  // Commitment phase: check the indexer's answer against the chain (census + per-review checks).
  // Ignored when there is no indexer — the chain path always verifies what it scores.
  verify?: boolean;
  // Report on at most this many reviews (most recent first). Default: all in the scanned window.
  // With an indexer: only these (plus their reviewers' earlier reviews, which rule 4 depends on)
  // are fully checked. Without one: every review is checked, because the score is computed from
  // them; `sample` then only trims `reviews`. It never changes score or popValidCount.
  sample?: number;
  // First block of the NewFeedback scan (feedbackURI exists only in events). Default: the last
  // RECENT_BLOCK_COUNT blocks. Reviews before it are counted but not verified (`unscanned`).
  fromBlock?: number;
  // Indexer + marketplace terms; falls back to MARKETPLACE_SERVICE_URL. Unreachable → chain only
  // (needs SPLITTER_FACTORY_ADDRESS; see `limitations` in the result).
  marketplaceServiceUrl?: string;
}

export interface InvalidReview {
  feedbackIndex: string;
  clientAddress: string;
  reason: string;
}

export interface VerifiedReview {
  feedbackIndex: string;
  clientAddress: string;
  value: number;
  comment?: string;
  createdAt: string;
  itemId: string;
}

export interface SellerReputation {
  agentId: string;
  score: number | null; // average of PoP-valid reviews, on the marketplace's scale
  scale: { min: number; max: number; decimals: number };
  count: number; // anchored, non-revoked entries (census)
  popValidCount: number;
  lastReviewAt: string | null;
  checkpoint: { block: number; lastEvent: { block: number; txHash: string } | null };
  source: 'indexer' | 'chain';
  scannedFromBlock?: number;
  unscanned?: number; // live entries older than scannedFromBlock, not verified
  // Chain-only fallback (marketplace unreachable): checks that are weaker than the marketplace's.
  limitations?: string[];
  verification?: {
    censusComplete: boolean;
    checked: number;
    invalid: InvalidReview[];
    // NewFeedback + FeedbackRevoked events after checkpoint.block (indexer behind, not omission).
    newerEvents: number;
    upToDate: boolean;
  };
  reviews?: VerifiedReview[];
}
