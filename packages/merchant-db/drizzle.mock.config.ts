import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/mock-schema.ts',
  out: './migrations/mock',
  schemaFilter: ['mock_payment'],
  migrations: { schema: 'mock_payment', table: '__drizzle_migrations' },
});
