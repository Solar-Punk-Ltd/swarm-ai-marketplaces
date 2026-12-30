import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { loadConfig, parseChainId, parseValueFloor } from '../src/config.js';
import { parseMarketplaceConfig } from '../src/marketplace-config.js';

const token = Wallet.createRandom().address;
const factory = Wallet.createRandom().address;
const treasury = Wallet.createRandom().address;

// Every marketplace value the old env layout carried; cleared so a developer's .env can't leak in.
const MARKETPLACE_ENV = [
  'NETWORK',
  'ERC8004_CHAIN',
  'IDENTITY_REGISTRY',
  'REPUTATION_REGISTRY',
  'SPLITTER_FACTORY_ADDRESS',
  'ACCEPTED_ASSETS',
  'VALUE_FLOOR',
  'SCORE_MIN',
  'SCORE_MAX',
  'SCORE_DECIMALS',
  'MAX_CHUNKS_PER_REQUEST',
  'MAX_ENVELOPES_PER_PURCHASE',
  'REQUEST_MAX_AGE_SECONDS',
  'REVIEW_BATCH_SIZE_MB',
  'REVIEW_BATCH_TTL_DAYS',
  'BATCH_RETRY_AFTER_SECONDS',
];

function writeConfig(body: unknown): string {
  const path = join(mkdtempSync(join(tmpdir(), 'mkt-')), 'marketplace.config.json');
  writeFileSync(path, JSON.stringify(body));
  return path;
}

const fileBody = {
  network: 'eip155:84532',
  treasury,
  taxBps: 500,
  factoryOwner: '',
  splitterFactory: factory,
  splitterFactoryDeployBlock: 1234,
  acceptedAssets: [token],
  valueFloor: [{ asset: token, amount: '1000' }],
  score: { min: 1, max: 5, decimals: 1 },
  envelopes: { maxChunksPerRequest: 8 },
  reviewBatch: { provisioning: 'registration', sizeMb: 2 },
};

describe('config parsing', () => {
  it('parses CAIP-2 networks', () => {
    expect(parseChainId('eip155:84532')).toBe(84532n);
    expect(() => parseChainId('84532')).toThrow();
  });

  it('parses value floors', () => {
    expect(parseValueFloor(`${token}:1000, ${factory}:5`)).toEqual([
      { asset: token, amount: 1000n },
      { asset: factory, amount: 5n },
    ]);
    expect(() => parseValueFloor(`${token}:1.5`)).toThrow('amount');
  });
});

describe('parseMarketplaceConfig', () => {
  it('reads the file and treats blank placeholders as unset', () => {
    const config = parseMarketplaceConfig({
      ...fileBody,
      splitterFactory: '',
      erc8004: { chain: 'base-sepolia', identityRegistry: '' },
    });
    expect(config.splitterFactory).toBeUndefined();
    expect(config.factoryOwner).toBeUndefined();
    expect(config.erc8004.identityRegistry).toBeUndefined();
    expect(config.taxBps).toBe(500);
    expect(config.valueFloor).toEqual([{ asset: token, amount: 1000n }]);
    expect(config.reviewBatch).toEqual({
      provisioning: 'registration',
      sizeMb: 2,
      ttlDays: 30,
      retryAfterSeconds: 60,
      topUp: { policy: 'none', thresholdDays: 14, extendDays: 30, checkHours: 24, rules: {} },
    });
  });

  it('reads the batch top-up policy', () => {
    const config = parseMarketplaceConfig({
      ...fileBody,
      reviewBatch: {
        topUp: {
          policy: 'reputation',
          thresholdDays: 7,
          rules: { minScore: 3.5, minPopValidCount: 2 },
        },
      },
    });
    expect(config.reviewBatch.topUp).toEqual({
      policy: 'reputation',
      thresholdDays: 7,
      extendDays: 30,
      checkHours: 24,
      rules: { minScore: 3.5, minPopValidCount: 2, activeWithinDays: undefined },
    });
    expect(
      parseMarketplaceConfig({ ...fileBody, reviewBatch: { topUp: { policy: 'all' } } }).reviewBatch
        .topUp.policy,
    ).toBe('all');
  });

  it('rejects a bad top-up policy', () => {
    const topUp = (value: unknown) => () =>
      parseMarketplaceConfig({ ...fileBody, reviewBatch: { topUp: value } });
    expect(topUp({ policy: 'some' })).toThrow('reviewBatch.topUp.policy');
    expect(topUp({ policy: 'reputation' })).toThrow('reviewBatch.topUp.rules');
    expect(topUp({ policy: 'all', extendDays: 0 })).toThrow('reviewBatch.topUp.extendDays');
    expect(topUp({ policy: 'reputation', rules: { minScore: 'high' } })).toThrow('minScore');
  });

  it('reads the onboarding fee; blank or "0" means none', () => {
    expect(parseMarketplaceConfig(fileBody).onboardingFee).toBeUndefined();
    expect(
      parseMarketplaceConfig({ ...fileBody, onboardingFee: { asset: '', amount: '0' } })
        .onboardingFee,
    ).toBeUndefined();
    expect(
      parseMarketplaceConfig({ ...fileBody, onboardingFee: { asset: '', amount: '' } })
        .onboardingFee,
    ).toBeUndefined();
    expect(
      parseMarketplaceConfig({ ...fileBody, onboardingFee: { asset: token, amount: '25000000' } })
        .onboardingFee,
    ).toEqual({ asset: token, amount: 25_000_000n });
  });

  it('rejects a fee without a token or with a non-integer amount', () => {
    expect(() =>
      parseMarketplaceConfig({ ...fileBody, onboardingFee: { asset: '', amount: '5' } }),
    ).toThrow('onboardingFee.asset');
    expect(() =>
      parseMarketplaceConfig({ ...fileBody, onboardingFee: { asset: token, amount: '1.5' } }),
    ).toThrow('onboardingFee.amount');
  });

  it('rejects bad values with the field name', () => {
    expect(() => parseMarketplaceConfig({ ...fileBody, taxBps: 20_000 })).toThrow('taxBps');
    expect(() => parseMarketplaceConfig({ ...fileBody, treasury: '0x12' })).toThrow('treasury');
    expect(() => parseMarketplaceConfig({ ...fileBody, acceptedAssets: 'x' })).toThrow(
      'acceptedAssets',
    );
    expect(() =>
      parseMarketplaceConfig({ ...fileBody, reviewBatch: { provisioning: 'onboarding' } }),
    ).toThrow('provisioning');
    expect(() => parseMarketplaceConfig({ ...fileBody, reviewBatch: { ttlDays: 0 } })).toThrow(
      'reviewBatch.ttlDays',
    );
    expect(() => parseMarketplaceConfig({ ...fileBody, reviewBatch: { sizeMb: 0 } })).toThrow(
      'reviewBatch.sizeMb',
    );
    expect(() => parseMarketplaceConfig({ ...fileBody, score: { min: 6, max: 5 } })).toThrow(
      'score.min',
    );
  });
});

