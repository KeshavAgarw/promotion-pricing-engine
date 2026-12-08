CREATE TABLE rule_versions (
  id uuid PRIMARY KEY,
  rules jsonb NOT NULL CONSTRAINT rule_versions_rules_array CHECK (jsonb_typeof(rules) = 'array'),
  content_hash text NOT NULL CONSTRAINT rule_versions_hash_format CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
--> statement-breakpoint
CREATE TABLE active_version (
  singleton boolean PRIMARY KEY DEFAULT true CONSTRAINT active_version_singleton CHECK (singleton),
  version_id uuid REFERENCES rule_versions(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO active_version (singleton) VALUES (true);
--> statement-breakpoint
CREATE TABLE quotes (
  id uuid PRIMARY KEY,
  version_id uuid NOT NULL REFERENCES rule_versions(id),
  cart jsonb NOT NULL,
  context jsonb NOT NULL,
  result jsonb NOT NULL,
  algorithm_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX quotes_version_id_idx ON quotes (version_id);
--> statement-breakpoint
CREATE FUNCTION protect_rule_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'historical rule versions cannot be deleted';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.rules IS DISTINCT FROM OLD.rules
      OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
      OR (OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at) THEN
    RAISE EXCEPTION 'historical rule versions are immutable';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER rule_version_immutable BEFORE UPDATE OR DELETE ON rule_versions
FOR EACH ROW EXECUTE FUNCTION protect_rule_version();
--> statement-breakpoint
CREATE FUNCTION protect_quote() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'historical quotes are immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER quote_immutable BEFORE UPDATE ON quotes
FOR EACH ROW EXECUTE FUNCTION protect_quote();
