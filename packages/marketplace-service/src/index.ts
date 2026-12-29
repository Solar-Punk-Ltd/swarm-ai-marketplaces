import express from 'express';
import { Bee } from '@ethersphere/bee-js';
import { Contract, EventLog, JsonRpcProvider, getAddress, getBytes } from 'ethers';
import {
  AGENT_SPLITTER,
  IDENTITY_REGISTRY_ABI,
  RECENT_BLOCK_COUNT,
  SPLITTER_FACTORY_ABI,
  checkAgentSplitter,
  createERC8004Client,
  createPoPChainReader,
  decodeSplitterMetadata,
  findAnchoredPurchase,
  queryFilterChunked,
  verifyPoP,
  verifyReview,
  type ReviewMarketplaceConfig,
} from '@solarpunk/erc8004-adapter';
import { BatchTopUpJob } from './batch-topup.js';
import { BatchManager } from './batches.js';
import { loadConfig } from './config.js';
import { readOnlyCors } from './cors.js';
import { Store, type SplitterTerms } from './db.js';
import { envelopesHandler } from './envelopes.js';
import { IndexStore } from './index-store.js';
import { ReviewIndexer } from './indexer.js';
import { MarketplaceWatcher } from './marketplace-watcher.js';
import {
  reputationHandler,
  reviewFileHandler,
  reviewsHandler,
  sellerReputation,
} from './reputation.js';
import { configHandler, publicMarketplaceConfig, publicReviewConfig } from './reviews-config.js';

// Only decoded event logs carry args; a log the ABI can't decode is skipped.
function eventLogs(logs: Awaited<ReturnType<typeof queryFilterChunked>>): EventLog[] {
  return logs.filter((log): log is EventLog => log instanceof EventLog);
}

