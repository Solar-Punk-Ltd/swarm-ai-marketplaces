import type { Request, Response } from 'express';
import { Bee } from '@ethersphere/bee-js';
import type { ActGrantResult } from '@solarpunk/swarm-catalog';
import { parseChainId, type ServerConfig } from './config.js';
import { PurchaseError, sendError } from './errors.js';
import { lookupItem, type CatalogLookup } from './catalog.js';
import { decodeXPayment, verifyPurchaseIntent } from './intent.js';
import { GrantCoordinator } from './grants.js';
import {
  x402NetworkName,
  type FacilitatorClient,
  type MatchedPayment,
  type SettleResult,
} from './facilitator.js';
import { Store } from './db.js';

const DOMAIN_NAME = 'Swarm AI Data Exchange';
const DOMAIN_VERSION = '1';

interface Deps {
  bee: Bee;
  store: Store;
  // Facilitator client per URL (src/index.ts uses a caching FacilitatorPool).
  facilitators: { get(url: string): FacilitatorClient };
  config: ServerConfig;
  // Per-item grant + state-feed coordination. Share one instance per process (and per state-feed
  // signer); defaults to a fresh one for this handler.
  grants?: GrantCoordinator;
}

// The grantor public key is this publisher Bee node's own key (the ACT grantor returned to the
// consumer so it can decrypt). It never changes for a running node, so cache after the first read.
let grantorPublicKeyCache: string | undefined;
async function getGrantorPublicKey(bee: Bee): Promise<string> {
  if (grantorPublicKeyCache) return grantorPublicKeyCache;
  const addresses = await bee.getNodeAddresses();
  // Return raw 64-byte X||Y (128 hex chars, no 0x prefix). swarm-mcp's download_files
  // expects this form and prepends the 04 SEC1 prefix internally before setting the
  // Swarm-Act-Publisher header.
  grantorPublicKeyCache = addresses.publicKey.toHex().replace(/^0x/, '');
  return grantorPublicKeyCache;
}

// The facilitator advertised for a payment entry in the 402 challenge. Verify and settle use the
// same one: the catalog's own recommendation (§6.2) when present, else the configured default.
function facilitatorUrlFor(p: { facilitator?: string }, config: ServerConfig): string {
  return p.facilitator ?? config.facilitatorUrl;
}

// Normalize a secp256k1 public key (0x-optional; compressed 02/03||X, uncompressed 04||X||Y, or
// raw X||Y) to its lowercase compressed form, so equal keys in different encodings compare equal.
// Returns undefined for anything else.
function compressedKey(key: string): string | undefined {
  const hex = key.replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex)) return undefined;
  if (hex.length === 66 && (hex.startsWith('02') || hex.startsWith('03'))) return hex;
  const xy = hex.length === 130 && hex.startsWith('04') ? hex.slice(2) : hex;
  if (xy.length !== 128) return undefined;
  const yIsOdd = parseInt(xy.slice(-2), 16) % 2 === 1;
  return (yIsOdd ? '03' : '02') + xy.slice(0, 64);
}

// The request body's granteePublicKey (§10.1) is informational: the grant always goes to the key
// bound by the signed intent (§11.5 step 10). A body key that names a different key is rejected so
// the buyer is never granted to a key other than the one it asked for.
function checkBodyGrantee(body: unknown, intentKey: string): void {
  const bodyKey = (body as { granteePublicKey?: unknown } | undefined)?.granteePublicKey;
  if (bodyKey === undefined || bodyKey === null) return;
  const same =
    typeof bodyKey === 'string' &&
    (bodyKey.replace(/^0x/i, '').toLowerCase() === intentKey.replace(/^0x/i, '').toLowerCase() ||
      (compressedKey(bodyKey) !== undefined &&
        compressedKey(bodyKey) === compressedKey(intentKey)));
  if (!same) {
    throw new PurchaseError(
      'intent_malformed',
      'Request body granteePublicKey does not match the signed PurchaseIntent granteePublicKey',
      { bodyGranteePublicKey: bodyKey, intentGranteePublicKey: intentKey },
    );
  }
}

// X-Payment-Response (§10.1 Phase 3): base64 JSON x402 SettlementResponse.
function paymentResponseHeader(
  settle: SettleResult,
  txHash: string,
  matched: MatchedPayment,
  payer: string,
): string {
  const body = {
    success: true,
    transaction: txHash,
    network: settle.network ?? x402NetworkName(matched.network),
    payer: settle.payer ?? payer,
  };
  return Buffer.from(JSON.stringify(body)).toString('base64');
}

// Phase 1 body: x402 v1 challenge with the EIP-712 domain in extra.purchaseIntentDomain (§10.2).
function buildChallenge(lookup: CatalogLookup, resource: string, config: ServerConfig) {
  return {
    x402Version: 1,
    error: 'payment_required',
    accepts: lookup.payments.map((p) => ({
      scheme: p.scheme,
      network: p.chainId,
      asset: p.asset,
      maxAmountRequired: p.amount,
      payTo: p.payTo,
      resource,
      description: p.description ?? lookup.description,
      mimeType: 'application/json',
      maxTimeoutSeconds: 600,
      extra: {
        facilitator: facilitatorUrlFor(p, config),
        purchaseIntentVersion: '1',
        purchaseIntentDomain: {
          name: DOMAIN_NAME,
          version: DOMAIN_VERSION,
          chainId: parseChainId(p.chainId),
          verifyingContract: config.purchaseIntentDomainContract,
        },
      },
    })),
  };
}

