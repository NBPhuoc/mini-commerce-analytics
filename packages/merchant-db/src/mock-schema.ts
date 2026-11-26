import { pgSchema, text } from 'drizzle-orm/pg-core';

export const mockPayment = pgSchema('mock_payment');
export const schemaMarker = mockPayment.table('schema_marker', {
  version: text('version').primaryKey(),
});
