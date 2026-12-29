import express from 'express';
import { Bee } from '@ethersphere/bee-js';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { FacilitatorPool } from './facilitator.js';
import { purchaseHandler } from './purchase.js';
import { GrantCoordinator } from './grants.js';

const config = loadConfig();

const bee = new Bee(config.beeApiUrl);
const store = new Store(config.dbPath);
// Verify/settle use the facilitator advertised for the matched catalog entry (one client per URL).
const facilitators = new FacilitatorPool();
// One coordinator per process: it serializes ACT grants and orders state-feed writes per item.
// Assumes this is the only process granting for these items (see README "Concurrency").
const grants = new GrantCoordinator(bee, config);

const app = express();
app.use(express.json());

app.post(
  '/v1/items/:itemId/purchase',
  purchaseHandler({ bee, store, facilitators, config, grants }),
);

app.listen(config.port, () => {
  console.log(`x402 Swarm server listening on port ${config.port}`);
  if (config.splitterAddress) {
    console.log(`Settlement destination pinned to split contract ${config.splitterAddress}`);
  } else {
    console.warn(
      'SPLITTER_ADDRESS is unset — any advertised payTo will be accepted. Sales settled to a ' +
        'non-split destination are untaxed and earn no Proof-of-Purchase.',
    );
  }
});
