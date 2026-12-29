import { PurchaseError } from '../src/errors.js';

// Mock the internal pipeline so the handler test exercises orchestration only.
jest.mock('../src/catalog.js', () => ({ lookupItem: jest.fn() }));
jest.mock('../src/intent.js', () => ({
  decodeXPayment: jest.fn(),
  verifyPurchaseIntent: jest.fn(),
}));
jest.mock('../src/act.js', () => ({ grantActAccess: jest.fn() }));
jest.mock('@solarpunk/swarm-catalog', () => ({
  writeItemState: jest.fn().mockResolvedValue('stateref'),
}));

import { lookupItem } from '../src/catalog.js';
import { decodeXPayment, verifyPurchaseIntent } from '../src/intent.js';
import { grantActAccess } from '../src/act.js';
import { writeItemState } from '@solarpunk/swarm-catalog';
import { purchaseHandler } from '../src/purchase.js';

const lookupItemMock = lookupItem as jest.Mock;
const decodeXPaymentMock = decodeXPayment as jest.Mock;
const verifyMock = verifyPurchaseIntent as jest.Mock;
const grantMock = grantActAccess as jest.Mock;
const writeStateMock = writeItemState as jest.Mock;

const ITEM = 'a'.repeat(64);
const CONFIG = {
  catalogFeedOwner: '0xowner',
  chainId: 84532,
  purchaseIntentDomainContract: '0xcontract',
  facilitatorUrl: 'https://fac.example',
  postageBatchId: 'f'.repeat(64),
  itemStateFeedPk: '0xpk',
};

const LOOKUP = {
  itemId: ITEM,
  description: 'An item',
  payments: [
    {
      scheme: 'exact',
      chainId: 'eip155:84532',
      asset: 'eip155:84532/erc20:0xUSDC',
      amount: '5000000',
      payTo: '0xPayTo',
    },
  ],
  state: {
    itemId: ITEM,
    actHistoryRef: 'old-hist',
    granteeRef: 'old-grantee',
    lifecycle: 'active',
    dateModified: 'x',
  },
};

// The grantor public key is read from the publisher's Bee node when building the ActGrantResult.
const BEE = {
  getNodeAddresses: jest.fn().mockResolvedValue({ publicKey: { toHex: () => 'ab'.repeat(64) } }),
};

function fakeReqRes(header?: string, body?: unknown) {
  const req = {
    params: { itemId: ITEM },
    body,
    header: (_: string) => header,
    protocol: 'https',
    get: (_: string) => 'pub.example',
    originalUrl: `/v1/items/${ITEM}/purchase`,
  };
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return { req, res };
}

function makeStore() {
  return {
    isNonceUsed: jest.fn().mockReturnValue(false),
    recordNonce: jest.fn(),
    recordPurchase: jest.fn(),
  };
}

// Every facilitator URL resolves to the same mock; tests inspect `facilitators.get` for the URL.
function deps(facilitator: unknown, store: unknown, configOverride?: Record<string, unknown>) {
  const facilitators = { get: jest.fn(() => facilitator) };
  return { bee: BEE, store, facilitators, config: { ...CONFIG, ...configOverride } } as never;
}

beforeEach(() => {
  jest.clearAllMocks();
  writeStateMock.mockResolvedValue('stateref');
});

describe('purchaseHandler — catalog prerequisite', () => {
  it('returns the ApiError when the item is not found, before any payment branch', async () => {
    lookupItemMock.mockRejectedValue(new PurchaseError('item_not_found', 'gone'));
    const { req, res } = fakeReqRes(undefined);
    const handler = purchaseHandler(deps({}, makeStore()));

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ error: 'item_not_found', retryable: false });
    expect(decodeXPaymentMock).not.toHaveBeenCalled();
  });
});

describe('purchaseHandler — phase 1 (no X-Payment)', () => {
  it('returns a 402 challenge with the EIP-712 domain in extra', async () => {
    lookupItemMock.mockResolvedValue(LOOKUP);
    const { req, res } = fakeReqRes(undefined);
    const handler = purchaseHandler(deps({}, makeStore()));

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(402);
    const body = res.body as { x402Version: number; accepts: Array<Record<string, unknown>> };
    expect(body.x402Version).toBe(1);
    const accept = body.accepts[0] as { extra: { purchaseIntentDomain: Record<string, unknown> } };
    expect(accept.extra.purchaseIntentDomain).toEqual({
      name: 'Swarm AI Data Exchange',
      version: '1',
      chainId: 84532,
      verifyingContract: '0xcontract',
    });
  });
});

