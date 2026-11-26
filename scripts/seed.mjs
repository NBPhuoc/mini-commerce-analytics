import pg from '../packages/merchant-db/node_modules/pg/lib/index.js';

if (!process.env.MERCHANT_DATABASE_URL) throw new Error('MERCHANT_DATABASE_URL is required');
const client = new pg.Client({ connectionString: process.env.MERCHANT_DATABASE_URL });
try {
  await client.connect();
  const identity = await client.query('SELECT current_user AS role');
  if (identity.rows[0].role !== 'merchant_runtime') throw new Error('Seed requires merchant_runtime');
  await client.query("INSERT INTO merchant.scaffold_items (id, label) VALUES ('g3-04b-synthetic', 'Synthetic scaffold') ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label WHERE merchant.scaffold_items.label IS DISTINCT FROM EXCLUDED.label");
  console.log('Synthetic scaffold seed applied');
} catch (error) {
  console.error(`Seed failed: ${error.code ?? error.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
