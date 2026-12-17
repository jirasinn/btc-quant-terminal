import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import {
  ACTIVE_ASSETS,
  SETUP_TAGS,
  SUPPORTED_INTERVALS,
  SupportedInterval,
} from '../config/assets.config';
import { MarketService } from './market.service';

@Controller('market')
export class MarketController {
  constructor(private readonly market: MarketService) {}

  @Get('overview')
  getOverview() {
    return {
      connected: this.market.isConnected(),
      // Lets the dashboard age tick.updatedAt without trusting the browser clock (reviews#85).
      serverTime: new Date().toISOString(),
      assets: ACTIVE_ASSETS,
      setupTags: SETUP_TAGS,
      tick: this.market.getLatest(),
    };
  }

  @Get('chart')
  async getChart(
    @Query('interval') interval = '4h',
    @Query('limit') limit = '160',
  ) {
    const iv = interval as SupportedInterval;
    if (!SUPPORTED_INTERVALS.includes(iv)) {
      throw new BadRequestException(`Unsupported interval: ${interval}`);
    }
    const parsed = Number.parseInt(limit, 10);
    return this.market.getChartData(iv, Number.isNaN(parsed) ? 160 : parsed);
  }
}
