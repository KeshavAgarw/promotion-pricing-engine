import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

describe('GET /health', () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    app = buildApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns HTTP 200', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
  });

  it('returns the health status as JSON', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.headers['content-type']).toMatch(/^application\/json\b/);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});
