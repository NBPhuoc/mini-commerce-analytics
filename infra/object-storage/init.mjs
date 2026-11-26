import { config, expect, request } from './s3.mjs';
import { pathToFileURL } from 'node:url';

export async function init(env = process.env) {
  const app = config(env);
  if (
    !env.RUSTFS_ACCESS_KEY ||
    !env.RUSTFS_SECRET_KEY ||
    env.RUSTFS_ACCESS_KEY === app.access ||
    env.RUSTFS_SECRET_KEY === app.secret
  )
    throw new Error('distinct bootstrap credentials required');
  const root = {
    ...app,
    access: env.RUSTFS_ACCESS_KEY,
    secret: env.RUSTFS_SECRET_KEY,
  };
  const bucket = `/${app.bucket}`;
  const head = await request(root, 'HEAD', bucket);
  if (head.status === 404)
    await expect(await request(root, 'PUT', bucket), [200], 'create bucket');
  else await expect(head, [200], 'inspect bucket');
  const policy = await request(root, 'GET', bucket, { query: { policy: '' } });
  if (policy.status !== 404)
    throw new Error(
      'bucket policy exists or cannot be inspected; refusing to alter it',
    );
  const admin = async (method, action, query, body = '') =>
    expect(
      await request(root, method, `/rustfs/admin/v3/${action}`, {
        query,
        body,
      }),
      [200, 204],
      action,
    );
  // Reject inherited group grants; replacing a direct binding cannot remove them.
  const info = await request(root, 'GET', '/rustfs/admin/v3/user-info', {
    query: { accessKey: app.access },
  });
  if (info.ok) {
    const user = await info.json();
    if (user.memberOf?.length)
      throw new Error(
        'app identity belongs to groups; refusing inherited privileges',
      );
  } else if (info.status !== 404)
    await expect(info, [404], 'inspect app identity');
  const name = 'mec-media-app';
  const document = {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: ['s3:ListBucket'],
        Resource: [`arn:aws:s3:::${app.bucket}`],
      },
      {
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        Resource: [`arn:aws:s3:::${app.bucket}/*`],
      },
    ],
  };
  await admin('PUT', 'add-canned-policy', { name }, JSON.stringify(document));
  await admin(
    'PUT',
    'add-user',
    { accessKey: app.access },
    JSON.stringify({ secretKey: app.secret, status: 'enabled' }),
  );
  await admin('PUT', 'set-user-or-group-policy', {
    policyName: name,
    userOrGroup: app.access,
    isGroup: 'false',
  });
  console.log('RustFS bucket and scoped identity initialized');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  init().catch((error) => {
    console.error(`RustFS initialization failed: ${error.message}`);
    process.exitCode = 1;
  });
