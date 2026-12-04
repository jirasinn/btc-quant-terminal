import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { Response } from 'express';
import { Public } from '../common/api-key.guard';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

@Public()
@Controller('health')
export class HealthController {
  private readonly startedAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly market: MarketService,
  ) {}

  @Get()
  async check(@Res() res: Response) {
    let dbOk = false;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbOk = true;
    } catch {
      dbOk = false;
    }

    const redisMode = this.redis.getMode();
    const wsConnected = this.market.isConnected();
    const healthy = dbOk;

    return res.status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
      status: healthy ? (wsConnected ? 'ok' : 'degraded') : 'down',
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      database: dbOk ? 'up' : 'down',
      redis: redisMode,
      marketWs: wsConnected ? 'connected' : 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
}
