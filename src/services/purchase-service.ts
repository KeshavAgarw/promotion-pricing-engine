import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { confirmationKeys, customers, customerVisits, orders, quotes, redemptions } from '../db/schema.js';
import { readCustomerHistory } from './customer-service.js';
import { PRICING_ALGORITHM_VERSION, type QuoteService } from './quote-service.js';
import type { RuleService } from './rule-service.js';
import { compileSnapshot } from './rule-snapshot.js';
import { ServiceError } from './service-error.js';

export const QUOTE_TTL_MS = 15 * 60 * 1_000;

type Order = typeof orders.$inferSelect;
type Quote = typeof quotes.$inferSelect;
type ConfirmationKey = typeof confirmationKeys.$inferSelect;
type Result = { status: 'confirmed'; order: Order }
  | { status: 'reconfirmation_required'; quote: Quote };

function commercialTerms(result: Quote['result']) {
  return {
    finalTotalMinor: result.finalTotalMinor,
    applications: result.applications,
    breakdown: result.breakdown,
  };
}

export class PurchaseService {
  constructor(
    private readonly db: Database,
    private readonly rules: RuleService,
    private readonly quotes: QuoteService,
    private readonly observeCustomerLockMs?: (duration: number) => void,
  ) {}

  async get(id: string, db: Pick<Database, 'select'> = this.db): Promise<Order> {
    const [order] = await db.select().from(orders).where(eq(orders.id, id));
    if (!order) throw new ServiceError(404, 'order_not_found', 'Order not found');
    return order;
  }

  async confirm(
    quoteId: string, key: string, branchId: string | null, observeLockMs?: (duration: number) => void,
  ): Promise<Result> {
    // UUID text is case-insensitive; idempotency compares canonical IDs.
    quoteId = quoteId.toLowerCase();

    return this.db.transaction(async (tx) => {
      const findKey = async (): Promise<ConfirmationKey | undefined> => {
        const [entry] = await tx.select().from(confirmationKeys).where(eq(confirmationKeys.key, key));
        return entry;
      };
      const restore = async (entry: ConfirmationKey): Promise<Result> => {
        if (entry.quoteId !== quoteId || entry.branchId !== branchId) {
          throw new ServiceError(409, 'idempotency_conflict', 'Idempotency key already used for another request');
        }
        if (entry.orderId) return { status: 'confirmed', order: await this.get(entry.orderId, tx) };
        if (!entry.replacementQuoteId) throw new Error('Confirmation record is missing its result');
        return { status: 'reconfirmation_required', quote: await this.quotes.get(entry.replacementQuoteId, tx) };
      };

      const existing = await findKey();
      if (existing) return restore(existing);

      // Lock order is idempotency key, then customer. Hash collisions only add waiting.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 641796))`);
      const committed = await findKey();
      if (committed) return restore(committed);

      const original = await this.quotes.get(quoteId, tx);
      const customerId = original.context.customer?.customerId;
      if (!customerId) {
        throw new ServiceError(409, 'customer_required', 'An identified customer is required to confirm a purchase');
      }
      const started = performance.now();
      const [locked] = await tx.select({ id: customers.id }).from(customers)
        .where(eq(customers.id, customerId)).for('update');
      const lockMs = performance.now() - started;
      this.observeCustomerLockMs?.(lockMs);
      observeLockMs?.(lockMs);
      if (!locked) throw new ServiceError(404, 'customer_not_found', 'Customer not found');

      const [alreadyOrdered] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.quoteId, quoteId));
      if (alreadyOrdered) {
        throw new ServiceError(409, 'quote_already_confirmed', 'Quote has already been confirmed');
      }

      const wallTime = this.quotes.now().getTime();
      const quotedAt = Date.parse(original.context.pricedAt);
      if (wallTime - quotedAt >= QUOTE_TTL_MS) {
        throw new ServiceError(409, 'quote_expired', 'Quote expired; create a new quote');
      }
      if (original.algorithmVersion !== PRICING_ALGORITHM_VERSION) {
        throw new ServiceError(409, 'unsupported_algorithm_version', 'The original pricing algorithm is unavailable');
      }

      const historical = await this.rules.get(original.versionId, tx);
      const snapshot = compileSnapshot(historical.id, historical.rules);
      const [lastVisit] = await tx.select({ at: customerVisits.visitedAt }).from(customerVisits)
        .where(eq(customerVisits.customerId, locked.id)).orderBy(desc(customerVisits.visitedAt)).limit(1);
      // Visits are counted strictly before pricing. Break same-millisecond ties under the row lock.
      const pricedAt = new Date(Math.max(wallTime, quotedAt, (lastVisit?.at.getTime() ?? -Infinity) + 1));
      const customer = await readCustomerHistory(tx, locked.id, pricedAt, snapshot.rules);
      const context = { pricedAt: pricedAt.toISOString(), customer };
      const result = this.quotes.price(original.cart, context, snapshot);

      if (!isDeepStrictEqual(commercialTerms(original.result), commercialTerms(result))) {
        const quote = await this.quotes.persist(tx, original.cart, context, snapshot.versionId, result);
        await tx.insert(confirmationKeys).values({ key, quoteId, branchId, replacementQuoteId: quote.id });
        return { status: 'reconfirmation_required', quote };
      }

      const [order] = await tx.insert(orders).values({
        id: randomUUID(), customerId: locked.id, quoteId, branchId, versionId: historical.id,
        result, confirmedAt: pricedAt,
      }).returning();
      const restrictedRules = new Set(snapshot.rules.filter(({ eligibility }) =>
        eligibility?.oncePer30Days || eligibility?.nthVisitInMonth !== undefined).map(({ id }) => id));
      const appliedRestricted = new Set(result.applications.map(({ ruleId }) => ruleId)
        .filter((ruleId) => restrictedRules.has(ruleId)));
      if (appliedRestricted.size > 0) {
        await tx.insert(redemptions).values([...appliedRestricted].map((ruleId) => ({
          id: randomUUID(), customerId: locked.id, ruleId, orderId: order.id,
          quoteId, versionId: order.versionId, redeemedAt: pricedAt,
        })));
      }
      await tx.insert(customerVisits).values({
        id: randomUUID(), customerId: locked.id, orderId: order.id, branchId, visitedAt: pricedAt,
      });
      await tx.insert(confirmationKeys).values({ key, quoteId, branchId, orderId: order.id });
      return { status: 'confirmed', order };
    }, { isolationLevel: 'read committed' });
  }
}
