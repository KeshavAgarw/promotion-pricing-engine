import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Pool } from 'pg';

export async function migrateDatabase(pool: Pool): Promise<void> {
  const connection = await pool.connect();
  try {
    // Session-level lock covers the migration journal check and transaction.
    await connection.query('select pg_advisory_lock(51752301)');
    try {
      await migrate(drizzle(connection), {
        migrationsFolder: fileURLToPath(new URL('../../drizzle/', import.meta.url)),
      });
    } finally {
      await connection.query('select pg_advisory_unlock(51752301)');
    }
  } finally {
    connection.release();
  }
}
