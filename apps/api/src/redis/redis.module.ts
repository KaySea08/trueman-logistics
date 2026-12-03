import { Global, Module } from '@nestjs/common';
import Redis from 'ioredis';

export const REDIS = 'TRUEMAN_REDIS';
@Global()
@Module({
  providers: [{ provide: REDIS, useFactory: () => new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: 2, enableReadyCheck: true, family: Number(process.env.REDIS_IP_FAMILY ?? 0) }) }],
  exports: [REDIS],
})
export class RedisModule {}
