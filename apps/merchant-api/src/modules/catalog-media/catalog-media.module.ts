import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpException,
  Module,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { and, eq, sql } from 'drizzle-orm';
import { auditEvents, productImages, products } from '@mec/merchant-db/schema';
import { CatalogAdminModule } from '../catalog-admin/catalog-admin.module.js';
import {
  CatalogCommands,
  catalogError,
  catalogUuid,
  type CatalogTransaction,
} from '../catalog-admin/catalog-commands.js';
import { MediaStorage, MediaStorageError } from '../catalog/media-storage.js';

type Upload = { buffer: Buffer; mimetype: string };

function identifier(input: string): string {
  if (!catalogUuid.test(input)) catalogError('INVALID_INPUT', 400);
  return input.toLowerCase();
}

function positionOf(input: unknown): number {
  if (
    typeof input !== 'object' ||
    input === null ||
    !Object.hasOwn(input, 'position') ||
    Object.keys(input).length !== 1
  )
    catalogError('INVALID_INPUT', 400);
  const { position } = input as { position: unknown };
  if (typeof position !== 'string' || !/^[0-7]$/u.test(position))
    catalogError('INVALID_INPUT', 400);
  return Number(position);
}

async function lockProduct(tx: CatalogTransaction, productId: string) {
  const [row] = await tx
    .select({ status: products.status })
    .from(products)
    .where(eq(products.id, productId))
    .for('update');
  return row;
}

async function bumpProduct(tx: CatalogTransaction, productId: string) {
  const [row] = await tx
    .update(products)
    .set({
      version: sql`${products.version} + 1`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(eq(products.id, productId))
    .returning({ version: products.version });
  if (!row) catalogError('UNAVAILABLE', 503);
  return row.version;
}

@Controller('api/v1/admin/products/:productId/images')
class CatalogMediaController {
  constructor(
    private readonly commands: CatalogCommands,
    private readonly storage: MediaStorage,
  ) {}

  @Post()
  @HttpCode(201)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024 + 1, files: 1, fields: 1, parts: 3 },
    }),
  )
  async upload(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('productId') id: string,
    @UploadedFile() file: Upload | undefined,
    @Body() fields: unknown,
  ) {
    const productId = identifier(id);
    if (
      !key ||
      !catalogUuid.test(key) ||
      !file ||
      !Buffer.isBuffer(file.buffer)
    )
      catalogError('INVALID_INPUT', 400);
    const position = positionOf(fields);
    const payload = {
      productId,
      position,
      contentType: file.mimetype,
      contentDigest: createHash('sha256').update(file.buffer).digest('hex'),
    };
    const action = 'catalog.product.image_upload';
    const previous = await this.commands.committedResult(
      authorization,
      key,
      action,
      payload,
    );
    if (previous) return previous.body;
    const [product] = await this.commands
      .db()
      .select({ id: products.id })
      .from(products)
      .where(eq(products.id, productId));
    if (!product) catalogError('NOT_FOUND', 404);

    const staged = await this.storage
      .put(productId, file.mimetype, file.buffer)
      .catch((error: unknown) => {
        if (
          error instanceof MediaStorageError &&
          error.code === 'INVALID_INPUT'
        )
          catalogError('INVALID_INPUT', 400);
        catalogError('UNAVAILABLE', 503);
      });
    try {
      const { result } = await this.commands.run(
        authorization,
        key,
        action,
        payload,
        async (tx, actorId) => {
          const product = await lockProduct(tx, productId);
          if (!product)
            return {
              status: 404,
              body: null,
              ref: productId,
              error: 'NOT_FOUND',
            };
          if (product.status === 'ARCHIVED')
            return {
              status: 409,
              body: null,
              ref: productId,
              error: 'INVALID_TRANSITION',
            };
          // shortcut: Keep replaced bytes until history-aware media cleanup can determine their last reference.
          await tx
            .delete(productImages)
            .where(
              and(
                eq(productImages.productId, productId),
                eq(productImages.position, position),
              ),
            );
          await tx.insert(productImages).values({
            id: staged.objectId,
            productId,
            objectKey: staged.key,
            position,
            contentType: staged.contentType,
            sizeBytes: file.buffer.length,
          });
          const version = await bumpProduct(tx, productId);
          await tx.insert(auditEvents).values({
            actorId,
            action: 'catalog.product.image_upload',
            entityType: 'product',
            entityId: productId,
            afterState: JSON.stringify({ imageId: staged.objectId, position }),
            outcome: 'SUCCEEDED',
            correlationId: randomUUID(),
          });
          return {
            status: 201,
            ref: staged.objectId,
            body: {
              id: staged.objectId,
              productId,
              position,
              mediaType: staged.contentType,
              url: '/api/v1/catalog/images/' + staged.objectId,
            },
            changes: [{ entity: 'product', id: productId, version }],
          };
        },
      );
      if (result.ref !== staged.objectId) {
        await this.storage.delete(productId, staged.objectId).catch(() => {});
      }
      return result.body;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        await this.storage.delete(productId, staged.objectId).catch(() => {});
      }
      throw error;
    }
  }

  @Delete(':imageId')
  @HttpCode(204)
  async remove(
    @Headers('authorization') authorization: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Param('productId') rawProduct: string,
    @Param('imageId') rawImage: string,
  ): Promise<void> {
    const productId = identifier(rawProduct);
    const imageId = identifier(rawImage);
    await this.commands.run(
      authorization,
      key,
      'catalog.product.image_remove',
      { productId, imageId },
      async (tx, actorId) => {
        const product = await lockProduct(tx, productId);
        if (!product)
          return { status: 404, body: null, ref: imageId, error: 'NOT_FOUND' };
        const images = await tx
          .select({ id: productImages.id })
          .from(productImages)
          .where(eq(productImages.productId, productId));
        if (!images.some((image) => image.id === imageId))
          return { status: 404, body: null, ref: imageId, error: 'NOT_FOUND' };
        if (
          product.status === 'ARCHIVED' ||
          (product.status === 'ACTIVE' && images.length === 1)
        )
          return {
            status: 409,
            body: null,
            ref: imageId,
            error: 'INVALID_TRANSITION',
          };
        await tx
          .delete(productImages)
          .where(
            and(
              eq(productImages.id, imageId),
              eq(productImages.productId, productId),
            ),
          );
        const version = await bumpProduct(tx, productId);
        await tx.insert(auditEvents).values({
          actorId,
          action: 'catalog.product.image_remove',
          entityType: 'product',
          entityId: productId,
          beforeState: JSON.stringify({ imageId }),
          outcome: 'SUCCEEDED',
          correlationId: randomUUID(),
        });
        return {
          status: 204,
          body: null,
          ref: imageId,
          changes: [{ entity: 'product', id: productId, version }],
        };
      },
    );
  }
}

@Module({
  imports: [CatalogAdminModule],
  controllers: [CatalogMediaController],
  providers: [{ provide: MediaStorage, useFactory: () => new MediaStorage() }],
})
export class CatalogMediaModule {}
