import { setImmediate } from 'node:timers/promises';
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { customerVisits, orders, quotes } from '../db/schema.js';
import { GenerationBudgetExceededError } from '../engine/candidate-generator.js';
import { SearchBudgetExceededError } from '../engine/optimizer.js';
import { readCustomerHistory } from './customer-service.js';
import { PRICING_ALGORITHM_VERSION, type QuoteService } from './quote-service.js';
import type { RuleService } from './rule-service.js';
import { compileSnapshot } from './rule-snapshot.js';
import { ServiceError } from './service-error.js';

export const MAX_SIMULATION_ORDERS = 40;
const MAX_RANGE_MS = 366 * 86_400_000;
const BATCH_BUDGET_MS = 2_000;
const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function date(value: string) {
  const parsed = new Date(value);
  const canonical = value.includes('.') ? value : value.replace(/Z$/, '.000Z');
  if (!isoUtc.test(value) || !Number.isFinite(+parsed) || parsed.getUTCFullYear() < 1
    || parsed.toISOString() !== canonical) {
    throw new ServiceError(400, 'invalid_simulation_range', 'Use valid UTC timestamps with optional milliseconds');
  }
  return parsed;
}

function percent(delta: bigint, original: bigint) {
  if (original === 0n) return null;
  const absolute = delta < 0n ? -delta : delta;
  const hundredths = (absolute * 10_000n + original / 2n) / original;
  const sign = delta < 0n && hundredths > 0n ? '-' : '';
  return `${sign}${hundredths / 100n}.${String(hundredths % 100n).padStart(2, '0')}`;
}

interface SimulationRequest {
  from: string;
  to: string;
  maxOrders: number;
}

type SkipReason = 'historical_inputs_unavailable' | 'pricing_budget_exceeded' | 'simulation_time_budget_exceeded';

export class SimulationService {
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly rules: RuleService,
    private readonly quoteService: QuoteService,
  ) {}

  async simulate(versionId: string, { from, to, maxOrders }: SimulationRequest) {
    const start = date(from);
    const end = date(to);
    if (+end <= +start || +end - +start > MAX_RANGE_MS) {
      throw new ServiceError(400, 'invalid_simulation_range', 'Range must be positive and at most 366 days');
    }
    if (this.running) throw new ServiceError(429, 'simulation_busy', 'A simulation is already running on this replica');
    this.running = true;
    try {
      const proposed = await this.rules.get(versionId);
      const snapshot = compileSnapshot(proposed.id, proposed.rules);
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`set local statement_timeout = '2s'`);
        const rows = await tx.select({
          orderId: orders.id, customerId: orders.customerId, originalVersionId: orders.versionId,
          confirmedAt: orders.confirmedAt, cart: quotes.cart, quoteVersionId: quotes.versionId,
          originalTotalMinor: sql<number>`${orders.result}->'finalTotalMinor'`,
          originalDiscountMinor: sql<number>`${orders.result}->'totalDiscountMinor'`,
          algorithmVersion: quotes.algorithmVersion, visitAt: customerVisits.visitedAt,
        }).from(orders)
          .innerJoin(quotes, eq(quotes.id, orders.quoteId))
          .leftJoin(customerVisits, and(eq(customerVisits.orderId, orders.id),
            eq(customerVisits.customerId, orders.customerId)))
          .where(and(gte(orders.confirmedAt, start), lt(orders.confirmedAt, end)))
          .orderBy(orders.confirmedAt, orders.id).limit(maxOrders + 1);
        const changed = { increased: 0, decreased: 0, unchanged: 0 };
        const skippedByReason: Record<SkipReason, number> = {
          historical_inputs_unavailable: 0, pricing_budget_exceeded: 0, simulation_time_budget_exceeded: 0,
        };
        let originalRevenue = 0n;
        let simulatedRevenue = 0n;
        let originalDiscount = 0n;
        let simulatedDiscount = 0n;
        const deadline = performance.now() + BATCH_BUDGET_MS;
        const details = [];
        for (const {
          orderId, customerId, originalVersionId, confirmedAt, cart, quoteVersionId,
          algorithmVersion, visitAt, originalTotalMinor, originalDiscountMinor,
        } of rows.slice(0, maxOrders)) {
          const pricedAt = confirmedAt.toISOString();
          const identity = { orderId, originalVersionId, pricedAt };
          const skip = (reason: SkipReason) => {
            skippedByReason[reason]++;
            return { ...identity, status: 'skipped' as const, reason };
          };
          if (algorithmVersion !== PRICING_ALGORITHM_VERSION || quoteVersionId !== originalVersionId
            || visitAt?.getTime() !== confirmedAt.getTime()
            || !Number.isSafeInteger(originalTotalMinor) || originalTotalMinor < 0
            || !Number.isSafeInteger(originalDiscountMinor) || originalDiscountMinor < 0) {
            details.push(skip('historical_inputs_unavailable'));
            continue;
          }
          if (performance.now() >= deadline) {
            details.push(skip('simulation_time_budget_exceeded'));
            continue;
          }
          // Confirmation serializes each customer's visits and redemptions. Rebuild against
          // proposed rule IDs from the pre-purchase ledger, excluding this order's own records.
          const customer = await readCustomerHistory(tx, customerId, confirmedAt, snapshot.rules, true);
          try {
            const result = this.quoteService.price(cart, { pricedAt, customer }, snapshot);
            const simulatedTotalMinor = result.finalTotalMinor;
            const revenueDifferenceMinor = simulatedTotalMinor - originalTotalMinor;
            changed[revenueDifferenceMinor > 0 ? 'increased' : revenueDifferenceMinor < 0 ? 'decreased' : 'unchanged']++;
            originalRevenue += BigInt(originalTotalMinor);
            simulatedRevenue += BigInt(simulatedTotalMinor);
            originalDiscount += BigInt(originalDiscountMinor);
            simulatedDiscount += BigInt(result.totalDiscountMinor);
            details.push({
              ...identity, status: 'simulated' as const, originalTotalMinor, simulatedTotalMinor, revenueDifferenceMinor,
              originalDiscountMinor, simulatedDiscountMinor: result.totalDiscountMinor,
            });
          } catch (error) {
            if (!(error instanceof SearchBudgetExceededError || error instanceof GenerationBudgetExceededError)) throw error;
            details.push(skip('pricing_budget_exceeded'));
          }
          await setImmediate();
        }
        const simulated = changed.increased + changed.decreased + changed.unchanged;
        const delta = simulatedRevenue - originalRevenue;
        return {
          versionId: proposed.id, from: start.toISOString(), to: end.toISOString(), hasMore: rows.length > maxOrders,
          examined: details.length, simulated, skipped: details.length - simulated, skippedByReason, changed,
          originalRevenueMinor: String(originalRevenue), simulatedRevenueMinor: String(simulatedRevenue),
          originalTotalDiscountMinor: String(originalDiscount), simulatedTotalDiscountMinor: String(simulatedDiscount),
          revenueDifferenceMinor: String(delta), revenueDifferencePercent: percent(delta, originalRevenue), details,
        };
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    } finally {
      this.running = false;
    }
  }
}
