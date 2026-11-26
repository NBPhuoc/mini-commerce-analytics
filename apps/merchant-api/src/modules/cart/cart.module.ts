import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  Module,
  Param,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { trustedBrowserOrigin } from '../identity/identity-auth.service.js';
import { IdentityModule } from '../identity/identity.module.js';
import { CartService, cartError } from './cart.service.js';

export function guestCartToken(cookie: string | undefined): string | undefined {
  const values =
    cookie
      ?.split(';')
      .map((value) => value.trim())
      .filter((value) => value.startsWith('guestCart=')) ?? [];
  if (values.length > 1) cartError('NOT_FOUND', 404);
  return values[0]?.slice('guestCart='.length);
}

function checkGuestOrigin(
  authorization: string | undefined,
  origin: string | undefined,
) {
  if (authorization !== undefined) return;
  if (origin !== process.env.STOREFRONT_ORIGIN) cartError('FORBIDDEN', 403);
  trustedBrowserOrigin(origin);
}

@Controller('api/v1/cart')
class CartController {
  constructor(private readonly carts: CartService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(
    @Headers('authorization') authorization: string | undefined,
    @Headers('cookie') cookie: string | undefined,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const secure =
      authorization === undefined &&
      trustedBrowserOrigin(process.env.STOREFRONT_ORIGIN).secure;
    const { cart, issuedToken } = await this.carts.acquire(
      await this.carts.owner(
        authorization,
        authorization === undefined ? guestCartToken(cookie) : undefined,
      ),
    );
    if (issuedToken)
      response.setHeader(
        'Set-Cookie',
        `guestCart=${issuedToken}; Path=/api/v1/cart; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=2592000`,
      );
    return cart;
  }

  @Put('lines/:skuId')
  @Header('Cache-Control', 'no-store')
  async put(
    @Headers('authorization') authorization: string | undefined,
    @Headers('cookie') cookie: string | undefined,
    @Headers('origin') origin: string | undefined,
    @Param('skuId') skuId: string,
    @Body() body: unknown,
  ) {
    checkGuestOrigin(authorization, origin);
    return this.carts.put(
      await this.carts.owner(
        authorization,
        authorization === undefined ? guestCartToken(cookie) : undefined,
      ),
      skuId,
      body,
    );
  }

  @Delete('lines/:skuId')
  @Header('Cache-Control', 'no-store')
  async delete(
    @Headers('authorization') authorization: string | undefined,
    @Headers('cookie') cookie: string | undefined,
    @Headers('origin') origin: string | undefined,
    @Param('skuId') skuId: string,
    @Query('expectedVersion') expectedVersion: string,
  ) {
    checkGuestOrigin(authorization, origin);
    return this.carts.delete(
      await this.carts.owner(
        authorization,
        authorization === undefined ? guestCartToken(cookie) : undefined,
      ),
      skuId,
      expectedVersion,
    );
  }
}

@Module({
  imports: [IdentityModule],
  controllers: [CartController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
