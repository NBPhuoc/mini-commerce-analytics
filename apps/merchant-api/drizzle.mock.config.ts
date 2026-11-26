import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/mock-payment-gateway/infrastructure/schema.ts',
  out: './src/modules/mock-payment-gateway/infrastructure/migrations',
  schemaFilter: ['mock_payment'],
  migrations: { schema: 'mock_payment', table: '__drizzle_migrations' },
});
