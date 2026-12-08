import { sql } from 'drizzle-orm';
import { buildApp } from './app.js';
import { createDatabase } from './db/client.js';

const app = buildApp({ logger: true });

try {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }

  const { db, pool } = createDatabase(databaseUrl);
  pool.on('error', (error) => app.log.error({ err: error }, 'Idle PostgreSQL connection failed'));
  app.addHook('onClose', async () => pool.end());

  await db.execute(sql`select 1`);
  await app.listen({ host: process.env.HOST ?? '127.0.0.1', port });

  const shutdown = () => {
    void app.close().catch((error: unknown) => {
      app.log.error({ err: error }, 'Shutdown failed');
      process.exitCode = 1;
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  app.log.error({ err: error }, 'Startup failed');
  process.exitCode = 1;
  await app.close();
}