describe('purchaseHandler — facilitator selection', () => {
  it('advertises the configured facilitator when the catalog entry names none', async () => {
    lookupItemMock.mockResolvedValue(LOOKUP);
    const { req, res } = fakeReqRes(undefined);
    await purchaseHandler(deps({}, makeStore()))(req as never, res as never);
    const body = res.body as { accepts: Array<{ extra: { facilitator: string } }> };
    expect(body.accepts[0].extra.facilitator).toBe('https://fac.example');
  });

  it("advertises the catalog entry's facilitator and verifies + settles with it", async () => {
    const CATALOG_FAC = 'https://catalog-fac.example';
    lookupItemMock.mockResolvedValue({
      ...LOOKUP,
      payments: [{ ...LOOKUP.payments[0], facilitator: CATALOG_FAC }],
    });
    const challenge = fakeReqRes(undefined);
    await purchaseHandler(deps({}, makeStore()))(challenge.req as never, challenge.res as never);
    const body = challenge.res.body as { accepts: Array<{ extra: { facilitator: string } }> };
    expect(body.accepts[0].extra.facilitator).toBe(CATALOG_FAC);

    decodeXPaymentMock.mockReturnValue({
      payload: { purchaseIntent: { message: { nonce: '0xn', granteePublicKey: '0x04beef' } } },
    });
    verifyMock.mockResolvedValue({
      consumerAddress: '0xconsumer',
      matched: {
        network: 'eip155:84532',
        asset: 'eip155:84532/erc20:0xUSDC',
        amount: '5000000',
        payTo: '0xPayTo',
        facilitator: CATALOG_FAC,
      },
    });
    grantMock.mockResolvedValue({ actHistoryRef: 'new-hist', granteeRef: 'new-grantee' });
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockResolvedValue({ success: true, transaction: '0xtx' }),
    };
    const d = deps(facilitator, makeStore()) as unknown as { facilitators: { get: jest.Mock } };
    const { req, res } = fakeReqRes('base64header');
    await purchaseHandler(d as never)(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(d.facilitators.get).toHaveBeenCalledWith(CATALOG_FAC);
    expect(d.facilitators.get).not.toHaveBeenCalledWith('https://fac.example');
  });
});