// POST /v1/items/:itemId/purchase — three-phase flow (§10.1) with the 12-step verification (§11.5).
export function purchaseHandler(deps: Deps) {
  const { bee, store, facilitators, config } = deps;
  const grants = deps.grants ?? new GrantCoordinator(bee, config);

  return async (req: Request, res: Response): Promise<void> => {
    const itemId = req.params.itemId;
    try {
      // Catalog lookup prerequisite — runs before the X-Payment branch; early return on any miss.
      const lookup = await lookupItem(
        bee,
        config.catalogFeedOwner,
        itemId,
        config.itemStateFeedOwner,
      );
      const resource = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

      const xPayment = req.header('X-Payment');

      // Phase 1: no payment header → 402 challenge.
      if (!xPayment) {
        res.status(402).json(buildChallenge(lookup, resource, config));
        return;
      }

      // Phase 2, steps 1–7 (reversible): decode + verify the PurchaseIntent.
      const envelope = decodeXPayment(xPayment);
      const { consumerAddress, matched } = await verifyPurchaseIntent(envelope, {
        pathItemId: itemId,
        chainId: config.chainId,
        domainContract: config.purchaseIntentDomainContract,
        itemPayments: lookup.payments,
        isNonceUsed: (n) => store.isNonceUsed(n),
        now: Math.floor(Date.now() / 1000),
        expectedPayTo: config.splitterAddress,
      });

      // The grant target is the intent's key; a conflicting body key is rejected (still reversible).
      const granteePublicKey = envelope.payload.purchaseIntent.message.granteePublicKey;
      checkBodyGrantee(req.body, granteePublicKey);

      // Step 8: Facilitator /verify — at the facilitator the challenge advertised for this entry.
      // Transport failures (HTTP error, unreachable facilitator, token-domain RPC read) are still
      // a failed verification: nothing has been committed yet.
      const facilitator = facilitators.get(facilitatorUrlFor(matched, config));
      let verifyResult;
      try {
        verifyResult = await facilitator.verify(envelope, matched, resource);
      } catch (err) {
        throw new PurchaseError('payment_verify_failed', 'Facilitator verification failed', {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      if (!verifyResult.isValid) {
        throw new PurchaseError(
          'payment_verify_failed',
          verifyResult.invalidReason ?? 'Facilitator rejected the payment authorization',
        );
      }

      // ── POINT OF NO RETURN ──
      // Step 9: Facilitator /settle.
      let settle;
      try {
        settle = await facilitator.settle(envelope, matched, resource);
      } catch (err) {
        throw new PurchaseError('payment_settle_failed', 'Facilitator settlement failed', {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      if (!settle.success || !settle.transaction) {
        throw new PurchaseError(
          'payment_settle_failed',
          settle.errorReason ?? 'Facilitator settlement did not return a transaction',
        );
      }
      const txHash = settle.transaction;
      const settledAt = new Date().toISOString();

      // Step 9 (cont): burn the nonce + write the purchase record (before the grant). A store
      // failure here must not skip the grant: the buyer has paid, and §11.5 says the grant MUST
      // follow a successful /settle. Log it for reconciliation (the txHash is in the log line).
      const nonce = envelope.payload.purchaseIntent.message.nonce;
      try {
        store.recordNonce(nonce);
        store.recordPurchase(consumerAddress, itemId, txHash, settledAt, matched.payTo);
      } catch (err) {
        console.error(
          `[purchase_record_failed] item ${itemId} tx ${txHash} consumer ${consumerAddress}: ` +
            `store write failed after settlement; issuing the grant anyway:`,
          err,
        );
      }

      // Step 10: issue the ACT grant — serialized per item, from the latest known ACT state, and
      // retried with backoff (§11.5: the publisher MUST retry). Throws `act_grant_failed` once the
      // retry budget is spent.
      const { grant, grantedAt } = await grants.grant(itemId, lookup.state, granteePublicKey);

      try {
        // Step 12: return the ActGrantResult. The grant is already issued, so the consumer has
        // everything it needs; the state-feed write (step 11) MUST NOT delay or fail the response.
        const result: ActGrantResult = {
          itemId,
          actHistoryRef: grant.actHistoryRef,
          grantTo: granteePublicKey,
          grantorPublicKey: await getGrantorPublicKey(bee),
          reference: itemId,
          txHash,
          grantedAt,
        };
        res.setHeader(
          'X-Payment-Response',
          paymentResponseHeader(settle, txHash, matched, consumerAddress),
        );
        res.status(200).json(result);
      } finally {
        // Step 11: advance the state feed after responding (and even if building the response
        // failed: the grant exists) — non-fatal for the grant but MUST converge (§14.1), so retry
        // with backoff. Writes are ordered per item and always carry the latest granted state, so
        // an overlapping purchase's older state never overwrites a newer one. Runs outside the
        // grant lock; retries never block any consumer.
        await grants.persist(itemId);
      }
    } catch (err) {
      sendError(res, err);
    }
  };
}
