import { Body, Controller, Header, Headers, HttpCode, Param, Post, Put } from '@nestjs/common';
import { CartService } from './cart.service.js';
import { guestCartToken } from './cart.module.js';
import { CartMergeService } from './cart-merge.service.js';

@Controller('api/v1/cart/merge')
export class CartMergeController {
  constructor(private readonly carts: CartService, private readonly merges: CartMergeService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async merge(
    @Headers('authorization') authorization: string | undefined,
    @Headers('cookie') cookie: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    const actor = await this.carts.customer(authorization);
    return this.merges.merge(actor, guestCartToken(cookie), key, body);
  }

  @Put(':mergeId/resolution')
  @Header('Cache-Control', 'no-store')
  async resolve(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('mergeId') mergeId: string,
    @Body() body: unknown,
  ) {
    const actor = await this.carts.customer(authorization);
    return this.merges.resolve(actor, mergeId, key, body);
  }
}
