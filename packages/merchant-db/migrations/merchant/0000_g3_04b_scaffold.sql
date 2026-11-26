CREATE TABLE merchant.scaffold_items (
  id text PRIMARY KEY,
  label text NOT NULL
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON merchant.scaffold_items TO merchant_runtime;
