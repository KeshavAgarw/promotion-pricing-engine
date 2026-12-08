import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { quotes } from '../db/schema.js';
import { priceCart } from '../engine/price-cart.js';
import { validateCart, validatePricingContext } from '../engine/validation.js';
import type { Cart } from '../types/cart.js';
import type { CustomerContext, PricingContext } from '../types/pricing.js';
import type { CustomerService } from './customer-service.js';
import type { RuleService } from './rule-service.js';
import { compileSnapshot, type RuleSnapshot } from './rule-snapshot.js';
import { observePricingStage, profileAsync, profileStart, recordSpan } from './quote-profile.js';
import { ServiceError } from './service-error.js';

export const PRICING_ALGORITHM_VERSION = '1';

export interface QuoteServiceOptions {
  readonly clock?: () => Date;
  readonly maxNodes?: number;
  /** Optional trusted server-side source, supplied by integration tests in Phase 5. */
  readonly customerContext?: (customerId: string, pricedAt: string) => Promise<CustomerContext | undefined>;
}

export class QuoteService {
  constructor(
    private readonly db: Database,
    private readonly rules: RuleService,
    private readonly customers: CustomerService,
    private readonly options: QuoteServiceOptions = {},
  ) {}

  async create(input: unknown, customerId?: string, observeLookupMs?: (duration: number) => void) {
    const validationStarted = profileStart();
    try {
      validateCart(input);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new ServiceError(400, 'invalid_cart', error.message);
      }
      throw error;
    }
    const cart = structuredClone(input);
    recordSpan('cart_validation', validationStarted);
    const snapshot = await this.rules.capture((ms) => {
      observeLookupMs?.(ms);
      observePricingStage()?.('active_lookup', ms);
    });
    const timestamp = this.now();
    const pricedAt = timestamp.toISOString();
    let customer;
    if (customerId !== undefined) {
      customer = this.options.customerContext
        ? await this.options.customerContext(customerId, pricedAt)
        : await profileAsync('customer_history', () => this.customers.snapshot(customerId, timestamp, snapshot.rules));
    }
    if (customer && customer.customerId.toLowerCase() !== customerId?.toLowerCase()) {
      throw new Error('Customer context identity mismatch');
    }
    const context: PricingContext = customer ? { pricedAt, customer: structuredClone(customer) } : { pricedAt };
    validatePricingContext(context);
    return this.persist(this.db, cart, context, snapshot.versionId, this.price(cart, context, snapshot));
  }

  now(): Date {
    return this.options.clock?.() ?? new Date();
  }

  async persist(
    db: Pick<Database, 'insert'>, cart: Cart, context: PricingContext,
    versionId: string, result: (typeof quotes.$inferSelect)['result'],
  ) {
    const id = randomUUID();
    const started = profileStart();
    const encoded = {
      cart: sql`cast(${JSON.stringify(cart)} as jsonb)`,
      context: sql`cast(${JSON.stringify(context)} as jsonb)`,
      result: sql`cast(${JSON.stringify(result)} as jsonb)`,
    };
    recordSpan('quote_serialization', started);
    const [{ createdAt }] = await profileAsync('quote_insert', () => db.insert(quotes).values({
      id, versionId, ...encoded, algorithmVersion: PRICING_ALGORITHM_VERSION,
    }).returning({ createdAt: quotes.createdAt }));
    // Only the database-generated timestamp needs to make the return trip.
    return { id, versionId, cart, context, result, algorithmVersion: PRICING_ALGORITHM_VERSION, createdAt };
  }

  async get(id: string, db: Pick<Database, 'select'> = this.db) {
    const [quote] = await db.select().from(quotes).where(eq(quotes.id, id));
    if (!quote) throw new ServiceError(404, 'quote_not_found', 'Quote not found');
    return quote;
  }

  async replay(id: string) {
    const quote = await this.get(id);
    if (quote.algorithmVersion !== PRICING_ALGORITHM_VERSION) {
      throw new ServiceError(409, 'unsupported_algorithm_version', 'The original pricing algorithm is unavailable');
    }
    const historical = await this.rules.get(quote.versionId);
    const replayed = this.price(quote.cart, quote.context, compileSnapshot(historical.id, historical.rules));
    return {
      id: quote.id, versionId: quote.versionId, algorithmVersion: quote.algorithmVersion,
      matches: isDeepStrictEqual(quote.result, replayed), result: replayed,
    };
  }

  price(cart: Cart, context: PricingContext, snapshot: RuleSnapshot) {
    const started = profileStart();
    const { rules, skippedRejections } = snapshot.forCart(cart, context);
    recordSpan('rule_index', started);
    return priceCart(cart, rules, context, { maxNodes: this.options.maxNodes, skippedRejections, observeStage: observePricingStage() });
  }
}
