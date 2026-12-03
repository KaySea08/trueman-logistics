import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { PrismaService } from './prisma/prisma.service';
import { REDIS } from './redis/redis.module';
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService, @Inject(REDIS) private readonly redis: Redis) {}
  @Get() check() { return { status: 'ok', service: 'trueman-api', phase: 6, timestamp: new Date().toISOString() }; }
  // Readiness: confirms PostgreSQL and Redis are reachable without exposing details.
  @Get('ready') async ready() {
    try {
      await Promise.all([this.prisma.$queryRaw`SELECT 1`, this.redis.ping()]);
    } catch {
      throw new ServiceUnavailableException({ status: 'unavailable' });
    }
    return { status: 'ready' };
  }
}