describe('loadConfig', () => {
  const saved = { ...process.env };
  const env = (extra: Record<string, string>) => {
    process.env = { ...saved, ...extra };
    for (const key of MARKETPLACE_ENV) if (!(key in extra)) delete process.env[key];
  };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  const cwd = process.cwd();
  afterEach(() => {
    process.env = { ...saved };
    process.chdir(cwd);
    warn.mockRestore();
  });

  it('takes marketplace values from the file', () => {
    env({ MARKETPLACE_CONFIG: writeConfig(fileBody) });
    const config = loadConfig();
    expect(config.splitterFactory).toBe(factory);
    expect(config.splitterFactoryDeployBlock).toBe(1234);
    expect(config.desiredTerms).toEqual({ treasury, taxBps: 500 });
    expect(config.score).toEqual({ min: 1, max: 5, decimals: 1 });
    expect(config.maxEnvelopesPerPurchase).toBe(32); // 4 x maxChunksPerRequest
    expect(config.reviewBatch.provisioning).toBe('registration');
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets the deprecated env variables override the file, with a warning', () => {
    env({
      MARKETPLACE_CONFIG: writeConfig(fileBody),
      SCORE_MAX: '10',
      MAX_CHUNKS_PER_REQUEST: '4',
    });
    const config = loadConfig();
    expect(config.score.max).toBe(10);
    expect(config.maxEnvelopesPerPurchase).toBe(16);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SCORE_MAX, MAX_CHUNKS_PER_REQUEST'));
  });

  it('still runs from env alone when there is no file', () => {
    env({
      MARKETPLACE_CONFIG: '',
      SPLITTER_FACTORY_ADDRESS: factory,
      ACCEPTED_ASSETS: token,
    });
    process.chdir(mkdtempSync(join(tmpdir(), 'mkt-cwd-'))); // no default file in reach
    const config = loadConfig();
    expect(config.splitterFactory).toBe(factory);
    expect(config.splitterFactoryDeployBlock).toBeUndefined();
    expect(config.reviewBatch.provisioning).toBe('first_review');
    expect(config.reviewBatch.topUp.policy).toBe('none');
  });

  it('rejects a zero batch size or TTL from the deprecated env variables', () => {
    env({ MARKETPLACE_CONFIG: writeConfig(fileBody), REVIEW_BATCH_TTL_DAYS: '0' });
    expect(() => loadConfig()).toThrow('REVIEW_BATCH_TTL_DAYS must be at least 1');
    env({ MARKETPLACE_CONFIG: writeConfig(fileBody), REVIEW_BATCH_SIZE_MB: '0' });
    expect(() => loadConfig()).toThrow('REVIEW_BATCH_SIZE_MB must be at least 1');
  });

  it('requires the factory and accepted assets — no marketplace value has a default', () => {
    env({ MARKETPLACE_CONFIG: writeConfig({ ...fileBody, splitterFactory: '' }) });
    expect(() => loadConfig()).toThrow('splitterFactory');

    env({ MARKETPLACE_CONFIG: writeConfig({ ...fileBody, acceptedAssets: [] }) });
    expect(() => loadConfig()).toThrow('acceptedAssets');
  });

  it('fails when MARKETPLACE_CONFIG names a missing file', () => {
    env({ MARKETPLACE_CONFIG: join(tmpdir(), 'does-not-exist.json') });
    expect(() => loadConfig()).toThrow('MARKETPLACE_CONFIG');
  });
});
