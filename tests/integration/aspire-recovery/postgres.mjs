// The caller owns both clusters and quiesces metadata writers during restore.
// Only the database-local postgres superuser is used; no role passwords are read.
const markerPattern = /^[0-9a-f]{32}$/;

function table(marker) {
  if (!markerPattern.test(marker)) throw new Error('Invalid recovery marker');
  return `recovery_${marker}`;
}

async function databases(ctx) {
  const analytics = await ctx.docker([
    'exec',
    ctx.containers.analytics,
    'printenv',
    'POSTGRES_DB',
  ]);
  if (!/^analytics_[0-9a-f]{24}$/.test(analytics)) {
    throw new Error('Invalid analytics database name');
  }
  return {
    oltp: [ctx.containers.oltp, 'mec'],
    analytics: [ctx.containers.analytics, analytics],
    dagster: [ctx.containers.analytics, 'dagster'],
    metabase: [ctx.containers.analytics, 'metabase'],
  };
}

async function sql(ctx, container, database, statement) {
  return ctx.docker(
    [
      'exec',
      '-i',
      container,
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      database,
      '-qAt',
    ],
    { input: statement },
  );
}

export async function seedPostgres(ctx, marker) {
  const name = table(marker);
  const db = await databases(ctx);
  await sql(
    ctx,
    ...db.oltp,
    `
    BEGIN;
    SET LOCAL ROLE merchant_migrator;
    CREATE TABLE merchant.${name} (marker text PRIMARY KEY);
    INSERT INTO merchant.${name} VALUES ('${marker}');
    GRANT SELECT, INSERT ON merchant.${name} TO merchant_runtime;
    RESET ROLE;
    SET LOCAL ROLE mock_migrator;
    CREATE TABLE mock_payment.${name} (marker text PRIMARY KEY);
    INSERT INTO mock_payment.${name} VALUES ('${marker}');
    GRANT SELECT, INSERT ON mock_payment.${name} TO mock_runtime;
    COMMIT;
  `,
  );
  await sql(
    ctx,
    ...db.analytics,
    `
    BEGIN;
    SET LOCAL ROLE analytics_publisher;
    CREATE TABLE published.${name} (marker text PRIMARY KEY);
    INSERT INTO published.${name} VALUES ('${marker}');
    GRANT SELECT ON published.${name} TO analytics_bi;
    COMMIT;
  `,
  );
}

export async function seedPilotMetadataPostgres(ctx, marker) {
  const name = table(marker);
  const db = await databases(ctx);
  for (const key of ['dagster', 'metabase']) {
    await sql(
      ctx,
      ...db[key],
      `
      BEGIN;
      CREATE TABLE public.${name} (marker text PRIMARY KEY);
      INSERT INTO public.${name} VALUES ('${marker}');
      REVOKE ALL ON public.${name} FROM PUBLIC;
      COMMIT;
    `,
    );
  }
}

export async function backupPostgres(ctx) {
  const db = await databases(ctx);
  const files = {};
  for (const [key, [container, database]] of Object.entries(db)) {
    files[key] = await ctx.docker(
      [
        'exec',
        container,
        'pg_dump',
        '-U',
        'postgres',
        '-Fc',
        '-d',
        database,
        ...(key === 'oltp'
          ? ['--exclude-table-data=merchant.pilot_diagnostics']
          : []),
        ...(key === 'metabase'
          ? [
              // Login history references the session rows that are not portable.
              '--exclude-table-data=public.core_session',
              '--exclude-table-data=public.login_history',
            ]
          : []),
      ],
      { encoding: null },
    );
    if (!Buffer.isBuffer(files[key]) || files[key].length === 0) {
      throw new Error(`Empty PostgreSQL backup: ${key}`);
    }
  }
  return files;
}

export async function verifyFreshPostgres(ctx, marker) {
  const name = table(marker);
  const db = await databases(ctx);
  for (const [key, schemas] of [
    ['oltp', ['merchant', 'mock_payment']],
    ['analytics', ['published']],
  ]) {
    for (const schema of schemas) {
      const exists = await sql(
        ctx,
        ...db[key],
        `SELECT to_regclass('${schema}.${name}') IS NOT NULL;`,
      );
      if (exists !== 'f')
        throw new Error(`Recovery marker already exists in ${schema}`);
    }
  }
}

