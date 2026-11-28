import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  Headers,
  HttpCode,
  Post,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { IdentityAccess } from './identity-access.service.js';
import {
  IdentityAuthService,
  trustedBrowserOrigin,
  type SessionResult,
} from './identity-auth.service.js';
import { identityError, RateLimitError } from './identity-error.js';
import { signSessionCsrf } from './identity-token.js';

const refreshPath = '/api/v1/auth/refresh';

@Catch(RateLimitError)
class IdentityRateLimitFilter implements ExceptionFilter<RateLimitError> {
  catch(exception: RateLimitError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    response.statusCode = 429;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify(exception.getResponse()));
  }
}

@UseFilters(IdentityRateLimitFilter)
@Controller('/api/v1/auth')
export class IdentityAuthController {
  constructor(
    private readonly auth: IdentityAuthService,
    private readonly access: IdentityAccess,
  ) {}

  @Post('register')
  @HttpCode(201)
  async register(
    @Body() body: unknown,
    @Headers('origin') origin: string | undefined,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const browser = trustedBrowserOrigin(origin);
    const session = await this.auth.register(
      asRecord(body),
      request.socket.remoteAddress ?? '',
    );
    this.setSessionCookies(response, session, browser.names, browser.secure);
    return publicSession(session);
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Headers('origin') origin: string | undefined,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const browser = trustedBrowserOrigin(origin);
    const session = await this.auth.login(
      asRecord(body),
      request.socket.remoteAddress ?? '',
    );
    this.setSessionCookies(response, session, browser.names, browser.secure);
    return publicSession(session);
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Headers('origin') origin: string | undefined,
    @Headers('x-csrf-token') csrfHeader: string | undefined,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const browser = trustedBrowserOrigin(origin);
    const raw = cookieValue(request.headers.cookie, browser.names.refresh);
    const csrfCookie = cookieValue(request.headers.cookie, browser.names.csrf);
    const session = await this.auth.refresh(raw, csrfHeader, csrfCookie);
    this.setSessionCookies(response, session, browser.names, browser.secure);
    return publicSession(session);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @Headers('origin') origin: string | undefined,
    @Headers('x-csrf-token') csrfHeader: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<void> {
    const browser = trustedBrowserOrigin(origin);
    const actor = await this.access.authenticate(authorization);
    const csrfCookie = cookieValue(request.headers.cookie, browser.names.csrf);
    const expected = signSessionCsrf(actor.sessionId);
    if (!csrfCookie || csrfCookie !== expected || csrfHeader !== expected)
      throw identityError(
        403,
        'FORBIDDEN',
        'Yêu cầu bảo vệ phiên không hợp lệ.',
      );
    await this.auth.logout(actor.accountId, actor.sessionId);
    this.clearCookies(response, browser.names, browser.secure);
  }

  @Post('password-reset/request')
  @HttpCode(202)
  async requestPasswordReset(
    @Body() body: unknown,
    @Headers('origin') origin: string | undefined,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    this.setResetResponseHeaders(response);
    trustedBrowserOrigin(origin);
    return this.auth.requestPasswordReset(
      asRecord(body),
      request.socket.remoteAddress ?? '',
    );
  }

  @Post('password-reset/confirm')
  @HttpCode(204)
  async confirmPasswordReset(
    @Body() body: unknown,
    @Headers('origin') origin: string | undefined,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<void> {
    this.setResetResponseHeaders(response);
    trustedBrowserOrigin(origin);
    await this.auth.confirmPasswordReset(
      asRecord(body),
      request.socket.remoteAddress ?? '',
    );
  }

  private setResetResponseHeaders(response: ServerResponse): void {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
  }

  private setSessionCookies(
    response: ServerResponse,
    session: SessionResult,
    names: { refresh: string; csrf: string },
    secure: boolean,
  ): void {
    const secureAttribute = secure ? '; Secure' : '';
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Set-Cookie', [
      `${names.refresh}=${session.refreshToken}; Path=${refreshPath}; HttpOnly; SameSite=Lax${secureAttribute}; Max-Age=604800`,
      `${names.csrf}=${session.csrfToken}; Path=/; SameSite=Lax${secureAttribute}; Max-Age=604800`,
    ]);
  }

  private clearCookies(
    response: ServerResponse,
    names: { refresh: string; csrf: string },
    secure: boolean,
  ): void {
    const secureAttribute = secure ? '; Secure' : '';
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Set-Cookie', [
      `${names.refresh}=; Path=${refreshPath}; HttpOnly; SameSite=Lax${secureAttribute}; Max-Age=0`,
      `${names.csrf}=; Path=/; SameSite=Lax${secureAttribute}; Max-Age=0`,
    ]);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw identityError(400, 'INVALID_INPUT', 'Dữ liệu không hợp lệ.');
  return value as Record<string, unknown>;
}

function cookieValue(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header || header.length > 8192) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name)
      return part.slice(index + 1).trim();
  }
  return undefined;
}

function publicSession(session: SessionResult) {
  return {
    accessToken: session.accessToken,
    tokenType: session.tokenType,
    expiresIn: session.expiresIn,
    profile: session.profile,
  };
}
