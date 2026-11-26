import {
  Body,
  BadRequestException,
  Controller,
  ConflictException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
type HtmlResponse = {
  set(headers: Record<string, string>): HtmlResponse;
  status(code: number): HtmlResponse;
  redirect(code: number, location: string): void;
  send(body: string): void;
};
import {
  ConflictError,
  MockPaymentGatewayService,
  type CreateSessionRequest,
} from './mock-payment-gateway.service.js';

const hostedHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Type': 'text/html; charset=utf-8',
};

function checkoutSecurityPolicy(returnUrl: string): string {
  const destination = returnUrl.startsWith('/')
    ? ''
    : ' ' + new URL(returnUrl).origin;
  return (
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
    destination
  );
}

@Controller()
export class MockPaymentGatewayController {
  constructor(private readonly provider: MockPaymentGatewayService) {}

  @Post('/internal/v1/mock-payment/checkout-sessions')
  @HttpCode(201)
  async createSession(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string,
    @Body() body: CreateSessionRequest,
  ) {
    this.authorize(authorization, 'payment.session.write');
    try {
      return await this.provider.createSession(body, key);
    } catch (error) {
      if (error instanceof ConflictError && error.code === 'INVALID_REQUEST')
        throw new BadRequestException({ code: error.code });
      if (error instanceof ConflictError)
        throw new ConflictException({ code: error.code });
      throw error;
    }
  }

  @Get('/internal/v1/mock-payment/transactions/:transactionId')
  async getById(
    @Headers('authorization') authorization: string | undefined,
    @Param('transactionId') transactionId: string,
  ) {
    this.authorize(authorization, 'payment.transaction.read');
    const result = await this.provider.getTransactionById(transactionId);
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    return result;
  }

  @Get('/internal/v1/mock-payment/transactions/by-attempt/:attemptRef')
  async getByAttempt(
    @Headers('authorization') authorization: string | undefined,
    @Param('attemptRef') attemptRef: string,
  ) {
    this.authorize(authorization, 'payment.transaction.read');
    const result = await this.provider.getTransactionByAttempt(attemptRef);
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    return result;
  }

  @Get('/api/v1/mock-payment/checkout/:sessionToken')
  async hostedPage(
    @Param('sessionToken') token: string,
    @Res() response: HtmlResponse,
  ) {
    response.set(hostedHeaders);
    const view = await this.provider.hostedView(token);
    if (!view) throw new NotFoundException({ code: 'NOT_FOUND' });
    response.set({
      'Content-Security-Policy': checkoutSecurityPolicy(
        this.provider.getReturnUrl(view.orderRef),
      ),
    });
    response.send(this.renderPage(token, view));
  }

  @Post('/api/v1/mock-payment/checkout/:sessionToken')
  async hostedAction(
    @Param('sessionToken') token: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: { action?: unknown },
    @Res() response: HtmlResponse,
  ) {
    response.set(hostedHeaders);
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'action') ||
      (body.action !== 'PAY' &&
        body.action !== 'DECLINE' &&
        body.action !== 'CANCEL')
    ) {
      throw new BadRequestException({ code: 'INVALID_REQUEST' });
    }
    const result = await this.provider.actOnHostedSession(token, body.action);
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    const target = this.provider.getReturnUrl(result.orderRef);
    response.set({ 'Content-Security-Policy': checkoutSecurityPolicy(target) });
    if (contentType?.split(';')[0] === 'application/x-www-form-urlencoded') {
      response.redirect(303, target);
      return;
    }
    response
      .status(202)
      .send(
        `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>Kết quả mô phỏng</title></head><body><h1>MOCK PAYMENT — DEMO ONLY</h1><p><a href="${escapeHtml(target)}">Kiểm tra trạng thái đơn hàng</a></p></body></html>`,
      );
  }

  private authorize(
    header: string | undefined,
    scope: 'payment.session.write' | 'payment.transaction.read',
  ) {
    if (!this.provider.authorizeWorker(header, scope))
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
  }

  private renderPage(
    token: string,
    view: {
      merchantId: string;
      orderRef: string;
      amount: string;
      currency: string;
      state: string;
      expiresAt: string;
    },
  ): string {
    const buttons =
      view.state === 'CREATED' || view.state === 'PENDING'
        ? '<button name=\"action\" value=\"PAY\">Pay</button><button name=\"action\" value=\"DECLINE\">Simulate decline</button><button name=\"action\" value=\"CANCEL\">Cancel</button>'
        : `<p>Payment state: ${escapeHtml(view.state)}</p>`;
    return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Thanh toán mô phỏng</title></head><body><h1>MOCK PAYMENT — DEMO ONLY</h1><p>Cửa hàng ${escapeHtml(view.merchantId)}</p><p>Đơn hàng ${escapeHtml(view.orderRef)}</p><p>Số tiền ${escapeHtml(view.amount)} ${escapeHtml(view.currency)}</p><p>Hết hạn <time datetime="${escapeHtml(view.expiresAt)}">${escapeHtml(view.expiresAt)}</time></p><form method="post" action="/api/v1/mock-payment/checkout/${encodeURIComponent(token)}">${buttons}</form></body></html>`;
  }
}

function escapeHtml(value: string): string {
  let escaped = '';
  for (const character of value) {
    if (character === '&') escaped += '&amp;';
    else if (character === '<') escaped += '&lt;';
    else if (character === '>') escaped += '&gt;';
    else if (character === '\"') escaped += '&quot;';
    else if (character === "'") escaped += '&#39;';
    else escaped += character;
  }
  return escaped;
}
