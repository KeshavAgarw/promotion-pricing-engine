import type { FastifyPluginAsync } from 'fastify';
import type { CustomerService } from '../services/customer-service.js';
import type { PurchaseService } from '../services/purchase-service.js';
import { idParams } from './pricing.js';

interface PurchaseRoutesOptions {
  customers: CustomerService;
  purchases: PurchaseService;
}

const redeemSchema = {
  params: idParams,
  headers: {
    type: 'object', required: ['idempotency-key'],
    properties: { 'idempotency-key': { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' } },
  },
  body: {
    type: 'object', additionalProperties: false,
    properties: { branchId: { type: 'string', pattern: '\\S', maxLength: 100 } },
  },
};

export const purchaseRoutes: FastifyPluginAsync<PurchaseRoutesOptions> = async (app, { customers, purchases }) => {
  app.post('/customers', { schema: { body: { type: 'object', additionalProperties: false } } },
    async (_request, reply) => reply.code(201).send(await customers.create()));
  app.get<{ Params: { id: string } }>('/customers/:id', { schema: { params: idParams } },
    async (request) => customers.get(request.params.id));
  app.post<{ Params: { id: string }; Headers: { 'idempotency-key': string }; Body: { branchId?: string } }>(
    '/quotes/:id/redeem', { schema: redeemSchema }, async (request, reply) => {
      const result = await purchases.confirm(
        request.params.id, request.headers['idempotency-key'], request.body?.branchId ?? null,
        (ms) => { reply.header('server-timing', `customer_lock;dur=${ms.toFixed(3)}`); },
      );
      if (result.status === 'reconfirmation_required') {
        return reply.code(409).send({
          ...result,
          error: { code: result.status, message: 'Pricing changed; review and confirm the replacement quote' },
        });
      }
      return reply.code(201).send(result);
    },
  );
  app.get<{ Params: { id: string } }>('/orders/:id', { schema: { params: idParams } },
    async (request) => purchases.get(request.params.id));
};
