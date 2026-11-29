import { spawnSync } from 'node:child_process';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const sql = `BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
WITH aged AS (
  UPDATE merchant.sessions
  SET created_at = statement_timestamp() - interval '2 days',
      expires_at = statement_timestamp() - interval '1 day'
  WHERE id = :'sid'::uuid AND account_id = :'account'::uuid
    AND revoked_at IS NULL AND expires_at > statement_timestamp()
  RETURNING 1
)
SELECT 1 / count(*)::integer FROM aged;
COMMIT;
`;

function docker(args, input) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    input,
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) throw new Error('Docker operation failed');
  return result.stdout;
}

export function sessionClaims(session) {
  try {
    const parts = session.accessToken.split('.');
    if (parts.length !== 3) throw new Error();
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (
      !uuid.test(claims.sub) ||
      !uuid.test(claims.sid) ||
      claims.sub !== session.profile.id ||
      !Number.isInteger(claims.exp) ||
      claims.exp <= Math.floor(Date.now() / 1000) + 10
    )
      throw new Error();
    return { account: claims.sub, sid: claims.sid };
  } catch {
    throw new Error('Invalid synthetic session');
  }
}

export function expireOwnedSession(session, env = process.env, run = docker) {
  const { account, sid } = sessionClaims(session);
  const id = env.MEC_M1_POSTGRES_ID;
  const runId = env.MEC_M1_RUN_ID;
  if (
    env.APP_PROFILE !== 'core' ||
    env.MEC_TEST_MEMORY_STORAGE !== '1' ||
    !/^[0-9a-f]{64}$/u.test(id ?? '') ||
    !/^[0-9a-f]{24}$/u.test(runId ?? '')
  )
    throw new Error('Invalid M1 database ownership');
  let containers;
  try {
    containers = JSON.parse(run(['inspect', id]));
  } catch {
    throw new Error('M1 database inspection failed');
  }
  if (
    !Array.isArray(containers) ||
    containers.length !== 1 ||
    containers[0]?.Id !== id ||
    containers[0]?.State?.Running !== true ||
    containers[0]?.Config?.Labels?.['com.mec.m1-run'] !== runId
  )
    throw new Error('M1 database ownership mismatch');
  try {
    run(
      [
        'exec',
        '-i',
        id,
        'psql',
        '-X',
        '-q',
        '-t',
        '-A',
        '-v',
        'ON_ERROR_STOP=1',
        '-v',
        `sid=${sid}`,
        '-v',
        `account=${account}`,
        '-U',
        'postgres',
        '-d',
        'mec',
      ],
      sql,
    );
  } catch {
    throw new Error('M1 session expiry failed');
  }
}
