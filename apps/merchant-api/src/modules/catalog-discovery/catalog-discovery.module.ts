import {
  Controller,
  Get,
  HttpCode,
  Module,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { mediaStorage } from '../catalog/media-storage.js';
import {
  CATALOG_MEDIA_STORAGE,
  CatalogDiscoveryService,
} from './catalog-discovery.service.js';

const MEDIA_STORAGE_PROVIDER = {
  provide: CATALOG_MEDIA_STORAGE,
  useValue: mediaStorage,
};

type PublicResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): PublicResponse;
  send(body: Buffer): void;
};

@Controller('api/v1')
class CatalogDiscoveryController {
  constructor(private readonly discovery: CatalogDiscoveryService) {}

  @Get('categories')
  categories(@Query() query: Record<string, unknown>) {
    return this.discovery.categories(query);
  }

  @Get('products')
  products(@Query() query: Record<string, unknown>) {
    return this.discovery.products(query);
  }

  @Get('products/:productId')
  product(@Param('productId') productId: string) {
    return this.discovery.product(productId);
  }

  @Get('catalog/images/:imageId')
  @HttpCode(200)
  async image(
    @Param('imageId') imageId: string,
    @Res() response: PublicResponse,
  ): Promise<void> {
    const image = await this.discovery.image(imageId);
    response.setHeader('Content-Type', image.contentType);
    response.setHeader(
      'Cache-Control',
      'public, max-age=300, stale-while-revalidate=60',
    );
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.status(200).send(image.bytes);
  }
}

@Module({
  imports: [IdentityModule],
  controllers: [CatalogDiscoveryController],
  providers: [CatalogDiscoveryService, MEDIA_STORAGE_PROVIDER],
  exports: [CatalogDiscoveryService],
})
export class CatalogDiscoveryModule {}
