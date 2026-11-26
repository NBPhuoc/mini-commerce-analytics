import { Body, Controller, ConflictException, Get, Headers, HttpCode, NotFoundException, Param, Post, Res, UnauthorizedException } from '@nestjs/common';
type HtmlResponse = { set(headers: Record<string, string>): HtmlResponse; send(body: string): void };
import { ConflictError, MockPaymentGatewayService, type CreateSessionRequest } from './mock-payment-gateway.service.js';

@Controller()
export class MockPaymentGatewayController {
  constructor(private readonly provider: MockPaymentGatewayService) {}

  @Post('/internal/v1/mock-payment/checkout-sessions')
  @HttpCode(201)
  async createSession(@Headers('authorization') authorization: string | undefined, @Headers('idempotency-key') key: string, @Body() body: CreateSessionRequest) {
    this.authorize(authorization, 'payment.session.write');
    try {
      return await this.provider.createSession(body, key);
    } catch (error) {
      if (error instanceof ConflictError) throw new ConflictException({ code: error.code });
      throw error;
    }
  }

  @Get('/internal/v1/mock-payment/transactions/:transactionId')
  async getById(@Headers('authorization') authorization: string | undefined, @Param('transactionId') transactionId: string) {
    this.authorize(authorization, 'payment.transaction.read');
    const result = await this.provider.getTransactionById(transactionId);
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    return result;
  }

  @Get('/internal/v1/mock-payment/transactions/by-attempt/:attemptRef')
  async getByAttempt(@Headers('authorization') authorization: string | undefined, @Param('attemptRef') attemptRef: string) {
    this.authorize(authorization, 'payment.transaction.read');
    const result = await this.provider.getTransactionByAttempt(attemptRef);
    if (!result) throw new NotFoundException({ code: 'NOT_FOUND' });
    return result;
  }

  @Get('/api/v1/mock-payment/checkout/:sessionToken')
  async hostedPage(@Param('sessionToken') token: string, @Res() response: HtmlResponse) {
    response.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/html; charset=utf-8' });
    const view = await this.provider.hostedView(token);
    if (!view) throw new NotFoundException({ code: 'NOT_FOUND' });
    response.send(this.renderPage(token, view));
  }

  @Post('/api/v1/mock-payment/checkout/:sessionToken')
  @HttpCode(202)
  async hostedAction(@Param('sessionToken') token: string, @Body() body: { action?: unknown }, @Res() response: HtmlResponse) {
    if (!body || Object.keys(body).some((key) => key !== 'action') || !['PAY', 'DECLINE', 'CANCEL'].includes(String(body.action))) {
      throw new ConflictException({ code: 'INVALID_ACTION' });
    }
    const action = body.action as 'PAY' | 'DECLINE' | 'CANCEL';
    const state = await this.provider.actOnHostedSession(token, action);
    if (!state) throw new NotFoundException({ code: 'NOT_FOUND' });
    response.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/html; charset=utf-8' });
    response.send(`<!doctype html><html><head><meta charset=\"utf-8\"><title>Mock payment result</title></head><body><h1>MOCK PAYMENT — DEMO ONLY</h1><p>Outcome: ${state}</p><p>Return to <a href=\"${escapeHtml(this.provider.getReturnOrigin())}\">payment status</a>. This page is informational; merchant status is authoritative.</p></body></html>`);
  }

  private authorize(header: string | undefined, scope: 'payment.session.write' | 'payment.transaction.read') {
    if (!this.provider.authorizeWorker(header, scope)) throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
  }

  private renderPage(token: string, view: { merchantId: string; orderRef: string; amount: string; currency: string; state: string; expiresAt: string }): string {
    const buttons = view.state === 'CREATED' || view.state === 'PENDING'
      ? '<button name=\"action\" value=\"PAY\">Pay</button><button name=\"action\" value=\"DECLINE\">Simulate decline</button><button name=\"action\" value=\"CANCEL\">Cancel</button>'
      : `<p>Payment state: ${escapeHtml(view.state)}</p>`;
    return `<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"referrer\" content=\"no-referrer\"><title>Mock checkout</title></head><body><h1>MOCK PAYMENT — DEMO ONLY</h1><p>Merchant: ${escapeHtml(view.merchantId)}</p><p>Order: ${escapeHtml(view.orderRef)}</p><p>Amount: ${escapeHtml(view.amount)} ${escapeHtml(view.currency)}</p><p>Expires: ${escapeHtml(view.expiresAt)}</p><form method=\"post\" action=\"/api/v1/mock-payment/checkout/${encodeURIComponent(token)}\">${buttons}</form><p>No card or OTP details are collected.</p></body></html>`;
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
