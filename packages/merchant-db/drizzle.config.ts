import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations/merchant',
  schemaFilter: ['merchant'],
  migrations: { schema: 'merchant', table: '__drizzle_migrations' },
});