describe('purchaseHandler — phase 2 (with X-Payment)', () => {
  const envelope = {
    payload: { purchaseIntent: { message: { nonce: '0xnonce', granteePublicKey: '0x04beef' } } },
  };

  function wireVerifiedFlow() {
    lookupItemMock.mockResolvedValue(LOOKUP);
    decodeXPaymentMock.mockReturnValue(envelope);
    verifyMock.mockResolvedValue({
      consumerAddress: '0xconsumer',
      matched: {
        network: 'eip155:84532',
        asset: 'eip155:84532/erc20:0xUSDC',
        amount: '5000000',
        payTo: '0xPayTo',
      },
    });
    grantMock.mockResolvedValue({ actHistoryRef: 'new-hist', granteeRef: 'new-grantee' });
  }

  it('runs the full flow and returns an ActGrantResult on success', async () => {
    wireVerifiedFlow();
    const store = makeStore();
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockResolvedValue({ success: true, transaction: '0xtx' }),
    };
    const { req, res } = fakeReqRes('base64header');
    const handler = purchaseHandler(deps(facilitator, store));

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      itemId: ITEM,
      actHistoryRef: 'new-hist',
      grantTo: '0x04beef',
      reference: ITEM,
      txHash: '0xtx',
    });
    // X-Payment-Response: base64 JSON x402 settlement response (§10.1 Phase 3).
    const paymentResponse = JSON.parse(
      Buffer.from(res.headers['X-Payment-Response'], 'base64').toString('utf8'),
    );
    expect(paymentResponse).toEqual({
      success: true,
      transaction: '0xtx',
      network: 'base-sepolia',
      payer: '0xconsumer',
    });
    // Nonce + purchase record written after settle, before grant.
    expect(store.recordNonce).toHaveBeenCalledWith('0xnonce');
    expect(store.recordPurchase).toHaveBeenCalledWith(
      '0xconsumer',
      ITEM,
      '0xtx',
      expect.any(String),
      '0xPayTo',
    );
    const recordOrder = store.recordPurchase.mock.invocationCallOrder[0];
    const grantOrder = grantMock.mock.invocationCallOrder[0];
    expect(recordOrder).toBeLessThan(grantOrder);
    // State feed advanced with the new refs.
    expect(writeStateMock).toHaveBeenCalledWith(
      expect.anything(),
      '0xpk',
      '0xowner',
      expect.objectContaining({ actHistoryRef: 'new-hist', granteeRef: 'new-grantee' }),
      'f'.repeat(64),
    );
  });

  it('returns payment_verify_failed and never settles when /verify rejects', async () => {
    wireVerifiedFlow();
    const store = makeStore();
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: false, invalidReason: 'bad sig' }),
      settle: jest.fn(),
    };
    const { req, res } = fakeReqRes('base64header');
    const handler = purchaseHandler(deps(facilitator, store));

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(402);
    expect(res.body).toMatchObject({ error: 'payment_verify_failed' });
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(store.recordNonce).not.toHaveBeenCalled();
  });

  it('maps a facilitator /verify transport failure to payment_verify_failed', async () => {
    wireVerifiedFlow();
    const store = makeStore();
    const facilitator = {
      verify: jest.fn().mockRejectedValue(new Error('Facilitator /verify returned 503: down')),
      settle: jest.fn(),
    };
    const { req, res } = fakeReqRes('base64header');
    await purchaseHandler(deps(facilitator, store))(req as never, res as never);

    expect(res.statusCode).toBe(402);
    expect(res.body).toMatchObject({
      error: 'payment_verify_failed',
      details: { reason: 'Facilitator /verify returned 503: down' },
    });
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(store.recordNonce).not.toHaveBeenCalled();
  });

  it('maps a facilitator /settle transport failure to retryable payment_settle_failed', async () => {
    wireVerifiedFlow();
    const store = makeStore();
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockRejectedValue(new Error('fetch failed')),
    };
    const { req, res } = fakeReqRes('base64header');
    await purchaseHandler(deps(facilitator, store))(req as never, res as never);

    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({
      error: 'payment_settle_failed',
      retryable: true,
      details: { reason: 'fetch failed' },
    });
    expect(store.recordNonce).not.toHaveBeenCalled();
    expect(grantMock).not.toHaveBeenCalled();
  });

  it('rejects a body granteePublicKey that differs from the signed intent, before /verify', async () => {
    wireVerifiedFlow();
    const facilitator = { verify: jest.fn(), settle: jest.fn() };
    const { req, res } = fakeReqRes('base64header', { granteePublicKey: '0x04dead' });
    await purchaseHandler(deps(facilitator, makeStore()))(req as never, res as never);

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({
      error: 'intent_malformed',
      details: { bodyGranteePublicKey: '0x04dead', intentGranteePublicKey: '0x04beef' },
    });
    expect(facilitator.verify).not.toHaveBeenCalled();
  });

  it('accepts a body granteePublicKey equal to the intent key in another encoding', async () => {
    wireVerifiedFlow();
    const x = '11'.repeat(32);
    const y = '22'.repeat(31) + '23'; // odd Y -> compressed prefix 03
    const intentKey = '0x04' + x + y;
    decodeXPaymentMock.mockReturnValue({
      payload: { purchaseIntent: { message: { nonce: '0xn', granteePublicKey: intentKey } } },
    });
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockResolvedValue({ success: true, transaction: '0xtx' }),
    };
    const { req, res } = fakeReqRes('base64header', { granteePublicKey: '0x03' + x.toUpperCase() });
    await purchaseHandler(deps(facilitator, makeStore()))(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ grantTo: intentKey });
  });

  it('still returns 200 when the post-grant state-feed write fails, and retries it (§14.1)', async () => {
    wireVerifiedFlow();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    writeStateMock.mockRejectedValue(new Error('feed down'));
    const store = makeStore();
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockResolvedValue({ success: true, transaction: '0xtx' }),
    };
    const { req, res } = fakeReqRes('base64header');
    const handler = purchaseHandler(
      deps(facilitator, store, {
        stateFeedRetry: { attempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
      }),
    );

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ itemId: ITEM, txHash: '0xtx' });
    // Exhausts the bounded retry budget before giving up (grant already issued).
    expect(writeStateMock).toHaveBeenCalledTimes(3);
  });

  it('retries the state-feed write until it succeeds (§14.1)', async () => {
    wireVerifiedFlow();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
    writeStateMock.mockRejectedValueOnce(new Error('feed down')).mockResolvedValueOnce('stateref');
    const store = makeStore();
    const facilitator = {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockResolvedValue({ success: true, transaction: '0xtx' }),
    };
    const { req, res } = fakeReqRes('base64header');
    const handler = purchaseHandler(
      deps(facilitator, store, {
        stateFeedRetry: { attempts: 5, baseDelayMs: 0, maxDelayMs: 0 },
      }),
    );

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(writeStateMock).toHaveBeenCalledTimes(2);
  });
});