export async function restorePostgres(ctx, files) {
  const db = await databases(ctx);
  for (const key of Object.keys(db)) {
    if (!Buffer.isBuffer(files?.[key]) || files[key].length === 0) {
      throw new Error(`Invalid PostgreSQL backup: ${key}`);
    }
  }
  for (const [key, [container, database]] of Object.entries(db)) {
    try {
      await ctx.docker(
        [
          'exec',
          '-i',
          container,
          'pg_restore',
          '-U',
          'postgres',
          '-d',
          database,
          '--clean',
          '--if-exists',
          '--single-transaction',
          '--exit-on-error',
        ],
        { input: files[key] },
      );
    } catch (error) {
      throw new Error(`Could not restore ${key}: ${error.message}`, {
        cause: error,
      });
    }
  }
}

// Exercise permissions under the actual non-superuser roles, not just ACL text.
function deny(role, command) {
  return `
    BEGIN
      PERFORM set_config('role', '${role}', true);
      EXECUTE '${command.replaceAll("'", "''")}';
      RAISE EXCEPTION 'Expected permission denial for ${role}';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM set_config('role', 'postgres', true);
  `;
}

function verifyTable(schema, name, marker, owner, reader) {
  return `
    DO $check$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_roles r ON r.oid = c.relowner
        WHERE n.nspname = '${schema}' AND c.relname = '${name}' AND r.rolname = '${owner}'
      ) THEN RAISE EXCEPTION 'Missing relation or incorrect owner'; END IF;
      PERFORM set_config('role', '${reader}', true);
      IF (SELECT count(*) FROM ${schema}.${name} WHERE marker = '${marker}') <> 1
        THEN RAISE EXCEPTION 'Missing recovery marker'; END IF;
      PERFORM set_config('role', 'postgres', true);
    END $check$;
  `;
}

export async function verifyPostgres(ctx, marker) {
  const name = table(marker);
  const db = await databases(ctx);
  await sql(
    ctx,
    ...db.oltp,
    `
    ${verifyTable('merchant', name, marker, 'merchant_migrator', 'merchant_runtime')}
    ${verifyTable('mock_payment', name, marker, 'mock_migrator', 'mock_runtime')}
    BEGIN;
    SET LOCAL ROLE merchant_runtime;
    INSERT INTO merchant.${name} VALUES ('write-proof');
    RESET ROLE;
    SET LOCAL ROLE mock_runtime;
    INSERT INTO mock_payment.${name} VALUES ('write-proof');
    ROLLBACK;
    DO $denials$ BEGIN
      ${deny('merchant_runtime', `SELECT * FROM mock_payment.${name}`)}
      ${deny('merchant_runtime', `INSERT INTO mock_payment.${name} VALUES ('denied')`)}
      ${deny('mock_runtime', `SELECT * FROM merchant.${name}`)}
      ${deny('mock_runtime', `INSERT INTO merchant.${name} VALUES ('denied')`)}
    END $denials$;
  `,
  );
  await sql(
    ctx,
    ...db.analytics,
    `
    ${verifyTable('published', name, marker, 'analytics_publisher', 'analytics_bi')}
    DO $denials$ BEGIN
      ${deny('analytics_bi', `INSERT INTO published.${name} VALUES ('denied')`)}
      ${deny('analytics_loader', `SELECT * FROM published.${name}`)}
      ${deny('analytics_loader', `INSERT INTO published.${name} VALUES ('denied')`)}
    END $denials$;
  `,
  );
  for (const [key, owner] of [
    ['dagster', 'dagster_storage'],
    ['metabase', 'metabase_metadata'],
  ]) {
    const actual = await sql(
      ctx,
      ...db[key],
      'SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database();',
    );
    if (actual !== owner) throw new Error(`Incorrect ${key} database owner`);
  }
}
