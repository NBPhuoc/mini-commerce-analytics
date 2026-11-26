import { Body, Controller, Delete, Get, Headers, Module, Param, Put, Query, Req, Res } from '@nestjs/common';
type CartRequest = { headers: { cookie?: string } };
type CartResponse = { setHeader(name: string, value: string): void };
import { IdentityModule } from '../identity/identity.module.js';
import { CartService } from './cart.service.js';

@Controller('api/v1/cart')
class CartController {
  constructor(private readonly carts: CartService) {}

  @Get()
  async get(@Headers('authorization') authorization: string | undefined, @Req() request: CartRequest, @Res({ passthrough: true }) response: CartResponse) {
    const { cart, issuedToken } = await this.carts.acquire(await this.carts.owner(authorization, this.guestToken(request)));
    if (issuedToken) response.setHeader('Set-Cookie', `guestCart=${issuedToken}; Path=/api/v1/cart; HttpOnly; SameSite=Lax${process.env.APP_ENV === 'development' ? '' : '; Secure'}; Max-Age=2592000`);
    return cart;
  }

  @Put('lines/:skuId')
  async put(
    @Headers('authorization') authorization: string | undefined,
    @Req() request: CartRequest,
    @Param('skuId') skuId: string,
    @Body() body: unknown,
  ) {
    return this.carts.put(await this.carts.owner(authorization, this.guestToken(request)), skuId, body);
  }

  @Delete('lines/:skuId')
  async delete(
    @Headers('authorization') authorization: string | undefined,
    @Req() request: CartRequest,
    @Param('skuId') skuId: string,
    @Query('expectedVersion') expectedVersion: string,
  ) {
    return this.carts.delete(await this.carts.owner(authorization, this.guestToken(request)), skuId, expectedVersion);
  }

  private guestToken(request: CartRequest): string | undefined {
    const cookie = request.headers.cookie;
    if (!cookie) return undefined;
    const pair = cookie.split(';').map(value => value.trim()).find(value => value.startsWith('guestCart='));
    return pair?.slice('guestCart='.length);
  }
}

@Module({ imports: [IdentityModule], controllers: [CartController], providers: [CartService], exports: [CartService] })
export class CartModule {}
