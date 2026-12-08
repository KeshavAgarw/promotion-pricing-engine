import { sql } from 'drizzle-orm';
import { boolean, check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { priceCart } from '../engine/price-cart.js';
import type { Cart } from '../types/cart.js';
import type { PricingContext } from '../types/pricing.js';
import type { PromotionRule } from '../types/promotion.js';

export const ruleVersions = pgTable('rule_versions', {
  id: uuid('id').primaryKey(),
  rules: jsonb('rules').$type<readonly PromotionRule[]>().notNull(),
  contentHash: text('content_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (table) => [
  check('rule_versions_hash_format', sql`${table.contentHash} ~ '^[0-9a-f]{64}$'`),
  check('rule_versions_rules_array', sql`jsonb_typeof(${table.rules}) = 'array'`),
]);

export const activeVersion = pgTable('active_version', {
  singleton: boolean('singleton').default(true).primaryKey(),
  versionId: uuid('version_id').references(() => ruleVersions.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [check('active_version_singleton', sql`${table.singleton}`)]);

export const quotes = pgTable('quotes', {
  id: uuid('id').primaryKey(),
  versionId: uuid('version_id').notNull().references(() => ruleVersions.id),
  cart: jsonb('cart').$type<Cart>().notNull(),
  context: jsonb('context').$type<PricingContext>().notNull(),
  result: jsonb('result').$type<ReturnType<typeof priceCart>>().notNull(),
  algorithmVersion: text('algorithm_version').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [index('quotes_version_id_idx').on(table.versionId)]);
