import { Wallet } from 'ethers';
import config from '../src/config';
import { factoryAddress, splitterContext } from '../src/splitter';

const FACTORY = Wallet.createRandom().address;
const SELLER = Wallet.createRandom().address;

function termsBody(splitterFactory: string) {
  return {
    chainId: '84532',
    identityRegistry: Wallet.createRandom().address,
    reputationRegistry: Wallet.createRandom().address,
    splitterFactory,
    splitterTerms: [],
    score: { min: 0, max: 100, decimals: 0 },
    valueFloor: [],
    acceptedAssets: [],
    maxChunksPerRequest: 16,
    maxEnvelopesPerPurchase: 64,
    requestMaxAgeSeconds: 300,
  };
}

describe('factoryAddress', () => {
  const saved = { splitter: { ...config.splitter }, review: { ...config.review } };
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    config.splitter.factoryAddress = undefined;
    config.splitter.sellerAddress = undefined;
    config.review.marketplaceServiceUrl = undefined;
  });
  afterAll(() => {
    Object.assign(config.splitter, saved.splitter);
    Object.assign(config.review, saved.review);
  });

  it('prefers SPLITTER_FACTORY_ADDRESS and never asks the service', async () => {
    config.splitter.factoryAddress = FACTORY.toLowerCase();
    config.review.marketplaceServiceUrl = 'http://marketplace.test';
    expect(await factoryAddress()).toBe(FACTORY);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is undefined when neither the env nor a marketplace service is configured', async () => {
    expect(await factoryAddress()).toBeUndefined();
  });

  it('falls back to the marketplace service, fetching once and retrying after a failure', async () => {
    config.review.marketplaceServiceUrl = 'http://marketplace.test/';
    fetchMock.mockResolvedValueOnce(new Response('down', { status: 503 }));
    await expect(factoryAddress()).rejects.toThrow('marketplace service');

    fetchMock.mockResolvedValueOnce(Response.json(termsBody(FACTORY)));
    expect(await factoryAddress()).toBe(FACTORY);
    expect(await factoryAddress()).toBe(FACTORY);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('http://marketplace.test/v1/reviews/config');
  });

  it('splitterContext needs a seller before it looks up the factory', async () => {
    config.review.marketplaceServiceUrl = 'http://marketplace.test';
    expect(await splitterContext()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    config.splitter.sellerAddress = SELLER;
    config.splitter.factoryAddress = FACTORY;
    expect(await splitterContext()).toEqual({ factory: FACTORY, seller: SELLER });
  });
});
