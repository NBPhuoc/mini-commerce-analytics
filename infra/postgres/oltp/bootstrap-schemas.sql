REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS merchant AUTHORIZATION merchant_migrator;
CREATE SCHEMA IF NOT EXISTS mock_payment AUTHORIZATION mock_migrator;
REVOKE ALL ON SCHEMA merchant, mock_payment FROM PUBLIC;
GRANT USAGE ON SCHEMA merchant TO merchant_runtime, merchant_extractor;
GRANT USAGE ON SCHEMA mock_payment TO mock_runtime;
