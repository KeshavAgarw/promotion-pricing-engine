import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { quotes } from '../db/schema.js';
import { priceCart } from '../engine/price-cart.js';
import { validateCart, validatePricingContext } from '../engine/validation.js';
import type { Cart } from '../types/cart.js';
import type { CustomerContext, PricingContext } from '../types/pricing.js';
import type { RuleService } from './rule-service.js';
import { compileSnapshot, type RuleSnapshot } from './rule-snapshot.js';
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
    private readonly options: QuoteServiceOptions = {},
  ) {}

  async create(input: unknown, customerId?: string) {
    try {
      validateCart(input);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new ServiceError(400, 'invalid_cart', error.message);
      }
      throw error;
    }
    const cart = structuredClone(input);
    const snapshot = this.rules.capture();
    const pricedAt = (this.options.clock?.() ?? new Date()).toISOString();
    const customer = customerId === undefined ? undefined : await this.options.customerContext?.(customerId, pricedAt);
    if (customer && customer.customerId !== customerId) throw new Error('Customer context identity mismatch');
    const context: PricingContext = customer ? { pricedAt, customer: structuredClone(customer) } : { pricedAt };
    validatePricingContext(context);
    const result = this.price(cart, context, snapshot);
    const [quote] = await this.db.insert(quotes).values({
      id: randomUUID(), versionId: snapshot.versionId, cart, context, result,
      algorithmVersion: PRICING_ALGORITHM_VERSION,
    }).returning();
    return quote;
  }

  async get(id: string) {
    const [quote] = await this.db.select().from(quotes).where(eq(quotes.id, id));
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

  private price(cart: Cart, context: PricingContext, snapshot: RuleSnapshot) {
    const { rules, skippedRejections } = snapshot.forCart(cart, context);
    return priceCart(cart, rules, context, { maxNodes: this.options.maxNodes, skippedRejections });
  }
}
