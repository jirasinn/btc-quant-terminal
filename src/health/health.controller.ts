import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
    private readonly config: ConfigService,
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
    const streamEnabled = this.config.get<string>('MARKET_STREAM_ENABLED', 'true') !== 'false';
    const uptimeSec = Math.floor((Date.now() - this.startedAt) / 1000);
    const wsConnected = this.market.isConnected();
    const wsHealthy = this.market.isFeedHealthy();
    const lastTickAgeSec = this.market.getLastTickAgeSec();
    const feedOk = !streamEnabled || uptimeSec < 60 || wsHealthy;
    const healthy = dbOk && feedOk;
    const status = !dbOk ? 'down' : !feedOk ? 'degraded' : wsHealthy || !streamEnabled ? 'ok' : 'warming';

    return res.status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
      status,
      uptimeSec,
      database: dbOk ? 'up' : 'down',
      redis: redisMode,
      marketWs: wsConnected ? (wsHealthy ? 'connected' : 'stale') : 'disconnected',
      lastTickAgeSec,
      fxStale: this.market.isFxStale(),
      timestamp: new Date().toISOString(),
    });
  }
}
