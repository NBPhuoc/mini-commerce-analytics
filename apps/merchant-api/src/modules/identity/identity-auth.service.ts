import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import nodemailer, { type Transporter } from 'nodemailer';
import type pg from 'pg';
import { MERCHANT_POOL } from './identity-db.js';
import { hashPassword, matchesPassword } from './identity-password.js';
import {
  RateLimitError,
  conflict,
  identityError,
  unauthorized,
  unavailable,
} from './identity-error.js';
import {
  accessLifetimeSeconds,
  signAccessToken,
  signSessionCsrf,
} from './identity-token.js';

const cookieNames = {
  storefront: { refresh: 'mec_shop_refresh', csrf: 'mec_shop_csrf' },
  admin: { refresh: 'mec_admin_refresh', csrf: 'mec_admin_csrf' },
} as const;
const resetAcknowledgment =
  'Nếu tài khoản tồn tại, hướng dẫn đặt lại mật khẩu sẽ được gửi.';

function reportResetFailure(): void {
  try {
    console.error(JSON.stringify({ event: 'identity.reset_request_failed' }));
  } catch {}
}

export interface SessionResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: 900;
  profile: {
    id: string;
    email: string;
    displayName: string;
    status: string;
    roles: string[];
  };
  refreshToken: string;
  csrfToken: string;
}

export function trustedBrowserOrigin(origin: string | undefined): {
  names: (typeof cookieNames)[keyof typeof cookieNames];
  secure: boolean;
} {
  if (!origin)
    throw identityError(403, 'FORBIDDEN', 'Nguồn trình duyệt không hợp lệ.');
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw identityError(403, 'FORBIDDEN', 'Nguồn trình duyệt không hợp lệ.');
  }
  if (
    parsed.origin !== origin ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  )
    throw identityError(403, 'FORBIDDEN', 'Nguồn trình duyệt không hợp lệ.');
  const storefront = process.env.STOREFRONT_ORIGIN;
  const admin = process.env.ADMIN_ORIGIN;
  const names =
    origin === storefront
      ? cookieNames.storefront
      : origin === admin
        ? cookieNames.admin
        : undefined;
  if (!names)
    throw identityError(403, 'FORBIDDEN', 'Nguồn trình duyệt không hợp lệ.');
  const loopbackHttp =
    parsed.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (
    parsed.protocol !== 'https:' &&
    !(
      loopbackHttp &&
      ['development', 'test'].includes(process.env.APP_ENV ?? '')
    )
  )
    throw identityError(403, 'FORBIDDEN', 'Nguồn trình duyệt không hợp lệ.');
  return { names, secure: !loopbackHttp };
}

export function normalizeEmail(input: unknown): string {
  if (typeof input !== 'string') throw invalid('email');
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))
    throw invalid('email');
  return email;
}

function validatePassword(
  value: unknown,
  field = 'password',
): asserts value is string {
  if (
    typeof value !== 'string' ||
    [...value].length < 12 ||
    [...value].length > 128
  )
    throw invalid(field);
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== 'string') throw invalid('displayName');
  const name = value.trim().normalize('NFC');
  if (!name || [...name].length > 120 || /[\u0000-\u001f\u007f]/u.test(name))
    throw invalid('displayName');
  return name;
}

