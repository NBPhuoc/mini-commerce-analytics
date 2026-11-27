import type pg from 'pg';

export function reportIdlePoolErrors(
  pool: pg.Pool | null,
  database: 'merchant' | 'mock_payment',
): void {
  pool?.on('error', () => {
    console.error(
      JSON.stringify({ event: 'database.idle_client_error', database }),
    );
  });
}
