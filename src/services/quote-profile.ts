import { AsyncLocalStorage } from 'node:async_hooks';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { FastifyInstance } from 'fastify';

type Spans = Map<string, number>;
const current = new AsyncLocalStorage<Spans>();

export function profileStart(): number | undefined {
  return current.getStore() ? performance.now() : undefined;
}

export function recordSpan(name: string, started: number | undefined): void {
  if (started === undefined) return;
  const spans = current.getStore();
  if (spans) spans.set(name, (spans.get(name) ?? 0) + performance.now() - started);
}

export async function profileAsync<T>(name: string, action: () => Promise<T>): Promise<T> {
  const started = profileStart();
  try {
    return await action();
  } finally {
    recordSpan(name, started);
  }
}

export function observePricingStage(): ((name: string, ms: number) => void) | undefined {
  const spans = current.getStore();
  return spans ? (name, ms) => spans.set(name, ms) : undefined;
}

export function registerQuoteProfiling(app: FastifyInstance, sampleEvery: number): void {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const reset = setInterval(() => delay.reset(), 5_000);
  reset.unref();
  let requests = 0;
  const arrived = new WeakMap<object, { started: number; spans: Spans; serialization?: number }>();
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.method !== 'POST' || request.routeOptions.url !== '/quotes'
      || ++requests % sampleEvery !== 0) return done();
    arrived.set(request, { started: performance.now(), spans: new Map() });
    done();
  });
  app.addHook('preHandler', (request, _reply, done) => {
    const state = arrived.get(request);
    if (!state) return done();
    state.spans.set('http_input', performance.now() - state.started);
    current.run(state.spans, done);
  });
  app.addHook('preSerialization', (request, _reply, _payload, done) => {
    const state = arrived.get(request);
    if (state) state.serialization = performance.now();
    done();
  });
  app.addHook('onSend', (request, reply, _payload, done) => {
    const state = arrived.get(request);
    if (state) {
      const { spans } = state;
      if (state.serialization !== undefined) spans.set('response_serialization', performance.now() - state.serialization);
      spans.set('service', performance.now() - state.started);
      spans.set('event_loop_p95', delay.percentile(95) / 1e6);
      reply.header('x-quote-profile', [...spans].map(([name, ms]) => `${name}=${ms.toFixed(3)}`).join(','));
    }
    done();
  });
  app.addHook('onClose', (instance, done) => {
    clearInterval(reset);
    delay.disable();
    done();
  });
}
