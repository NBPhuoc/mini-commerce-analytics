import { index, pgSchema, text } from 'drizzle-orm/pg-core';

export const merchant = pgSchema('merchant');
export const scaffoldItems = merchant.table(
  'scaffold_items',
  {
    id: text('id').primaryKey(),
    label: text('label').notNull(),
  },
  (table) => [index('scaffold_items_label_idx').on(table.label)],
);