describe('purchaseHandler — ACT grant robustness (§11.5)', () => {
  const VERIFIED = {
    consumerAddress: '0xconsumer',
    matched: {
      network: 'eip155:84532',
      asset: 'eip155:84532/erc20:0xUSDC',
      amount: '5000000',
      payTo: '0xPayTo',
    },
  };
  const envelopeFor = (key: string) => ({
    payload: { purchaseIntent: { message: { nonce: `0xnonce-${key}`, granteePublicKey: key } } },
  });

  function okFacilitator() {
    return {
      verify: jest.fn().mockResolvedValue({ isValid: true }),
      settle: jest.fn().mockResolvedValue({ success: true, transaction: '0xtx' }),
    };
  }

  beforeEach(() => {
    lookupItemMock.mockResolvedValue(LOOKUP);
    decodeXPaymentMock.mockImplementation((header: string) => envelopeFor(header));
    verifyMock.mockResolvedValue(VERIFIED);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  it('serializes concurrent grants of one item so both buyers stay in the grantee chain', async () => {
    // Each grant appends the grantee to whatever refs it was given, after an async delay that
    // makes the two purchases overlap.
    grantMock.mockImplementation(
      async (
        _bee: unknown,
        _batch: string,
        granteeRef: string,
        historyRef: string,
        key: string,
      ) => {
        await new Promise((r) => setTimeout(r, 10));
        return { granteeRef: `${granteeRef}+${key}`, actHistoryRef: `${historyRef}+${key}` };
      },
    );
    const handler = purchaseHandler(deps(okFacilitator(), makeStore()));
    const a = fakeReqRes('keyA');
    const b = fakeReqRes('keyB');

    await Promise.all([
      handler(a.req as never, a.res as never),
      handler(b.req as never, b.res as never),
    ]);

    expect(a.res.statusCode).toBe(200);
    expect(b.res.statusCode).toBe(200);
    // Both purchases read the same stale feed state, but the second grant patches from the first
    // grant's output, not from the snapshot.
    expect(grantMock).toHaveBeenCalledTimes(2);
    expect(grantMock.mock.calls[0].slice(2, 4)).toEqual(['old-grantee', 'old-hist']);
    expect(grantMock.mock.calls[1].slice(2, 4)).toEqual(['old-grantee+keyA', 'old-hist+keyA']);
    expect(b.res.body).toMatchObject({ actHistoryRef: 'old-hist+keyA+keyB' });
    // The last state-feed write carries the latest refs (no older state lands after it).
    const lastWrite = writeStateMock.mock.calls[writeStateMock.mock.calls.length - 1][3];
    expect(lastWrite).toMatchObject({
      granteeRef: 'old-grantee+keyA+keyB',
      actHistoryRef: 'old-hist+keyA+keyB',
    });
  });

  it('grants a later purchase from the cached state, not the stale feed snapshot', async () => {
    grantMock
      .mockResolvedValueOnce({ granteeRef: 'g1', actHistoryRef: 'h1' })
      .mockResolvedValueOnce({ granteeRef: 'g2', actHistoryRef: 'h2' });
    const handler = purchaseHandler(deps(okFacilitator(), makeStore()));
    const a = fakeReqRes('keyA');
    const b = fakeReqRes('keyB');

    await handler(a.req as never, a.res as never);
    // The feed still returns the pre-grant state (e.g. the first write has not propagated).
    await handler(b.req as never, b.res as never);

    expect(grantMock.mock.calls[1].slice(2, 4)).toEqual(['g1', 'h1']);
  });

  it('retries a failing ACT grant until it succeeds', async () => {
    grantMock
      .mockRejectedValueOnce(new Error('bee busy'))
      .mockRejectedValueOnce(new Error('bee busy'))
      .mockResolvedValueOnce({ granteeRef: 'new-grantee', actHistoryRef: 'new-hist' });
    const handler = purchaseHandler(
      deps(okFacilitator(), makeStore(), {
        actGrantRetry: { attempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
      }),
    );
    const { req, res } = fakeReqRes('keyA');

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ actHistoryRef: 'new-hist', txHash: '0xtx' });
    expect(grantMock).toHaveBeenCalledTimes(3);
  });

  it('returns act_grant_failed after the retry budget, with the purchase already recorded', async () => {
    grantMock.mockRejectedValue(new Error('bee down'));
    const store = makeStore();
    const handler = purchaseHandler(
      deps(okFacilitator(), store, {
        actGrantRetry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      }),
    );
    const { req, res } = fakeReqRes('keyA');

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'act_grant_failed', retryable: true });
    expect(grantMock).toHaveBeenCalledTimes(2);
    expect(store.recordPurchase).toHaveBeenCalled();
    expect(writeStateMock).not.toHaveBeenCalled();
  });

  it('still issues the grant when the purchase-record write fails after settlement', async () => {
    grantMock.mockResolvedValue({ granteeRef: 'new-grantee', actHistoryRef: 'new-hist' });
    const store = makeStore();
    store.recordPurchase.mockImplementation(() => {
      throw new Error('SQLITE_FULL');
    });
    const handler = purchaseHandler(deps(okFacilitator(), store));
    const { req, res } = fakeReqRes('keyA');

    await handler(req as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(grantMock).toHaveBeenCalledTimes(1);
    expect(writeStateMock).toHaveBeenCalledWith(
      expect.anything(),
      '0xpk',
      '0xowner',
      expect.objectContaining({ granteeRef: 'new-grantee' }),
      'f'.repeat(64),
    );
  });
});
