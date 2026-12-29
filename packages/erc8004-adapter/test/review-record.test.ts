import type { Bee } from '@ethersphere/bee-js';
import { hexlify } from 'ethers';
import type { PoPChainReader } from '../src/modules/reviews/pop';
import { verifyPoP } from '../src/modules/reviews/pop';
import { verifyReviewRecord } from '../src/modules/reviews/record';
import type { ReviewDocument } from '../src/modules/reviews/types';
import { verifyReview } from '../src/modules/reviews/verify';
import type { NewFeedbackEvent } from '../src/types';
import { buyer, config, signedProofOfPayment, splitter } from './fixtures';

jest.mock('../src/modules/reviews/verify', () => ({ verifyReview: jest.fn() }));
jest.mock('../src/modules/reviews/pop', () => ({ verifyPoP: jest.fn() }));

const mockVerifyReview = verifyReview as jest.MockedFunction<typeof verifyReview>;
const mockVerifyPoP = verifyPoP as jest.MockedFunction<typeof verifyPoP>;

const event: NewFeedbackEvent = {
  agentId: 42n,
  clientAddress: buyer.address,
  feedbackIndex: 1n,
  value: 85n,
  valueDecimals: 0,
  tag1: '',
  tag2: '',
  endpoint: '',
  feedbackURI: 'swarm-feed://…',
  feedbackHash: hexlify(new Uint8Array(32)),
  blockNumber: 100,
  logIndex: 0,
  transactionHash: hexlify(new Uint8Array(32)),
};

const deps = (revoked?: boolean) => ({
  bee: {} as Bee,
  reader: {} as PoPChainReader,
  config,
  revoked,
});

async function validContent() {
  const proofOfPayment = await signedProofOfPayment();
  const review = { proofOfPayment } as ReviewDocument;
  return { valid: true as const, review, reference: 'ab'.repeat(32), bytes: new Uint8Array() };
}

beforeEach(() => jest.resetAllMocks());

describe('verifyReviewRecord', () => {
  it('does not resolve a revoked entry', async () => {
    const record = await verifyReviewRecord(event, deps(true));
    expect(record).toEqual({ event, revoked: true, content: null, pop: null, counted: false });
    expect(mockVerifyReview).not.toHaveBeenCalled();
  });

  it('skips PoP when the content does not verify', async () => {
    mockVerifyReview.mockResolvedValue({ valid: false, reason: 'hash_mismatch' });
    const record = await verifyReviewRecord(event, deps());
    expect(record).toMatchObject({ revoked: false, pop: null, counted: false });
    expect(record.content).toEqual({ valid: false, reason: 'hash_mismatch' });
    expect(mockVerifyPoP).not.toHaveBeenCalled();
  });

  it('checks the PoP carried by the content and counts the entry when it is valid', async () => {
    const content = await validContent();
    mockVerifyReview.mockResolvedValue(content);
    mockVerifyPoP.mockResolvedValue({
      valid: true,
      splitter,
      seller: buyer.address,
      token: splitter,
      amount: 5_000n,
      settlementBlock: 99,
      settlementLogIndex: 1,
      itemId: 'ab'.repeat(32),
    });

    const record = await verifyReviewRecord(event, deps());

    expect(mockVerifyPoP).toHaveBeenCalledWith(
      {
        agentId: event.agentId,
        clientAddress: event.clientAddress,
        proofOfPayment: content.review.proofOfPayment,
      },
      expect.anything(),
      config,
    );
    expect(record).toMatchObject({ revoked: false, content, counted: true });
  });

  it('does not count an entry whose PoP is invalid', async () => {
    mockVerifyReview.mockResolvedValue(await validContent());
    mockVerifyPoP.mockResolvedValue({ valid: false, reason: 'wrong_payer' });
    const record = await verifyReviewRecord(event, deps());
    expect(record).toMatchObject({ pop: { valid: false, reason: 'wrong_payer' }, counted: false });
  });
});
