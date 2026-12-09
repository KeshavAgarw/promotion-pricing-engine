import Fastify, { type FastifyServerOptions } from 'fastify';
import type { Database } from './db/client.js';
import { GenerationBudgetExceededError } from './engine/candidate-generator.js';
import { SearchBudgetExceededError } from './engine/optimizer.js';
import { healthRoutes } from './routes/health.js';
import { purchaseRoutes } from './routes/purchases.js';
import { CustomerService } from './services/customer-service.js';
import { PurchaseService } from './services/purchase-service.js';
import { pricingRoutes } from './routes/pricing.js';
import { QuoteService, type QuoteServiceOptions } from './services/quote-service.js';
import { registerQuoteProfiling } from './services/quote-profile.js';
import { RuleService } from './services/rule-service.js';
import { SimulationService } from './services/simulation-service.js';
import { ServiceError } from './services/service-error.js';

export function buildApp(
  options: FastifyServerOptions = {},
  dependencies?: {
    db: Database;
    quoteOptions?: QuoteServiceOptions;
    observeCustomerLockMs?: (duration: number) => void;
    instanceId?: string;
    profileEvery?: number;
    poolStats?: () => { active: number; waiting: number; limit: number };
  },
) {
  const app = Fastify({
    ...options,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ServiceError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof SearchBudgetExceededError || error instanceof GenerationBudgetExceededError) {
      return reply.code(422).send({ error: { code: 'pricing_budget_exceeded', message: error.message } });
    }
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: { code: 'invalid_request', message: error.message } });
    }
    request.log.error({ err: error }, 'Request failed');
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Request could not be completed' } });
  });
  if (dependencies?.instanceId) {
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-instance-id', dependencies.instanceId);
      const stats = dependencies.poolStats?.();
      if (stats) {
        reply.header('x-pool-active', stats.active);
        reply.header('x-pool-waiting', stats.waiting);
        reply.header('x-pool-limit', stats.limit);
      }
    });
  }
  if (dependencies?.profileEvery) registerQuoteProfiling(app, dependencies.profileEvery);
  app.register(healthRoutes);
  if (dependencies) {
    const rules = new RuleService(dependencies.db);
    const customers = new CustomerService(dependencies.db);
    const quotes = new QuoteService(dependencies.db, rules, customers, dependencies.quoteOptions);
    const purchases = new PurchaseService(dependencies.db, rules, quotes, dependencies.observeCustomerLockMs);
    app.addHook('onReady', async () => rules.recoverActive());
    app.register(pricingRoutes, { rules, quotes, simulation: new SimulationService(dependencies.db, rules, quotes) });
    app.register(purchaseRoutes, { customers, purchases });
  }
  return app;
}
