import { IdentityAuthController } from './identity-auth.controller.js';
import { IdentityAuthService } from './identity-auth.service.js';
import { Module } from '@nestjs/common';
import { IdentityAccess } from './identity-access.service.js';
import { IdentityDatabase, MERCHANT_POOL } from './identity-db.js';

@Module({
  controllers: [IdentityAuthController],
  providers: [
    IdentityDatabase,
    {
      provide: MERCHANT_POOL,
      inject: [IdentityDatabase],
      useFactory: (db: IdentityDatabase) => db.pool,
    },
    IdentityAccess,
    IdentityAuthService,
  ],
  exports: [MERCHANT_POOL, IdentityAccess, IdentityAuthService],
})
export class IdentityModule {}
