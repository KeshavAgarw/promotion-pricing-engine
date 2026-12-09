import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, lt, lte } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { customers, customerVisits, redemptions } from '../db/schema.js';
import type { CustomerContext } from '../types/pricing.js';
import type { PromotionRule } from '../types/promotion.js';
import { ServiceError } from './service-error.js';

export const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const UUID = new RegExp(UUID_PATTERN);

export class CustomerService {
  constructor(private readonly db: Database) {}

  async create() {
    const [customer] = await this.db.insert(customers).values({ id: randomUUID() }).returning();
    return customer;
  }

  async get(id: string, db: Pick<Database, 'select'> = this.db) {
    if (!UUID.test(id)) throw new ServiceError(400, 'invalid_customer_id', 'Customer ID must be a UUID');
    const [customer] = await db.select().from(customers).where(eq(customers.id, id));
    if (!customer) throw new ServiceError(404, 'customer_not_found', 'Customer not found');
    return customer;
  }

  async snapshot(id: string, pricedAt: Date, rules: readonly PromotionRule[]): Promise<CustomerContext> {
    return this.db.transaction(async (tx) => {
      const customer = await this.get(id, tx);
      return readCustomerHistory(tx, customer.id, pricedAt, rules);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
}

export async function readCustomerHistory(
  db: Pick<Database, 'select' | 'selectDistinctOn'>,
  customerId: string, pricedAt: Date, rules: readonly PromotionRule[],
  beforeConfirmation = false,
): Promise<CustomerContext> {
  const monthStart = new Date(pricedAt);
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const visits = await db.select({ at: customerVisits.visitedAt }).from(customerVisits).where(and(
    eq(customerVisits.customerId, customerId),
    gte(customerVisits.visitedAt, monthStart),
    lt(customerVisits.visitedAt, pricedAt),
  )).orderBy(customerVisits.visitedAt, customerVisits.id);

  const cooldownIds = rules.filter(({ eligibility }) => eligibility?.oncePer30Days).map(({ id }) => id);
  const history = cooldownIds.length === 0 ? [] : await db.selectDistinctOn([redemptions.ruleId], {
    ruleId: redemptions.ruleId, at: redemptions.redeemedAt,
  }).from(redemptions).where(and(
    eq(redemptions.customerId, customerId),
    inArray(redemptions.ruleId, cooldownIds),
    beforeConfirmation ? lt(redemptions.redeemedAt, pricedAt) : lte(redemptions.redeemedAt, pricedAt),
  )).orderBy(redemptions.ruleId, desc(redemptions.redeemedAt), redemptions.id);

  return {
    customerId,
    completedVisits: visits.map(({ at }) => at.toISOString()),
    redemptions: history.map(({ ruleId, at }) => ({ ruleId, redeemedAt: at.toISOString() })),
  };
}
