import { Module } from '@nestjs/common';
import { IdentityAccess } from './identity-access.service.js';
import { IdentityDatabase, MERCHANT_POOL } from './identity-db.js';

@Module({
  providers: [
    IdentityDatabase,
    {
      provide: MERCHANT_POOL,
      inject: [IdentityDatabase],
      useFactory: (db: IdentityDatabase) => db.pool,
    },
    IdentityAccess,
  ],
  exports: [MERCHANT_POOL, IdentityAccess],
})
export class IdentityModule {}
