DO $$
BEGIN
  ALTER TABLE quotes ALTER COLUMN result SET COMPRESSION lz4;
EXCEPTION
  WHEN feature_not_supported OR invalid_parameter_value THEN
    RAISE NOTICE 'LZ4 quote compression is unavailable; keeping the existing PostgreSQL compression';
END;
$$;
