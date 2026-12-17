import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { Public } from '../common/api-key.guard';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { FreshnessService } from './freshness.service';

@Public()
@Controller('health')
export class HealthController {
  private readonly startedAt = Date.now();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly market: MarketService,
    private readonly freshness: FreshnessService,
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
    // reviews#57: a live WS tick is not progress. Without the bot loop (stream disabled) there is
    // nothing to age, so bar freshness only gates health when the stream is enabled.
    const fr = this.freshness.report();
    const barsStatus = streamEnabled ? fr.status : 'disabled';
    const barsOk = barsStatus !== 'stale';
    const healthy = dbOk && feedOk && barsOk;
    const status = !dbOk
      ? 'down'
      : !feedOk
        ? 'degraded'
        : !barsOk
          ? 'stale'
          : (wsHealthy || !streamEnabled) && barsStatus !== 'warming'
            ? 'ok'
            : 'warming';

    return res.status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
      status,
      uptimeSec,
      database: dbOk ? 'up' : 'down',
      redis: redisMode,
      marketWs: wsConnected ? (wsHealthy ? 'connected' : 'stale') : 'disconnected',
      lastTickAgeSec,
      fxStale: this.market.isFxStale(),
      bars: {
        status: barsStatus,
        reasons: fr.reasons,
        timeframe: fr.timeframe,
        lastClosedBarOpenAt: fr.tfBar.barOpenTime,
        lastClosedBarAgeSec: fr.tfBar.closedAgeSec,
        maxAgeSec: fr.tfBar.maxAgeSec,
        d1LastClosedBarOpenAt: fr.d1Bar.barOpenTime,
        d1LastClosedBarAgeSec: fr.d1Bar.closedAgeSec,
        d1MaxAgeSec: fr.d1Bar.maxAgeSec,
        lastEvalAgeSec: fr.lastEvalAgeSec,
      },
      timestamp: new Date().toISOString(),
    });
  }
}
