import type { Lifecycle } from '@solarpunk/swarm-catalog';

export interface SetItemLifecycleArgs {
  // 64-char hex content reference of an item already in the catalog.
  itemId: string;
  // New lifecycle (§14.3): active → deprecated → retired.
  lifecycle: Lifecycle;
  // itemId of the replacement item (written as swarm-cat:supersededBy); must be in the catalog.
  supersededBy?: string;
  // Override the upload postage batch; falls back to POSTAGE_BATCH_ID env.
  postageBatchId?: string;
}
