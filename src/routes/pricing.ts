import type { FastifyPluginAsync } from 'fastify';
import type { QuoteService } from '../services/quote-service.js';
import type { RuleService } from '../services/rule-service.js';

interface PricingRoutesOptions {
  rules: RuleService;
  quotes: QuoteService;
}

const idParams = {
  type: 'object', required: ['id'],
  properties: { id: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' } },
};

const createRules = {
  type: 'object', required: ['rules'], additionalProperties: false,
  properties: { rules: { type: 'array' } },
};
const createQuote = {
  type: 'object', required: ['cart'], additionalProperties: false,
  properties: { cart: { type: 'object' }, customerId: { type: 'string', pattern: '\\S', maxLength: 200 } },
};

export const pricingRoutes: FastifyPluginAsync<PricingRoutesOptions> = async (app, { rules, quotes }) => {
  app.post<{ Body: { rules: unknown } }>('/rules/versions', { schema: { body: createRules } },
    async (request, reply) => reply.code(201).send(await rules.create(request.body.rules)));
  app.post<{ Params: { id: string } }>('/rules/versions/:id/publish', { schema: { params: idParams } },
    async (request) => rules.publish(request.params.id));
  app.get<{ Params: { id: string } }>('/rules/versions/:id', { schema: { params: idParams } },
    async (request) => rules.get(request.params.id));
  app.get('/rules/active', async () => rules.getActive());
  app.post<{ Body: { cart: unknown; customerId?: string } }>('/quotes', { schema: { body: createQuote } },
    async (request, reply) => reply.code(201).send(await quotes.create(request.body.cart, request.body.customerId)));
  app.get<{ Params: { id: string } }>('/quotes/:id', { schema: { params: idParams } },
    async (request) => quotes.get(request.params.id));
  app.get<{ Params: { id: string } }>('/quotes/:id/replay', { schema: { params: idParams } },
    async (request) => quotes.replay(request.params.id));
};
