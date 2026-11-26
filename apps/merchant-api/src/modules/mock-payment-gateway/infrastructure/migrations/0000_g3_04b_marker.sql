CREATE TABLE mock_payment.schema_marker (version text PRIMARY KEY);
--> statement-breakpoint
INSERT INTO mock_payment.schema_marker (version) VALUES ('g3-04b');
--> statement-breakpoint
GRANT SELECT ON mock_payment.schema_marker TO mock_runtime;
