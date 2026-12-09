import type { FastifyPluginAsync } from 'fastify';
import type { QuoteService } from '../services/quote-service.js';
import { UUID_PATTERN } from '../services/customer-service.js';
import type { RuleService } from '../services/rule-service.js';

import { MAX_SIMULATION_ORDERS, type SimulationService } from '../services/simulation-service.js';

interface PricingRoutesOptions {
  rules: RuleService;
  quotes: QuoteService;
  simulation: SimulationService;
}

export const idParams = {
  type: 'object', required: ['id'],
  properties: { id: { type: 'string', pattern: UUID_PATTERN } },
};

const createRules = {
  type: 'object', required: ['rules'], additionalProperties: false,
  properties: { rules: { type: 'array' } },
};
const createQuote = {
  type: 'object', required: ['cart'], additionalProperties: false,
  properties: { cart: { type: 'object' }, customerId: { type: 'string', pattern: '\\S', maxLength: 200 } },
};

export const pricingRoutes: FastifyPluginAsync<PricingRoutesOptions> = async (app, { rules, quotes, simulation }) => {
  app.post<{ Body: { rules: unknown } }>('/rules/versions', { schema: { body: createRules } },
    async (request, reply) => reply.code(201).send(await rules.create(request.body.rules)));
  app.post<{ Params: { id: string } }>('/rules/versions/:id/publish', { schema: { params: idParams } },
    async (request) => rules.publish(request.params.id));
  app.post<{ Params: { id: string }; Body: { from: string; to: string; maxOrders: number } }>(
    '/rules/versions/:id/simulate', {
      schema: {
        params: idParams,
        body: {
          type: 'object', required: ['from', 'to', 'maxOrders'], additionalProperties: false,
          properties: {
            from: { type: 'string', maxLength: 24 },
            to: { type: 'string', maxLength: 24 },
            maxOrders: { type: 'integer', minimum: 1, maximum: MAX_SIMULATION_ORDERS },
          },
        },
      },
    }, async (request) => simulation.simulate(request.params.id, request.body));
  app.get<{ Params: { id: string } }>('/rules/versions/:id', { schema: { params: idParams } },
    async (request) => rules.get(request.params.id));
  app.get('/rules/active', async () => rules.getActive());
  app.post<{ Body: { cart: unknown; customerId?: string } }>('/quotes', { schema: { body: createQuote } },
    async (request, reply) => {
      const quote = await quotes.create(request.body.cart, request.body.customerId, (ms) => {
        reply.header('server-timing', `active_lookup;dur=${ms.toFixed(3)}`);
      });
      return reply.code(201).send(quote);
    });
  app.get<{ Params: { id: string } }>('/quotes/:id', { schema: { params: idParams } },
    async (request) => quotes.get(request.params.id));
  app.get<{ Params: { id: string } }>('/quotes/:id/replay', { schema: { params: idParams } },
    async (request) => quotes.replay(request.params.id));
};
