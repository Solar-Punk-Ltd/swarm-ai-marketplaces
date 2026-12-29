import { parseChainId, loadConfig } from '../src/config.js';

describe('parseChainId', () => {
  it('extracts the numeric chain id from a CAIP-2 identifier', () => {
    expect(parseChainId('eip155:84532')).toBe(84532);
    expect(parseChainId('eip155:8453')).toBe(8453);
  });

  it('throws on a non-numeric chain segment', () => {
    expect(() => parseChainId('eip155:base')).toThrow(/Invalid CAIP-2/);
  });
});

describe('loadConfig', () => {
  const REQUIRED = {
    PURCHASE_INTENT_DOMAIN_CONTRACT: '0xcontract',
    POSTAGE_BATCH_ID: 'f'.repeat(64),
    CATALOG_FEED_OWNER: '0xowner',
    ITEM_STATE_FEED_PK: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  };

  let saved: NodeJS.ProcessEnv;
  beforeEach(() => {
    saved = { ...process.env };
    for (const k of Object.keys(REQUIRED)) delete process.env[k];
    delete process.env.NETWORK;
    delete process.env.PORT;
    delete process.env.DB_PATH;
  });
  afterEach(() => {
    process.env = saved;
  });

  it('applies defaults and derives chainId from NETWORK', () => {
    Object.assign(process.env, REQUIRED);
    const cfg = loadConfig();
    expect(cfg.port).toBe(3000);
    expect(cfg.network).toBe('eip155:84532');
    expect(cfg.chainId).toBe(84532);
    expect(cfg.facilitatorUrl).toBe('https://x402.org/facilitator');
    expect(cfg.dbPath).toBe('./data/store.db');
    expect(cfg.actGrantRetry).toEqual({ attempts: 5, baseDelayMs: 500, maxDelayMs: 8_000 });
    // Derived from ITEM_STATE_FEED_PK (Hardhat account #1).
    expect(cfg.itemStateFeedOwner).toBe('0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
  });

  it('throws when a required variable is missing', () => {
    Object.assign(process.env, REQUIRED);
    delete process.env.CATALOG_FEED_OWNER;
    expect(() => loadConfig()).toThrow(/CATALOG_FEED_OWNER/);
  });
});