function invalid(field: string) {
  return identityError(400, 'INVALID_INPUT', 'Dữ liệu không hợp lệ.', [
    { field, code: 'INVALID_INPUT', message: 'Giá trị không hợp lệ.' },
  ]);
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function addressKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function requestIdentityKey(value: string): string {
  return addressKey(value.trim().toLowerCase());
}

function clientAddress(value: string | undefined): string {
  if (!value || value.length > 128) return 'unknown';
  return value;
}

@Injectable()
export class IdentityAuthService implements OnApplicationShutdown {
  private readonly redis: Redis | null;
  private readonly mailer: Transporter | null;

  constructor(@Inject(MERCHANT_POOL) private readonly pool: pg.Pool | null) {
    const redisUrl = process.env.REDIS_URL;
    this.redis = redisUrl
      ? new Redis(redisUrl, {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
        })
      : null;
    this.redis?.on('error', () => {});
    const smtpHost = process.env.SMTP_HOST;
    const smtpPort = Number(process.env.SMTP_PORT);
    this.mailer =
      smtpHost &&
      ['localhost', '127.0.0.1', '::1'].includes(smtpHost) &&
      Number.isInteger(smtpPort) &&
      smtpPort > 0 &&
      smtpPort <= 65535
        ? nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: false,
            ignoreTLS: true,
            connectionTimeout: 3000,
            greetingTimeout: 3000,
            socketTimeout: 5000,
            disableFileAccess: true,
            disableUrlAccess: true,
            maxRecipients: 1,
          })
        : null;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.redis?.quit().catch(() => {});
    this.mailer?.close();
  }

  async register(
    body: Record<string, unknown>,
    ip: string,
  ): Promise<SessionResult> {
    exactKeys(body, ['email', 'password', 'displayName']);
    const email = normalizeEmail(body.email);
    validatePassword(body.password);
    const displayName = normalizeDisplayName(body.displayName);
    await this.rateLimit('register', [clientAddress(ip)], 10, 60);
    const passwordHash = await hashPassword(body.password);
    return this.createAccount(email, passwordHash, displayName);
  }

  async login(
    body: Record<string, unknown>,
    ip: string,
  ): Promise<SessionResult> {
    exactKeys(body, ['email', 'password']);
    const email = normalizeEmail(body.email);
    validatePassword(body.password);
    await this.rateLimit(
      'login',
      [requestIdentityKey(email), clientAddress(ip)],
      5,
      60,
    );
    if (!this.pool) throw unavailable();
    const result = await this.pool
      .query<{
        id: string;
        email_normalized: string;
        display_name: string;
        status: string;
        password_hash: string;
        authz_version: string;
      }>(
        `SELECT id, email_normalized, display_name, status, password_hash, authz_version::text
        FROM merchant.accounts WHERE email_normalized = $1`,
        [email],
      )
      .catch(() => {
        throw unavailable();
      });
    const account = result.rows[0];
    const matches = account
      ? await matchesPassword(body.password, account.password_hash)
      : await matchesPassword(body.password, await dummyPasswordHash);
    if (!account || account.status !== 'ACTIVE' || !matches)
      throw unauthorized();
    return this.createSession(
      account.id,
      account.email_normalized,
      account.display_name,
      account.status,
      account.authz_version,
    );
  }

  async refresh(
    rawToken: string | undefined,
    csrfHeader: string | undefined,
    csrfCookie: string | undefined,
  ): Promise<SessionResult> {
    if (
      !rawToken ||
      rawToken.length !== 43 ||
      !/^[A-Za-z0-9_-]+$/u.test(rawToken)
    )
      throw unauthorized();
    const tokenDigest = digest(rawToken);
    if (!this.pool) throw unavailable();
    const lookup = await this.pool
      .query<{ session_id: string }>(
        'SELECT session_id FROM merchant.refresh_tokens WHERE digest = $1',
        [tokenDigest],
      )
      .catch(() => {
        throw unavailable();
      });
    if (!lookup.rows[0]) throw unauthorized();
    await this.rateLimit('refresh', [lookup.rows[0].session_id], 30, 60);
    const client = await this.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{
        session_id: string;
        account_id: string;
        email_normalized: string;
        display_name: string;
        status: string;
        expires_at: Date;
        revoked_at: Date | null;
        consumed_at: Date | null;
        family_id: string;
        roles: string[];
      }>(
        `SELECT s.id AS session_id, s.account_id, a.email_normalized, a.display_name, a.status,
                 s.expires_at, s.revoked_at, rt.consumed_at, s.family_id,
                 ARRAY(SELECT role_code FROM merchant.account_roles WHERE account_id = a.id ORDER BY role_code) AS roles
          FROM merchant.refresh_tokens rt
          JOIN merchant.sessions s ON s.id = rt.session_id
          JOIN merchant.accounts a ON a.id = s.account_id
          WHERE rt.digest = $1 FOR UPDATE OF a, s, rt`,
        [tokenDigest],
      );
      const row = found.rows[0];
      if (!row) throw unauthorized();
      const csrf = signSessionCsrf(row.session_id);
      if (
        !csrfHeader ||
        !csrfCookie ||
        csrfHeader !== csrf ||
        csrfCookie !== csrf
      )
        throw identityError(
          403,
          'FORBIDDEN',
          'Yêu cầu bảo vệ phiên không hợp lệ.',
        );
      if (row.consumed_at) {
        await client.query(
          `UPDATE merchant.sessions SET revoked_at = statement_timestamp(), version = version + 1 WHERE family_id = $1 AND revoked_at IS NULL`,
          [row.family_id],
        );
        await client.query('COMMIT');
        throw unauthorized();
      }
      if (
        row.status !== 'ACTIVE' ||
        row.revoked_at ||
        row.expires_at <= new Date()
      )
        throw unauthorized();
      await client.query(
        `UPDATE merchant.refresh_tokens SET consumed_at = statement_timestamp() WHERE digest = $1 AND consumed_at IS NULL`,
        [tokenDigest],
      );
      const nextToken = randomBytes(32).toString('base64url');
      await client.query(
        'INSERT INTO merchant.refresh_tokens (digest, session_id) VALUES ($1, $2)',
        [digest(nextToken), row.session_id],
      );
      const session = this.sessionResult(
        row.account_id,
        row.email_normalized,
        row.display_name,
        row.status,
        row.session_id,
        nextToken,
        row.roles,
      );
      await client.query('COMMIT');
      return session;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (isHttpException(error)) throw error;
      throw unavailable();
    } finally {
      client.release();
    }
  }

  async logout(accountId: string, sessionId: string): Promise<void> {
    const client = await this.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE merchant.sessions SET revoked_at = COALESCE(revoked_at, statement_timestamp()), version = version + 1
        WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL`,
        [sessionId, accountId],
      );
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => {});
      throw unavailable();
    } finally {
      client.release();
    }
  }

  async requestPasswordReset(
    body: Record<string, unknown>,
    ip: string,
  ): Promise<{ message: string }> {
    exactKeys(body, ['email']);
    const email = normalizeEmail(body.email);
    await this.rateLimit(
      'reset',
      [requestIdentityKey(email), clientAddress(ip)],
      3,
      900,
    );
    if (!this.pool || !this.mailer) throw unavailable();
    const result = await this.pool
      .query<{ id: string; email_normalized: string }>(
        `SELECT id, email_normalized FROM merchant.accounts WHERE email_normalized = $1 AND status = 'ACTIVE'`,
        [email],
      )
      .catch(() => {
        throw unavailable();
      });
    const account = result.rows[0];
    if (account) {
      const rawToken = randomBytes(32).toString('base64url');
      const tokenDigest = digest(rawToken);
      let resetCreated = false;
      try {
        const client = await this.connect();
        let discardClient = false;
        try {
          await client.query('BEGIN');
          const locked = await client.query<{
            id: string;
            email_normalized: string;
          }>(
            `SELECT id, email_normalized FROM merchant.accounts WHERE id = $1 AND status = 'ACTIVE' FOR UPDATE`,
            [account.id],
          );
          if (locked.rows[0]) {
            await client.query(
              `INSERT INTO merchant.reset_tokens (digest, account_id, created_at, expires_at)
            VALUES ($1, $2, statement_timestamp(), statement_timestamp() + interval '30 minutes')`,
              [tokenDigest, account.id],
            );
            await client.query(
              `INSERT INTO merchant.audit_events (service_id, action, entity_type, entity_id, outcome, correlation_id)
            VALUES ('identity.auth', 'PasswordResetRequested', 'account', $1, 'SUCCEEDED', $2)`,
              [account.id, randomUUID()],
            );
            resetCreated = true;
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {
            discardClient = true;
          });
          throw error;
        } finally {
          client.release(discardClient);
        }
      } catch {
        reportResetFailure();
        return { message: resetAcknowledgment };
      }
      if (resetCreated) {
        const origin = process.env.STOREFRONT_ORIGIN;
        if (origin) {
          try {
            const resetUrl = new URL('/', origin);
            resetUrl.searchParams.set('reset', rawToken);
            await this.mailer.sendMail({
              from: process.env.SMTP_FROM ?? 'demo@example.test',
              to: account.email_normalized,
              subject: 'Đặt lại mật khẩu',
              text: `Đặt lại mật khẩu bằng liên kết dùng một lần trong 30 phút: ${resetUrl.toString()}`,
            });
          } catch {
            reportResetFailure();
          }
        }
      }
    }
    return { message: resetAcknowledgment };
  }

  async confirmPasswordReset(
    body: Record<string, unknown>,
    ip: string,
  ): Promise<void> {
    exactKeys(body, ['token', 'newPassword']);
    if (
      typeof body.token !== 'string' ||
      body.token.length !== 43 ||
      !/^[A-Za-z0-9_-]+$/u.test(body.token)
    )
      throw invalid('token');
    validatePassword(body.newPassword, 'newPassword');
    await this.rateLimit(
      'reset-confirm',
      [digest(body.token), clientAddress(ip)],
      3,
      900,
    );
    const passwordHash = await hashPassword(body.newPassword);
    const client = await this.connect();
    try {
      await client.query('BEGIN');
      const token = await client.query<{ account_id: string }>(
        `SELECT account_id FROM merchant.reset_tokens WHERE digest = $1 AND consumed_at IS NULL AND expires_at > statement_timestamp() FOR UPDATE`,
        [digest(body.token)],
      );
      const accountId = token.rows[0]?.account_id;
      if (!accountId) throw conflict();
      const account = await client.query<{ version: string }>(
        `UPDATE merchant.accounts SET password_hash = $2, authz_version = authz_version + 1,
           version = version + 1, updated_at = statement_timestamp()
         WHERE id = $1 AND status = 'ACTIVE' RETURNING version::text`,
        [accountId, passwordHash],
      );
      if (!account.rows[0]) throw conflict();
      await client.query(
        `UPDATE merchant.reset_tokens SET consumed_at = statement_timestamp() WHERE digest = $1`,
        [digest(body.token)],
      );
      await client.query(
        `UPDATE merchant.sessions SET revoked_at = COALESCE(revoked_at, statement_timestamp()), version = version + 1
        WHERE account_id = $1 AND revoked_at IS NULL`,
        [accountId],
      );
      await client.query(
        `INSERT INTO merchant.audit_events (service_id, action, entity_type, entity_id, after_state, outcome, correlation_id)
        VALUES ('identity.auth', 'PasswordResetCompleted', 'account', $1, '{"sessionsRevoked":true}', 'SUCCEEDED', $2)`,
        [accountId, randomUUID()],
      );
      await client.query(
        `SELECT merchant.record_change('customer', $1::text, $2::bigint, 'upsert')`,
        [accountId, account.rows[0]!.version],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (isHttpException(error)) throw error;
      throw unavailable();
    } finally {
      client.release();
    }
  }

  private async createAccount(
    email: string,
    passwordHash: string,
    displayName: string,
  ): Promise<SessionResult> {
    const client = await this.connect();
    const accountId = randomUUID();
    const sessionId = randomUUID();
    const refreshToken = randomBytes(32).toString('base64url');
    try {
      await client.query('BEGIN');
      const account = await client.query<{ version: string }>(
        `INSERT INTO merchant.accounts (id, email_normalized, password_hash, display_name)
         VALUES ($1, $2, $3, $4) RETURNING version::text`,
        [accountId, email, passwordHash, displayName],
      );
      await client.query(
        `INSERT INTO merchant.account_roles (account_id, role_code) VALUES ($1, 'CUSTOMER')`,
        [accountId],
      );
      await client.query(
        `INSERT INTO merchant.sessions (id, account_id, created_at, expires_at)
        VALUES ($1, $2, statement_timestamp(), statement_timestamp() + interval '7 days')`,
        [sessionId, accountId],
      );
      await client.query(
        'INSERT INTO merchant.refresh_tokens (digest, session_id) VALUES ($1, $2)',
        [digest(refreshToken), sessionId],
      );
      await client.query(
        `INSERT INTO merchant.audit_events (service_id, action, entity_type, entity_id, after_state, outcome, correlation_id)
        VALUES ('identity.auth', 'AccountRegistered', 'account', $1, '{"status":"ACTIVE","role":"CUSTOMER"}', 'SUCCEEDED', $2)`,
        [accountId, randomUUID()],
      );
      await client.query(
        `SELECT merchant.record_change('customer', $1::text, $2::bigint, 'upsert')`,
        [accountId, account.rows[0]!.version],
      );
      const session = this.sessionResult(
        accountId,
        email,
        displayName,
        'ACTIVE',
        sessionId,
        refreshToken,
        ['CUSTOMER'],
      );
      await client.query('COMMIT');
      return session;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (isHttpException(error)) throw error;
      if ((error as { code?: string })?.code === '23505') throw conflict();
      throw unavailable();
    } finally {
      client.release();
    }
  }

  private async createSession(
    accountId: string,
    email: string,
    displayName: string,
    status: string,
    authzVersion: string,
  ): Promise<SessionResult> {
    const client = await this.connect();
    const sessionId = randomUUID();
    const refreshToken = randomBytes(32).toString('base64url');
    try {
      await client.query('BEGIN');
      const account = await client.query<{
        status: string;
        authz_version: string;
      }>(
        'SELECT status, authz_version::text FROM merchant.accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );
      if (
        !account.rows[0] ||
        account.rows[0].status !== 'ACTIVE' ||
        account.rows[0].authz_version !== authzVersion
      )
        throw unauthorized();
      const roles = await client.query<{ role_code: string }>(
        'SELECT role_code FROM merchant.account_roles WHERE account_id = $1 ORDER BY role_code',
        [accountId],
      );
      await client.query(
        `INSERT INTO merchant.sessions (id, account_id, created_at, expires_at)
        VALUES ($1, $2, statement_timestamp(), statement_timestamp() + interval '7 days')`,
        [sessionId, accountId],
      );
      await client.query(
        'INSERT INTO merchant.refresh_tokens (digest, session_id) VALUES ($1, $2)',
        [digest(refreshToken), sessionId],
      );
      const session = this.sessionResult(
        accountId,
        email,
        displayName,
        status,
        sessionId,
        refreshToken,
        roles.rows.map((row) => row.role_code),
      );
      await client.query('COMMIT');
      return session;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (isHttpException(error)) throw error;
      throw unavailable();
    } finally {
      client.release();
    }
  }

  private sessionResult(
    accountId: string,
    email: string,
    displayName: string,
    status: string,
    sessionId: string,
    refreshToken: string,
    roleCodes: string[],
  ): SessionResult {
    const labels: Record<string, string> = {
      CUSTOMER: 'Customer',
      OPERATOR: 'Operator',
      ADMIN: 'Admin',
      ANALYST: 'Analyst',
      DATA_OPERATOR: 'DataOperator',
    };
    return {
      accessToken: signAccessToken(accountId, sessionId),
      tokenType: 'Bearer',
      expiresIn: accessLifetimeSeconds,
      profile: {
        id: accountId,
        email,
        displayName,
        status,
        roles: roleCodes.flatMap((code) =>
          labels[code] ? [labels[code]] : [],
        ),
      },
      refreshToken,
      csrfToken: signSessionCsrf(sessionId),
    };
  }

  private async connect(): Promise<pg.PoolClient> {
    if (!this.pool) throw unavailable();
    return this.pool.connect().catch(() => {
      throw unavailable();
    });
  }

  private async rateLimit(
    scope: string,
    dimensions: string[],
    limit: number,
    seconds: number,
  ): Promise<void> {
    if (!this.redis) throw unavailable();
    try {
      if (this.redis.status === 'wait') await this.redis.connect();
      const script = `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n`;
      for (const dimension of dimensions) {
        const key = `mec:identity:rl:${scope}:${addressKey(dimension)}`;
        const count = Number(
          await this.redis.eval(script, 1, key, String(seconds)),
        );
        if (count > limit) {
          const ttl = Number(await this.redis.ttl(key));
          throw new RateLimitError(ttl > 0 ? ttl : seconds);
        }
      }
    } catch (error) {
      if (isHttpException(error)) throw error;
      throw unavailable();
    }
  }
}

function exactKeys(body: Record<string, unknown>, expected: string[]): void {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !expected.includes(key)) ||
    expected.some((key) => !(key in body))
  )
    throw identityError(400, 'INVALID_INPUT', 'Dữ liệu không hợp lệ.');
}

function isHttpException(error: unknown): error is { getStatus(): number } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'getStatus' in error &&
    typeof (error as { getStatus?: unknown }).getStatus === 'function'
  );
}

// Equal-cost verifier for unknown email avoids making account existence a cheap timing oracle.
const dummyPasswordHash = hashPassword('synthetic account lookup phrase');
