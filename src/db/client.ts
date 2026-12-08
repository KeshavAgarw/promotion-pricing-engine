import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { profileStart, recordSpan } from '../services/quote-profile.js';

type ConnectCallback = Parameters<Pool['connect']>[0];

class ProfiledPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback) {
    const started = profileStart();
    if (!callback) {
      const pending = super.connect();
      return started === undefined ? pending : pending.finally(() => recordSpan('pool_acquire', started));
    }
    if (started === undefined) return super.connect(callback);
    super.connect(AsyncLocalStorage.bind((error, client, done) => {
      recordSpan('pool_acquire', started);
      callback(error, client, done);
    }));
  }
}

export function createDatabase(connectionString: string) {
  const pool = new ProfiledPool({ connectionString, connectionTimeoutMillis: 5_000 });
  const db = drizzle(pool);

  return { db, pool };
}

export type Database = ReturnType<typeof createDatabase>['db'];
