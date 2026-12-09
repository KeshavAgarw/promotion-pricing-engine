import { sql } from 'drizzle-orm';
import { boolean, check, index, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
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

export const customers = pgTable('customers', {
  id: uuid('id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const orders = pgTable('orders', {
  id: uuid('id').primaryKey(),
  customerId: uuid('customer_id').notNull().references(() => customers.id),
  quoteId: uuid('quote_id').notNull().unique().references(() => quotes.id),
  branchId: text('branch_id'),
  versionId: uuid('version_id').notNull().references(() => ruleVersions.id),
  result: jsonb('result').$type<ReturnType<typeof priceCart>>().notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true, precision: 3 }).notNull(),
}, (table) => [index('orders_confirmed_at_id_idx').on(table.confirmedAt, table.id)]);

export const customerVisits = pgTable('customer_visits', {
  id: uuid('id').primaryKey(),
  customerId: uuid('customer_id').notNull().references(() => customers.id),
  orderId: uuid('order_id').notNull().unique().references(() => orders.id),
  branchId: text('branch_id'),
  visitedAt: timestamp('visited_at', { withTimezone: true, precision: 3 }).notNull(),
}, (table) => [index('customer_visits_history_idx').on(table.customerId, table.visitedAt)]);

export const redemptions = pgTable('redemptions', {
  id: uuid('id').primaryKey(),
  customerId: uuid('customer_id').notNull().references(() => customers.id),
  ruleId: text('rule_id').notNull(),
  orderId: uuid('order_id').notNull().references(() => orders.id),
  quoteId: uuid('quote_id').notNull().references(() => quotes.id),
  versionId: uuid('version_id').notNull().references(() => ruleVersions.id),
  redeemedAt: timestamp('redeemed_at', { withTimezone: true, precision: 3 }).notNull(),
}, (table) => [
  unique('redemptions_order_rule_key').on(table.orderId, table.ruleId),
  index('redemptions_history_idx').on(table.customerId, table.ruleId, table.redeemedAt),
]);

export const confirmationKeys = pgTable('confirmation_keys', {
  key: text('key').primaryKey(),
  quoteId: uuid('quote_id').notNull().references(() => quotes.id),
  branchId: text('branch_id'),
  orderId: uuid('order_id').references(() => orders.id),
  replacementQuoteId: uuid('replacement_quote_id').references(() => quotes.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check('confirmation_keys_one_result', sql`(${table.orderId} IS NULL) <> (${table.replacementQuoteId} IS NULL)`),
]);
