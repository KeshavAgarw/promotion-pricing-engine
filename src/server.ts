import { buildApp } from './app.js';
import { createDatabase } from './db/client.js';
import { migrateDatabase } from './db/migrate.js';

let app: ReturnType<typeof buildApp> | undefined;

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
  const server = buildApp({ logger: true }, {
    db,
    instanceId: process.env.INSTANCE_ID ?? 'local',
    profileEvery: Number(process.env.QUOTE_PROFILE_EVERY ?? 0),
    poolStats: () => ({
      active: pool.totalCount - pool.idleCount,
      waiting: pool.waitingCount,
      limit: pool.options.max,
    }),
  });
  app = server;
  pool.on('error', (error) => server.log.error({ err: error }, 'Idle PostgreSQL connection failed'));
  server.addHook('onClose', async () => pool.end());

  await migrateDatabase(pool);
  await server.listen({ host: process.env.HOST ?? '127.0.0.1', port });

  const shutdown = () => {
    void server.close().catch((error: unknown) => {
      server.log.error({ err: error }, 'Shutdown failed');
      process.exitCode = 1;
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  if (app) app.log.error({ err: error }, 'Startup failed');
  else console.error('Startup failed', error);
  process.exitCode = 1;
  await app?.close();
}