async function main(): Promise<void> {
  const config = loadConfig();

  const provider = new JsonRpcProvider(config.rpcUrl, Number(config.chainId));
  const archiveProvider = config.archiveRpcUrl
    ? new JsonRpcProvider(config.archiveRpcUrl, Number(config.chainId))
    : undefined;

  const erc8004 = createERC8004Client({
    provider,
    chain: config.erc8004Chain,
    contracts: {
      identityRegistry: config.identityRegistry,
      reputationRegistry: config.reputationRegistry,
    },
  });
  if (erc8004.reputation.networkChainId !== config.chainId) {
    throw new Error(
      `ERC8004_CHAIN "${config.erc8004Chain}" is chain ${erc8004.reputation.networkChainId}, NETWORK is ${config.network}`,
    );
  }

  const reviewConfig: ReviewMarketplaceConfig = {
    chainId: config.chainId,
    identityRegistry: getAddress(erc8004.identity.contractAddress),
    reputationRegistry: getAddress(erc8004.reputation.contractAddress),
    splitterFactory: config.splitterFactory,
    splitterTerms: [], // filled by the watcher below before the server starts
    acceptedAssets: config.acceptedAssets,
    valueFloor: config.valueFloor,
  };

  const bee = new Bee(config.beeApiUrl);
  const store = new Store(config.dbPath);
  const batches = new BatchManager(bee, store, config.reviewBatch);
  const reader = createPoPChainReader({
    provider,
    archiveProvider,
    identityRegistry: reviewConfig.identityRegistry,
  });

  const factory = new Contract(config.splitterFactory, SPLITTER_FACTORY_ABI, provider);
  const identity = new Contract(reviewConfig.identityRegistry, IDENTITY_REGISTRY_ABI, provider);
  const watcher = new MarketplaceWatcher(
    {
      store,
      latestBlock: () => provider.getBlockNumber(),
      factoryTerms: async (): Promise<SplitterTerms> => {
        const [treasury, taxBps] = await Promise.all([
          factory.treasury() as Promise<string>,
          factory.defaultTaxBps() as Promise<bigint>,
        ]);
        return { treasury: getAddress(treasury), taxBps: Number(taxBps) };
      },
      onboardingFee: async () => {
        let amount: bigint;
        try {
          amount = (await factory.onboardingFee()) as bigint;
        } catch {
          return null; // a factory deployed before the fee existed has no getter: no fee
        }
        if (amount === 0n) return null;
        const asset = getAddress((await factory.onboardingFeeToken()) as string);
        return { asset, amount };
      },
      splitterCreated: async (from, to) => {
        const logs = await queryFilterChunked(
          factory,
          factory.filters.SplitterCreated(),
          from,
          to,
          config.logRangeMax,
        );
        return eventLogs(logs).map((log) => ({
          treasury: getAddress(log.args.treasury as string),
          taxBps: Number(log.args.taxBps),
        }));
      },
      splitterLinks: async (from, to) => {
        const logs = await queryFilterChunked(
          identity,
          identity.filters.MetadataSet(null, AGENT_SPLITTER),
          from,
          to,
          config.logRangeMax,
        );
        return eventLogs(logs).map((log) => ({
          agentId: log.args.agentId as bigint,
          splitter: decodeSplitterMetadata(getBytes(log.args.metadataValue as string)),
          blockNumber: log.blockNumber,
        }));
      },
      checkSplitter: (agentId, splitter, payeesBlock) =>
        checkAgentSplitter({ agentId, splitter, payeesBlock }, reader, reviewConfig),
      provision: (agentId) => batches.usableBatch(agentId),
      onTerms: (terms) => {
        reviewConfig.splitterTerms = terms;
      },
      log: (message) => console.log(`[watcher] ${message}`),
    },
    {
      startBlock: config.splitterFactoryDeployBlock,
      confirmations: config.indexer.confirmations,
      maxBlocksPerTick: config.indexer.maxBlocksPerTick,
      provisioning: config.reviewBatch.provisioning,
      pollMs: config.indexer.pollSeconds * 1000,
    },
  );
  if (config.splitterFactoryDeployBlock === undefined) {
    console.warn(
      'splitterFactoryDeployBlock is not set in the marketplace config — only the factory terms ' +
        'seen from now on are accepted, so clones made under an earlier tax rate fail PoP.',
    );
  }
  // PoP must know every clone's terms before the first request: finish the scan first.
  await watcher.catchUp();
  const { treasury, taxBps } = config.desiredTerms;
  const live = watcher.factoryTerms!;
  if (
    (treasury !== undefined && getAddress(treasury) !== live.treasury) ||
    (taxBps !== undefined && taxBps !== live.taxBps)
  ) {
    console.warn(
      `The factory has ${live.treasury}@${live.taxBps}bps but the marketplace config asks for ` +
        `${treasury ?? live.treasury}@${taxBps ?? live.taxBps}bps. Run the contracts SyncTerms ` +
        'script with the factory owner key to apply it (it affects new clones only).',
    );
  }
  const desiredFee = config.desiredTerms.onboardingFee;
  const liveFee = watcher.onboardingFee;
  const feeText = (fee: { asset: string; amount: bigint } | null | undefined) =>
    fee ? `${fee.amount} of ${fee.asset}` : 'no fee';
  if (
    (desiredFee?.amount ?? 0n) !== (liveFee?.amount ?? 0n) ||
    (desiredFee && liveFee && getAddress(desiredFee.asset) !== liveFee.asset)
  ) {
    console.warn(
      `The factory charges ${feeText(liveFee)} for onboarding but the marketplace config asks for ` +
        `${feeText(desiredFee)}. Run the contracts SyncTerms script with the factory owner key to ` +
        'apply it (it affects new clones only).',
    );
  }
  watcher.start();

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  // Browser dashboards read these; the envelope endpoint stays server-to-server.
  const cors = readOnlyCors(config.corsAllowedOrigins);
  app.use('/v1/reviews/config', cors);
  app.use('/v1/marketplace/config', cors);
  app.use('/v1/sellers', cors);

  app.get(
    '/v1/reviews/config',
    configHandler(() => publicReviewConfig(reviewConfig, config)),
  );
  app.get(
    '/v1/marketplace/config',
    configHandler(() =>
      publicMarketplaceConfig(reviewConfig, config, watcher.factoryTerms!, watcher.onboardingFee),
    ),
  );
  app.post(
    '/v1/reviews/envelopes',
    envelopesHandler({
      config,
      store,
      batches,
      bee: { createEnvelope: (batchId, address) => bee.createEnvelope(batchId, address) },
      verifyPoP: (input) => verifyPoP(input, reader, reviewConfig),
      findAnchoredPurchase: (params) =>
        findAnchoredPurchase(
          { reputation: erc8004.reputation, bee, config: reviewConfig },
          { ...params, chunkSize: config.logRangeMax },
        ),
    }),
  );

  const indexStore = config.indexer.enabled ? new IndexStore(config.dbPath) : null;
  if (indexStore) {
    let startBlock = config.indexer.startBlock;
    if (startBlock === undefined && indexStore.getCheckpoint() === null) {
      startBlock = Math.max(0, (await provider.getBlockNumber()) - RECENT_BLOCK_COUNT);
      console.warn(
        `INDEXER_START_BLOCK is unset — indexing from block ${startBlock}. Reviews anchored earlier ` +
          'are not indexed, so buyer census checks will flag this indexer as incomplete. Set it to ' +
          'the ReputationRegistry deploy block for a complete index.',
      );
    }
    const reputation = erc8004.reputation;
    const indexer = new ReviewIndexer(
      {
        store: indexStore,
        latestBlock: () => provider.getBlockNumber(),
        getNewFeedbackEvents: (agentId, options) =>
          reputation.getNewFeedbackEvents(agentId, options),
        getFeedbackRevokedEvents: (agentId, options) =>
          reputation.getFeedbackRevokedEvents(agentId, options),
        getResponseAppendedEvents: (agentId, options) =>
          reputation.getResponseAppendedEvents(agentId, options),
        verifyReview: (entry) => verifyReview(entry, { bee, config: reviewConfig }),
        verifyPoP: (input) => verifyPoP(input, reader, reviewConfig),
        blockTimestamp: async (block) => (await provider.getBlock(block))?.timestamp ?? 0,
        log: (message) => console.log(`[indexer] ${message}`),
      },
      {
        startBlock: startBlock ?? 0,
        confirmations: config.indexer.confirmations,
        maxBlocksPerTick: config.indexer.maxBlocksPerTick,
        chunkSize: config.logRangeMax,
        verifyBatch: config.indexer.verifyBatch,
        maxAttempts: config.indexer.maxAttempts,
        pollMs: config.indexer.pollSeconds * 1000,
      },
    );
    app.get('/v1/sellers/:agentId/reputation', reputationHandler(indexStore, config.score));
    app.get('/v1/sellers/:agentId/reviews', reviewsHandler(indexStore, config.score));
    app.get(
      '/v1/sellers/:agentId/reviews/:clientAddress/:feedbackIndex/file',
      reviewFileHandler(indexStore),
    );
    indexer.start();
  }

  const { topUp } = config.reviewBatch;
  if (topUp.policy !== 'none') {
    const topUpJob = new BatchTopUpJob(
      {
        bee,
        store,
        reputation: indexStore
          ? (agentId) => sellerReputation(indexStore, agentId, config.score)
          : undefined,
        log: (message) => console.log(`[top-up] ${message}`),
      },
      topUp,
    );
    console.log(
      `Review batch top-ups: policy "${topUp.policy}", every ${topUp.checkHours}h, ` +
        `+${topUp.extendDays} days when under ${topUp.thresholdDays} days` +
        (topUp.policy === 'reputation' ? `, rules ${JSON.stringify(topUp.rules)}` : ''),
    );
    topUpJob.start();
  }

  app.listen(config.port, () => {
    console.log(`Marketplace service listening on port ${config.port}`);
    console.log(
      `Accepting splitters of factory ${reviewConfig.splitterFactory} with terms ` +
        reviewConfig.splitterTerms.map((t) => `${t.treasury}@${t.taxBps}bps`).join(', '),
    );
    if (!config.archiveRpcUrl) {
      console.warn(
        'ARCHIVE_RPC_URL is unset — PoP checks read past state from RPC_URL, which must then be an archive node.',
      );
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
