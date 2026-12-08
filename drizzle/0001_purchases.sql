CREATE TABLE customers (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE orders (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES customers(id),
  quote_id uuid NOT NULL UNIQUE REFERENCES quotes(id),
  branch_id text,
  version_id uuid NOT NULL REFERENCES rule_versions(id),
  result jsonb NOT NULL,
  confirmed_at timestamptz(3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE customer_visits (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES customers(id),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id),
  branch_id text,
  visited_at timestamptz(3) NOT NULL
);
--> statement-breakpoint
CREATE INDEX customer_visits_history_idx ON customer_visits (customer_id, visited_at);
--> statement-breakpoint
CREATE TABLE redemptions (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES customers(id),
  rule_id text NOT NULL,
  order_id uuid NOT NULL REFERENCES orders(id),
  quote_id uuid NOT NULL REFERENCES quotes(id),
  version_id uuid NOT NULL REFERENCES rule_versions(id),
  redeemed_at timestamptz(3) NOT NULL,
  CONSTRAINT redemptions_order_rule_key UNIQUE (order_id, rule_id)
);
--> statement-breakpoint
CREATE INDEX redemptions_history_idx ON redemptions (customer_id, rule_id, redeemed_at);
--> statement-breakpoint
CREATE TABLE confirmation_keys (
  key text PRIMARY KEY,
  quote_id uuid NOT NULL REFERENCES quotes(id),
  branch_id text,
  order_id uuid REFERENCES orders(id),
  replacement_quote_id uuid REFERENCES quotes(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT confirmation_keys_one_result CHECK ((order_id IS NULL) <> (replacement_quote_id IS NULL))
);
--> statement-breakpoint
CREATE FUNCTION protect_purchase_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'purchase history is immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_immutable BEFORE UPDATE OR DELETE ON orders
FOR EACH ROW EXECUTE FUNCTION protect_purchase_history();
--> statement-breakpoint
CREATE TRIGGER customer_visit_immutable BEFORE UPDATE OR DELETE ON customer_visits
FOR EACH ROW EXECUTE FUNCTION protect_purchase_history();
--> statement-breakpoint
CREATE TRIGGER redemption_immutable BEFORE UPDATE OR DELETE ON redemptions
FOR EACH ROW EXECUTE FUNCTION protect_purchase_history();
--> statement-breakpoint
CREATE TRIGGER confirmation_key_immutable BEFORE UPDATE OR DELETE ON confirmation_keys
FOR EACH ROW EXECUTE FUNCTION protect_purchase_history();
