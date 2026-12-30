/**
 * Per-seller revenue splitter resolution.
 *
 * The splitter is the seller's x402 `payTo`: a purchase settles into it in full and is released
 * fractionally later, (1 - t) to the seller and t to the marketplace treasury. Routing listings
 * through it is what makes a sale taxed, and only taxed sales produce a valid Proof-of-Purchase —
 * so a listing that advertises a bare EOA earns the seller no reputation.
 *
 * The clone must exist before a listing can name it: its address is an ordinary CREATE address
 * recorded in the factory's `splitterOf` mapping, with no way to derive it off-chain. The seller
 * deploys their own clone (`register_agent`) and so pays that gas themselves.
 */
import type { PaymentRequirements } from '@solarpunk/swarm-catalog';
import { ensureSplitter, onboardingFee, splitterOf, splitterTerms } from '@solarpunk/contracts';
import { createPublicClient, createWalletClient, getAddress, http } from 'viem';
import type { Account, Address, Chain, PublicClient, WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import config from './config';
import { marketplaceApi } from './reviews';
import { getErrorMessage } from './utils';

const CHAINS: Record<string, Chain> = {
  'base-sepolia': baseSepolia,
  base,
};

function resolveChain(): Chain {
  const chain = CHAINS[config.chain.chain];
  if (!chain) {
    throw new Error(
      `Unsupported chain for splitter operations: ${config.chain.chain}. Expected one of ${Object.keys(CHAINS).join(', ')}.`,
    );
  }
  return chain;
}

export function publicClient(): PublicClient {
  return createPublicClient({
    chain: resolveChain(),
    transport: http(config.chain.rpcUrl),
  }) as PublicClient;
}

function walletClient(): WalletClient & { account: Account; chain: Chain } {
  const key = config.chain.walletPrivateKey;
  if (!key) {
    throw new Error('Missing PRIVATE_KEY — required to deploy a splitter clone.');
  }
  const chain = resolveChain();
  return createWalletClient({
    account: privateKeyToAccount(key as `0x${string}`),
    chain,
    transport: http(config.chain.rpcUrl),
  }) as WalletClient & { account: Account; chain: Chain };
}

export interface SplitterContext {
  factory: Address;
  seller: Address;
}

let serviceFactory: Promise<Address> | undefined;

/**
 * The marketplace's factory: SPLITTER_FACTORY_ADDRESS when set, else the one the marketplace
 * service publishes (GET /v1/reviews/config, from its marketplace config file). Undefined when
 * neither is configured; throws when the service is configured but unreachable.
 */
export async function factoryAddress(): Promise<Address | undefined> {
  const { factoryAddress: factory } = config.splitter;
  if (factory) return getAddress(factory);
  const url = config.review.marketplaceServiceUrl;
  if (!url) return undefined;

  // Fetched once per process; a failure is not cached, so the next call retries.
  serviceFactory ??= marketplaceApi(url)
    .getTerms()
    .then((terms) => getAddress(terms.review.splitterFactory));
  try {
    return await serviceFactory;
  } catch (err) {
    serviceFactory = undefined;
    throw new Error(
      `Could not read the splitter factory from the marketplace service at ${url}: ${getErrorMessage(err)}`,
    );
  }
}

/** The configured seller, or undefined when AGENT_PAYMENT_ADDRESS is unset. */
export function sellerAddress(): Address | undefined {
  const { sellerAddress: seller } = config.splitter;
  return seller ? getAddress(seller) : undefined;
}

/** Both halves of the configuration, or undefined when either is missing. */
export async function splitterContext(): Promise<SplitterContext | undefined> {
  const seller = sellerAddress();
  if (!seller) return undefined;
  const factory = await factoryAddress();
  if (!factory) return undefined;
  return { factory, seller };
}

/** The factory's onboarding fee for a new clone; `amount` in base units of `token`. */
export interface OnboardingFeeInfo {
  token: Address;
  amount: string;
}

export interface ReadSplitterResult {
  /** Null until the seller has deployed their clone — never a speculative address. */
  splitter: Address | null;
  seller: Address;
  factory: Address;
  deployed: boolean;
  treasury?: Address;
  taxBps?: number;
  /** Set when there is no clone yet and the factory charges a fee to create one. */
  onboardingFee?: OnboardingFeeInfo;
}

export interface CreateSplitterResult {
  splitter: Address;
  seller: Address;
  factory: Address;
  /** True when the seller already had a clone, so no transaction was sent. */
  alreadyExisted: boolean;
  txHash?: string;
  treasury: Address;
  taxBps: number;
  /** The onboarding fee paid by PRIVATE_KEY's wallet, when the factory charged one. */
  feePaid?: OnboardingFeeInfo & { approveTxHash?: string };
}

/**
 * Read the seller's splitter. Pure RPC, no signer.
 *
 * Returns `splitter: null` when the seller has not deployed one. It deliberately never invents an
 * address: publishing a `payTo` that nobody can collect from is worse than failing here.
 */
export async function readSplitter(ctx: SplitterContext): Promise<ReadSplitterResult> {
  const client = publicClient();
  const splitter = await splitterOf(client, ctx.factory, ctx.seller);

  if (!splitter) {
    const fee = await onboardingFee(client, ctx.factory);
    return {
      splitter: null,
      seller: ctx.seller,
      factory: ctx.factory,
      deployed: false,
      onboardingFee: fee ? { token: fee.token, amount: fee.amount.toString() } : undefined,
    };
  }

  const terms = await splitterTerms(client, splitter);
  return {
    splitter,
    seller: ctx.seller,
    factory: ctx.factory,
    deployed: true,
    treasury: terms.treasury,
    taxBps: terms.taxBps,
  };
}

/**
 * Deploy the seller's splitter clone, or return the one they already have.
 *
 * Sends a transaction from `PRIVATE_KEY`, so the seller pays for their own clone rather than the
 * marketplace operator who would otherwise hit the cost during a sweep. When the factory charges
 * an onboarding fee, that wallet also pays it (approve + pull, in the fee token). Idempotent: a seller who
 * already has a clone gets it back with `alreadyExisted: true` and no transaction.
 */
export async function createSplitter(ctx: SplitterContext): Promise<CreateSplitterResult> {
  const client = publicClient();

  // Short-circuit before touching the signer. `ensureSplitter` performs the same `splitterOf`
  // check internally, but `walletClient()` would be evaluated as an argument first and throws
  // when PRIVATE_KEY is unset — so a seller who already has a clone got "Missing PRIVATE_KEY"
  // instead of their address. register_agent runs this on every startup, where returning the
  // existing clone read-only is the common case.
  const existing = await splitterOf(client, ctx.factory, ctx.seller);
  if (existing) {
    const terms = await splitterTerms(client, existing);
    return {
      splitter: existing,
      seller: ctx.seller,
      factory: ctx.factory,
      alreadyExisted: true,
      treasury: terms.treasury,
      taxBps: terms.taxBps,
    };
  }

  const ensured = await ensureSplitter(client, walletClient(), ctx.factory, ctx.seller);
  const { splitter, deployed, txHash, feePaid } = ensured;
  // ensureSplitter returns the terms whenever it sent createSplitter (from the creation event, or
  // read with retries): reading them here right after the transaction could hit an RPC node that
  // does not have the clone yet.
  const terms = ensured.terms ?? (await splitterTerms(client, splitter));
  return {
    splitter,
    seller: ctx.seller,
    factory: ctx.factory,
    alreadyExisted: !deployed,
    txHash,
    treasury: terms.treasury,
    taxBps: terms.taxBps,
    feePaid: feePaid
      ? {
          token: feePaid.token,
          amount: feePaid.amount.toString(),
          approveTxHash: feePaid.approveTxHash,
        }
      : undefined,
  };
}

/** A payment entry as accepted from a tool caller: payTo may be omitted and resolved for them. */
export type PaymentInput = Omit<PaymentRequirements, 'payTo'> & { payTo?: string };

/**
 * Fill in (or verify) `payTo` on every payment entry of an item.
 *
 * Publishing an item whose payTo is not the seller's splitter is treated as an error rather than
 * a warning: it would silently produce an untaxed listing that earns the seller no reputation,
 * and the mistake is only visible much later, at purchase time.
 */
export async function resolvePayTo(
  payments: PaymentInput[],
  itemId: string,
): Promise<PaymentRequirements[]> {
  const ctx = await splitterContext();

  if (!ctx) {
    return payments.map((payment) => {
      if (!payment.payTo) {
        throw new Error(
          `Item ${itemId}: payment entry has no payTo, and no splitter is configured. ` +
            'Set AGENT_PAYMENT_ADDRESS and SPLITTER_FACTORY_ADDRESS (or MARKETPLACE_SERVICE_URL), or supply payTo explicitly.',
        );
      }
      return { ...payment, payTo: payment.payTo };
    });
  }

  const splitter = await splitterOf(publicClient(), ctx.factory, ctx.seller);
  if (!splitter) {
    throw new Error(
      `Item ${itemId}: seller ${ctx.seller} has no split contract on factory ${ctx.factory}. ` +
        'Run register_agent first — it deploys the clone. A listing must point at a deployed ' +
        'splitter, or the sale is untaxed and earns no Proof-of-Purchase.',
    );
  }

  return payments.map((payment) => {
    if (payment.payTo && getAddress(payment.payTo) !== splitter) {
      throw new Error(
        `Item ${itemId}: payTo ${payment.payTo} is not this seller's split contract (${splitter}). ` +
          'Settling elsewhere is untaxed and earns no Proof-of-Purchase. Omit payTo to use the splitter.',
      );
    }
    return { ...payment, payTo: splitter };
  });
}
